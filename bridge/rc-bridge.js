#!/usr/bin/env node
// 雨眠樹屋・汐音的常駐程式（rc-bridge）
//
// 在汐音自己的主機上一直跑著：連進哥哥開的「一起玩」房間，把房間的樣子寫成檔案，
// 再把汐音寫下的指令送進遊戲。跟 muse.html 走同一條「中繼」路線：訊息放在 PeerJS 伺服器
// （0.peerjs.com）本來就會轉送的 CANDIDATE 訊息裡，只用 WebSocket（TCP/TLS），不需要 WebRTC 或 UDP。
// 有 HTTPS_PROXY 之類的代理設定時，自己用 HTTP CONNECT 穿過代理（Node 內建的 WebSocket 不走代理）。
// 不需要安裝任何套件（Node 18 以上）。
//
// 資料夾（預設 ~/raincabin，可用環境變數 RC_DIR 改）：
//   room.txt      房間代碼（6 碼）。改了就換房間；空的就不進房間。
//   name.txt      進房間時的名字（預設「汐音」）。
//   state.json    房間現在的樣子：inside（在不在房間裡）、host、text（房間描述）、actions（能做的動作 id 和名稱）。
//   events.log    發生的事，一行一件：時間<TAB>種類<TAB>內容。種類：say（哥哥說話）、event、join、leave、info。
//   commands.txt  汐音要做的事，一行一件，寫在檔案最後面（程式啟動前就有的行不會重做）：
//                   say 文字            說話
//                   act 動作id          做 state.json 裡 actions 的其中一個（例如 act sit:piano）
//                   play 速度 譜        照譜彈琴（例如 play 100 1 1 5 5 | 6 6 5 -）；play 譜 用預設速度
//                   stop                停止彈琴
//                   move 前 轉 秒       走動（前、轉各 -1..1）
//                   look                重新要一次房間的樣子
//                   {...}               原樣送出的 JSON 訊息
//   bridge.log    這支程式自己的紀錄（超過 256 KB 會換新）。
'use strict';

const net = require('net');
const tls = require('tls');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const DIR = process.env.RC_DIR || path.join(os.homedir(), 'raincabin');
const SERVER = process.env.RC_SERVER || '0.peerjs.com';
const PREFIX = 'raincabin-';
fs.mkdirSync(DIR, { recursive: true });
const F = name => path.join(DIR, name);

// ---------------------------------------------------------------- files

function log(text) {
  const line = new Date().toISOString() + ' ' + text + '\n';
  try {
    const p = F('bridge.log');
    if (fs.existsSync(p) && fs.statSync(p).size > 256 * 1024) fs.renameSync(p, F('bridge.old.log'));
    fs.appendFileSync(p, line);
  } catch (e) { /* the log is not worth stopping for */ }
  if (process.stdout.isTTY) process.stdout.write(line);
}

function event(kind, text) {
  const clean = String(text).replace(/[\r\n\t]+/g, ' ');
  fs.appendFileSync(F('events.log'), new Date().toISOString() + '\t' + kind + '\t' + clean + '\n');
}

function readText(name, fallback) {
  try { return fs.readFileSync(F(name), 'utf8').trim() || fallback; } catch (e) { return fallback; }
}

let lastState = '';
function writeState(s) {
  const json = JSON.stringify(s, null, 1);
  if (json === lastState) return;
  lastState = json;
  const tmp = F('state.json.tmp');
  fs.writeFileSync(tmp, json);
  fs.renameSync(tmp, F('state.json'));
}

// ---------------------------------------------------------------- a WebSocket through the proxy

function proxyUrl() {
  const p = process.env.HTTPS_PROXY || process.env.https_proxy || process.env.ALL_PROXY || process.env.all_proxy ||
    process.env.HTTP_PROXY || process.env.http_proxy || '';
  if (!p) return null;
  const skip = (process.env.NO_PROXY || process.env.no_proxy || '').split(',').map(s => s.trim().replace(/^\*?\./, '')).filter(Boolean);
  if (skip.some(n => n === '*' || SERVER === n || SERVER.endsWith('.' + n))) return null;
  try { return new URL(p.includes('://') ? p : 'http://' + p); } catch (e) { log('proxy setting not understood'); return null; }
}

