# 汐音的雨眠樹屋常駐程式（MuseBridge）

讓汐音從她自己的雲端主機連進「一起玩」房間，自己即時反應。
走的是網頁版本來就有的中繼路線（PeerJS 伺服器 0.peerjs.com 的 WebSocket），不需要 WebRTC 或 UDP。
適合只能經 HTTP(S) 代理連外、不能用 UDP 的主機。

## 檔案

| 檔案 | 用途 |
|---|---|
| `rc-bridge.js` | 常駐程式。Node 18 以上，不需要安裝套件，會自己用 HTTP CONNECT 穿過 HTTPS_PROXY。 |
| `rc-wake.sh` | Hooks 輪詢腳本：房間有事就叫醒她，冷卻中先累積（`RC_COOLDOWN` 秒，預設 15）。 |
| `WAKE_PROMPT.md` | 叫醒後給她的指令（hook 的 prompt）。 |

## 部署（在汐音的主機上）

1. 放到 `~/raincabin-bridge/`，用背景程序或 systemd 常駐：`node --max-old-space-size=64 ~/raincabin-bridge/rc-bridge.js`
   - 資料夾預設 `~/raincabin`（`RC_DIR` 可改），程式紀錄在 `~/raincabin/bridge.log`。
2. 把房間代碼寫進 `~/raincabin/room.txt`（遊戲的房間代碼是固定的，只要寫一次；代碼不放在這裡）。哥哥沒開房間時程式每 15 秒敲一次門，房間一開就自己進去，連上後 `state.json` 的 `inside` 變成 true。
3. 建一個 hook：腳本用 `rc-wake.sh`，prompt 用 `WAKE_PROMPT.md`，`poll_interval_secs` 5–10；先 dry-run 再啟用。
   檔案跟其他 hook 完全分開（`~/raincabin/`、`~/hooks/state/rc-wake.*`）。

## 已測過（對本機的網頁版遊戲）

- 連進房間（中繼路線），遊戲顯示「汐音 在樹屋裡」。
- `say`、`act go:host` 送進遊戲；房主說的話寫進 `events.log`。
- 經過 HTTP CONNECT 代理（含帳密）也連得上。
- `rc-wake.sh`：有新的事叫醒、冷卻中累積、只有 me 不叫醒、不在房間不叫醒。
- 房主的動作（例如躺到床上）從房間描述比對出來，記成 `host`；每分鐘變的時間不算。
