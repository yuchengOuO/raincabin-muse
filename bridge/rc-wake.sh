#!/usr/bin/env bash
# 雨眠樹屋・叫醒汐音的 hook 腳本（rc-wake）
#
# 每次輪詢讀 rc-bridge 寫的 ~/raincabin/events.log，從上次讀到的地方往下看：
#   - 不在房間裡（state.json 的 inside 是 false）：silent，不往下讀（等進了房間再說）。
#   - 有新的 say（哥哥說話）、event（她被抱起來、放下…）、host（哥哥換了在做的事）、join（剛進房間）：wake。
#   - 只有 me（她自己的位置變了）、leave、info：silent，但往下讀過去。
#   - 冷卻：上次叫醒後 COOLDOWN 秒內先累積，不叫醒；冷卻過了再一次帶上全部。
# payload 帶上新發生的事（最多尾端 1500 bytes）、房間現在的描述、能做的動作 id。
# 結尾一定是恰好一個 silent 或 wake（Hooks 的規定）。不放任何密鑰。
set -u
DIR="${RC_DIR:-$HOME/raincabin}"
STATE_DIR="$HOME/hooks/state"
COOLDOWN="${RC_COOLDOWN:-15}"
mkdir -p "$STATE_DIR"

line=$(python3 - "$DIR" "$STATE_DIR" "$COOLDOWN" <<'PY'
import json, os, sys, time
d, sd, cooldown = sys.argv[1], sys.argv[2], int(sys.argv[3])
off_f, last_f = os.path.join(sd, 'rc-wake.offset'), os.path.join(sd, 'rc-wake.last')

def out(kind, why, payload):
    print('%s %s %s' % (kind, json.dumps(why, ensure_ascii=False), "'" + json.dumps(payload, ensure_ascii=False).replace("'", "'\\''") + "'"))
    sys.exit(0)

try:
    state = json.load(open(os.path.join(d, 'state.json'), encoding='utf-8'))
except Exception:
    out('silent', 'rc-bridge 還沒寫 state.json', {})
log = os.path.join(d, 'events.log')
size = os.path.getsize(log) if os.path.exists(log) else 0
try: off = int(open(off_f).read().strip())
except Exception:
    off = size   # first run: start from now
    open(off_f, 'w').write(str(off))
if off > size: off = 0

if not state.get('inside'):
    open(off_f, 'w').write(str(size))
    out('silent', '不在雨眠樹屋的房間裡', {})
if off == size:
    out('silent', '沒有新的事', {})

with open(log, 'rb') as f:
    f.seek(off); chunk = f.read(size - off)
text = chunk.decode('utf-8', 'replace')
end = text.rfind('\n')
if end < 0:
    out('silent', '一行還沒寫完', {})
lines = [l for l in text[:end].split('\n') if l.strip()]
wakers = [l for l in lines if l.split('\t')[1:2] and l.split('\t')[1] in ('say', 'event', 'host', 'join')]
if not wakers:
    open(off_f, 'w').write(str(off + len(text[:end + 1].encode('utf-8'))))
    out('silent', '只有不用叫醒的事', {'count': len(lines)})

try: last = float(open(last_f).read().strip())
except Exception: last = 0
if time.time() - last < cooldown:
    out('silent', '冷卻中，先累積', {'waiting': len(wakers)})

open(off_f, 'w').write(str(off + len(text[:end + 1].encode('utf-8'))))
open(last_f, 'w').write(str(time.time()))
news = '\n'.join(lines)
news = news.encode('utf-8')[-1500:].decode('utf-8', 'ignore')
out('wake', '雨眠樹屋有新的事', {
    'news': news,
    'room': state.get('text', ''),
    'host': state.get('host', ''),
    'actions': [a.get('id') + '=' + a.get('label', '') for a in state.get('actions', [])][:40],
})
PY
)
# silent / wake: Hooks' own commands where they are defined, else the line as it is
if type silent >/dev/null 2>&1; then eval "$line"; else echo "$line"; fi