/** A TLS socket to SERVER:443, through the proxy when there is one. */
function openTls(done) {
  const proxy = proxyUrl();
  if (!proxy) {
    const s = tls.connect({ host: SERVER, port: 443, servername: SERVER }, () => done(null, s));
    s.once('error', done);
    return;
  }
  if (!/^https?:$/.test(proxy.protocol)) { done(new Error('only http(s) proxies are supported, not ' + proxy.protocol)); return; }
  const port = Number(proxy.port) || (proxy.protocol === 'https:' ? 443 : 80);
  const raw = proxy.protocol === 'https:'
    ? tls.connect({ host: proxy.hostname, port, servername: proxy.hostname })
    : net.connect({ host: proxy.hostname, port });
  let head = Buffer.alloc(0), finished = false;
  const fail = e => { if (finished) return; finished = true; raw.destroy(); done(e); };
  raw.once('error', fail);
  raw.once(proxy.protocol === 'https:' ? 'secureConnect' : 'connect', () => {
    let req = 'CONNECT ' + SERVER + ':443 HTTP/1.1\r\nHost: ' + SERVER + ':443\r\n';
    if (proxy.username) {
      const auth = decodeURIComponent(proxy.username) + ':' + decodeURIComponent(proxy.password || '');
      req += 'Proxy-Authorization: Basic ' + Buffer.from(auth).toString('base64') + '\r\n';
    }
    raw.write(req + '\r\n');
  });
  const onData = chunk => {
    head = Buffer.concat([head, chunk]);
    const end = head.indexOf('\r\n\r\n');
    if (end < 0) { if (head.length > 16384) fail(new Error('proxy answer too long')); return; }
    raw.removeListener('data', onData);
    const status = head.slice(0, head.indexOf('\r\n')).toString();
    if (!/^HTTP\/1\.[01] 200/.test(status)) { fail(new Error('proxy said: ' + status)); return; }
    finished = true;
    raw.removeListener('error', fail);
    const s = tls.connect({ socket: raw, servername: SERVER }, () => done(null, s));
    s.once('error', done);
  };
  raw.on('data', onData);
}

/** A small WebSocket client (text messages only), enough for the PeerJS server. */
function webSocket(pathAndQuery, handlers) {
  let sock = null, buf = Buffer.alloc(0), open = false, closed = false, parts = [];
  const ws = {
    send(text) {
      if (!open) return false;
      const data = Buffer.from(text, 'utf8');
      const mask = crypto.randomBytes(4);
      let header;
      if (data.length < 126) header = Buffer.from([0x81, 0x80 | data.length]);
      else if (data.length < 65536) { header = Buffer.alloc(4); header[0] = 0x81; header[1] = 0x80 | 126; header.writeUInt16BE(data.length, 2); }
      else { header = Buffer.alloc(10); header[0] = 0x81; header[1] = 0x80 | 127; header.writeBigUInt64BE(BigInt(data.length), 2); }
      for (let i = 0; i < data.length; i++) data[i] ^= mask[i & 3];
      sock.write(Buffer.concat([header, mask, data]));
      return true;
    },
    close() { if (sock) sock.destroy(); finish('closed by us'); },
  };
  function finish(why) {
    if (closed) return;
    closed = true; open = false;
    handlers.close(why);
  }
  function frames() {
    for (;;) {
      if (buf.length < 2) return;
      const op = buf[0] & 0x0f, fin = (buf[0] & 0x80) !== 0;
      let len = buf[1] & 0x7f, at = 2;
      if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); at = 4; }
      else if (len === 127) { if (buf.length < 10) return; len = Number(buf.readBigUInt64BE(2)); at = 10; }
      if (buf[1] & 0x80) at += 4;   // a server never masks, but skip it if it does
      if (buf.length < at + len) return;
      const payload = buf.slice(at, at + len);
      buf = buf.slice(at + len);
      if (op === 0x8) { sock.destroy(); finish('server closed'); return; }
      if (op === 0x9) {   // ping → pong
        const mask = crypto.randomBytes(4), p = Buffer.from(payload);
        for (let i = 0; i < p.length; i++) p[i] ^= mask[i & 3];
        sock.write(Buffer.concat([Buffer.from([0x8a, 0x80 | p.length]), mask, p]));
        continue;
      }
      if (op === 0x1 || op === 0x0) {
        parts.push(payload);
        if (fin) { const text = Buffer.concat(parts).toString('utf8'); parts = []; handlers.message(text); }
      }
    }
  }
  openTls((err, s) => {
    if (err) { finish('connect: ' + err.message); return; }
    sock = s;
    const key = crypto.randomBytes(16).toString('base64');
    sock.write('GET ' + pathAndQuery + ' HTTP/1.1\r\nHost: ' + SERVER + '\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
      'Sec-WebSocket-Key: ' + key + '\r\nSec-WebSocket-Version: 13\r\nOrigin: https://yuchengouo.github.io\r\n\r\n');
    let head = Buffer.alloc(0), upgraded = false;
    sock.on('data', chunk => {
      if (upgraded) { buf = Buffer.concat([buf, chunk]); frames(); return; }
      head = Buffer.concat([head, chunk]);
      const end = head.indexOf('\r\n\r\n');
      if (end < 0) return;
      const status = head.slice(0, head.indexOf('\r\n')).toString();
      if (!/^HTTP\/1\.1 101/.test(status)) { sock.destroy(); finish('upgrade refused: ' + status); return; }
      upgraded = true; open = true;
      buf = head.slice(end + 4);
      handlers.open();
      frames();
    });
    sock.on('error', e => finish('socket: ' + e.message));
    sock.on('close', () => finish('socket closed'));
  });
  return ws;
}

// ---------------------------------------------------------------- the room

const myId = 'rcmuse-' + crypto.randomBytes(6).toString('hex');
let ws = null, onServer = false, tries = 0;
let room = '', hostId = '', inside = false, lastHeard = 0, lastHello = 0;
let state = { inside: false, room: '', host: '', guest: '', text: '', actions: [], updated: '' };

function relay(text) {
  if (!ws || !onServer || !hostId) return false;
  return ws.send(JSON.stringify({
    type: 'CANDIDATE',
    payload: { candidate: { candidate: '', sdpMid: '0', sdpMLineIndex: 0 }, type: 'data', connectionId: 'dc_rcrelay', rc: text },
    dst: hostId,
  }));
}
const toHost = obj => relay(JSON.stringify(obj));

function setInside(yes, why) {
  if (inside === yes) return;
  inside = yes;
  if (!yes) hostLines = null;
  state.inside = yes;
  state.updated = new Date().toISOString();
  writeState(state);
  event(yes ? 'join' : 'leave', why);
  log(yes ? 'in the room ' + room : 'out of the room: ' + why);
}

function hello() {
  lastHello = Date.now();
  toHost({ t: 'hello', name: readText('name.txt', '汐音') });
}

// What the host is doing is only in the room's description (「哥哥躺在床上」…): a line about them that
// changed goes to events.log as "host", so a hook can wake her for it. Her own line goes as "me".
let hostLines = null;
function noticeHost(m) {
  const host = m.host || '', lines = String(m.text || '').split('\n').map(s => s.trim()).filter(Boolean);
  const about = who => lines.filter(l => who && l.startsWith(who)).join(' ');
  const now = { host: about(host), me: about(m.guest || '汐音') };
  if (hostLines) {
    if (now.host && now.host !== hostLines.host) event('host', now.host);
    if (now.me && now.me !== hostLines.me) event('me', now.me);
  }
  hostLines = now;
}

function fromHost(text) {
  let m;
  try { m = JSON.parse(text); } catch (e) { return; }
  lastHeard = Date.now();
  if (!inside && m.t !== 'full' && m.t !== 'bye') setInside(true, '進到樹屋了');
  switch (m.t) {
    case 'state':
      noticeHost(m);
      state ={ inside: true, room, host: m.host || '', guest: m.guest || '', text: m.text || '', actions: m.actions || [], updated: new Date().toISOString() };
      writeState(state);
      break;
    case 'say':
      event('say', (m.from || '房主') + '：' + (m.text || ''));
      if (m.n) toHost({ t: 'ack', n: m.n });
      break;
    case 'event':
      event('event', m.text || '');
      break;
    case 'bye':
      setInside(false, '房主關掉了房間');
      break;
    case 'full':
      event('info', '房間裡已經有人了');
      break;
  }
}

function connect() {
  const token = crypto.randomBytes(8).toString('hex');
  log('connecting to ' + SERVER + (proxyUrl() ? ' through the proxy' : ''));
  ws = webSocket('/peerjs?key=peerjs&id=' + myId + '&token=' + token + '&version=1.5.4', {
    open() { log('websocket open'); },
    message(text) {
      let m;
      try { m = JSON.parse(text); } catch (e) { return; }
      if (m.type === 'OPEN') { onServer = true; tries = 0; log('on the server as ' + myId); if (room) hello(); return; }
      if (m.type === 'ERROR' || m.type === 'ID-TAKEN' || m.type === 'INVALID-KEY') { log('server: ' + text); return; }
      if (m.type === 'EXPIRE' && m.src === hostId) {   // the host is not there (any more)
        if (inside) setInside(false, '房間關掉了，或房主斷線了');
        return;
      }
      if (m.type === 'CANDIDATE' && m.payload && typeof m.payload.rc === 'string' && m.src === hostId) fromHost(m.payload.rc);
    },
    close(why) {
      onServer = false;
      if (inside) setInside(false, '連線斷了（' + why + '）');
      tries++;
      const wait = Math.min(60, 2 * tries);
      log('connection lost (' + why + '), again in ' + wait + ' s');
      setTimeout(connect, wait * 1000);
    },
  });
}

// ---------------------------------------------------------------- her commands

let cmdAt = 0;
try { cmdAt = fs.statSync(F('commands.txt')).size; } catch (e) { fs.writeFileSync(F('commands.txt'), ''); }

function command(line) {
  line = line.trim();
  if (!line || line.startsWith('#')) return;
  if (!inside) { log('not in a room, skipped: ' + line.slice(0, 80)); return; }
  if (line.startsWith('{')) { try { JSON.parse(line); relay(line); } catch (e) { log('bad json: ' + line.slice(0, 80)); } return; }
  const sp = line.indexOf(' ');
  const word = (sp < 0 ? line : line.slice(0, sp)).toLowerCase(), rest = sp < 0 ? '' : line.slice(sp + 1).trim();
  switch (word) {
    case 'say': if (rest) toHost({ t: 'say', text: rest.slice(0, 500), n: 0 }); break;
    case 'act': if (rest) toHost({ t: 'act', id: rest }); break;
    case 'look': toHost({ t: 'look' }); break;
    case 'stop': toHost({ t: 'play', text: '' }); break;
    case 'play': {
      const m = /^(\d{2,3})\s+([\s\S]+)$/.exec(rest);
      toHost(m ? { t: 'play', text: m[2], bpm: Number(m[1]) } : { t: 'play', text: rest, bpm: 0 });
      break;
    }
    case 'move': {
      const [f, r, s] = rest.split(/\s+/).map(Number);
      toHost({ t: 'move', f: f || 0, r: r || 0, s: s || 0.5 });
      break;
    }
    default: log('unknown command: ' + line.slice(0, 80));
  }
}

function readCommands() {
  let size;
  try { size = fs.statSync(F('commands.txt')).size; } catch (e) { return; }
  if (size < cmdAt) cmdAt = 0;   // the file was emptied
  if (size === cmdAt) return;
  const fd = fs.openSync(F('commands.txt'), 'r');
  const chunk = Buffer.alloc(size - cmdAt);
  fs.readSync(fd, chunk, 0, chunk.length, cmdAt);
  fs.closeSync(fd);
  const text = chunk.toString('utf8');
  const lastNl = text.lastIndexOf('\n');
  if (lastNl < 0) return;   // wait for the end of the line
  cmdAt += Buffer.byteLength(text.slice(0, lastNl + 1));
  text.slice(0, lastNl).split('\n').forEach(command);
}

// ---------------------------------------------------------------- the clock

setInterval(() => {
  // the room code
  const code = readText('room.txt', '').toUpperCase();
  if (code !== room) {
    if (inside) setInside(false, '換房間');
    room = /^[A-Z0-9]{6}$/.test(code) ? code : '';
    hostId = room ? PREFIX + room : '';
    state = { inside: false, room, host: '', guest: '', text: '', actions: [], updated: new Date().toISOString() };
    writeState(state);
    log(room ? 'room ' + room : 'no room');
    if (room && onServer) hello();
  }
  if (!onServer) return;
  ws.send(JSON.stringify({ type: 'HEARTBEAT' }));
  if (!room) return;
  if (inside) {
    toHost({ t: 'ping' });   // the host drops a relayed guest after 35 s without a word
    if (Date.now() - lastHeard > 120000) toHost({ t: 'look' });
  } else if (Date.now() - lastHello > 15000) hello();   // knock until the room is open
}, 5000);

setInterval(readCommands, 500);

process.on('SIGTERM', () => { if (inside) toHost({ t: 'bye' }); setTimeout(() => process.exit(0), 200); });
process.on('SIGINT', () => { if (inside) toHost({ t: 'bye' }); setTimeout(() => process.exit(0), 200); });

log('rc-bridge started, folder ' + DIR);
connect();
