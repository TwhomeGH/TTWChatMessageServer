# ReplyKit Socket 負載與壓力實機驗收需求

## 目的

ReplyKit 目前缺少可重複的 Socket 負載與壓力實機測試。既有聊天訊息多為低頻、單筆、人工觸發，無法回答：

- 高頻聊天時，ReplyKit `SocketServer` 是否會卡住、漏訊息或拖慢主執行緒。
- 頭像／圖片／表情／長文字混合時，MediaCache、PiP、圖片解碼與 TTS 是否會放大延遲。
- TTW 端的 200 筆／1 MiB 待送佇列與 ReplyKit 端的接收、送佇列是否互相造成背壓。
- 連線中斷後，TTW 重連與 ReplyKit listener／handshake 是否能恢復。

這份文件是交給 `TTWChatMessageServer` 的需求說明。所有壓力測試都固定走 raw `/api/socket/test`，不經 `/chat`；流程測試仍由 `/monitor` 的測試訊息負責，兩者不要混用。

## 測試分層

profile 刻意分成不同層級，避免把「真實頻率」和「容量上限」混成同一個結論：

| 層級 | profile | 能回答 | 不能宣稱 |
| --- | --- | --- | --- |
| 真實基線 | `baseline`、`sustained` | 日常聊天頻率下是否穩定 | 不是壓力容量 |
| 高於常態 | `high` | 短時間高於實際頻率時是否可觀測 | 不是正式流量預估 |
| 短暫突發 | `burst` | 短叢發是否造成佇列背壓 | 不是持續高頻 |
| 邊界／重連 | `boundary`、`reconnect` | 單筆上限與斷線恢復 | 不是吞吐量 |
| 容量探測 | capacity 的「進階自訂負載」或 CLI `--rate`／`--duration`／`--messages` | 系統上限在哪 | 不是日常壓力測試 |

`high` 是 1 msg/s（60 則/分），已高於 2026-12-11 實測的 4.1 則/分與 60 秒峰值 14；它仍不是容量上限。若要看上限，使用 capacity 模式內的「進階自訂負載」（rate＋duration／messages）或 CLI 覆寫，並同時記錄 TTW 與 ReplyKit 兩端數字。

## 兩種目標模式

### 正式容量測試（capacity）

```text
發送器 → /api/socket/test（pressure: false）
  → TikTok.js handleRawSocketTest()
  → 正式 socketHub
  → 指定 SOCKET_API／SOCKET_APIS endpoint（或 * 全部）
```

- 這是真正測正式管線容量。
- 預設只送單一正式 endpoint；`endpoint: "*"` 才扇出到全部。
- 需要確認目前沒有要保護的正式流量。
- 會佔用正式 Socket 的連線、佇列與 CPU；`[壓力測試]` 標記只是辨識，不是隔離。

### 測試安全驗證（verify）

```text
發送器 → /api/socket/test（pressure: true）
  → pressureHub
  → PRESSURE_SOCKET_API
```

- 用來安全驗證格式、圖片、重連與程式改動。
- 不碰正式 endpoint，但**不能宣稱是正式容量**。
- `PRESSURE_SOCKET_API` 未設定或與正式清單相同時拒絕啟動。

兩條路徑都不經 filter／dedup／traffic／AutoClip／TTS，也不會呼叫任何平台留言 API。`StreamMessage` 與 `AdOverlay` 都可送。

## 需要 TTW 提供的壓力測試組

### 1. 測試資料包

建議放在：

```text
TestData/ReplyKitPressure/
├─ manifest.json
├─ messages-normal.jsonl
├─ messages-media.jsonl
├─ messages-ad.jsonl
├─ messages-burst.jsonl
├─ messages-boundary.jsonl
└─ README.md
```

`manifest.json` 至少包含：

```json
{
  "version": 1,
  "generatedAt": "2026-12-11T00:00:00Z",
  "mediaBaseUrl": "http://192.168.x.x:3332",
  "assets": [
    {
      "name": "avatar-neuro2",
      "path": "Emoji/Neuro2.png",
      "mediaUrl": "http://192.168.x.x:3332/media/<hash>.png",
      "bytes": 755813,
      "type": "image/png"
    }
  ]
}
```

要求：

- 使用 TTW 現有 `Emoji/` 圖片與 MediaCache，不另外複製一份大圖進 Git。
- `mediaUrl` 必須是 ReplyKit 裝置可連線的 LAN URL，不可只給 `127.0.0.1`。
- 同時提供有副檔名與舊式無副檔名 `/media/<hash>` 兩種形式，驗證圖片分類與 fallback。
- 至少一筆失效 URL（404／timeout）與一筆非圖片 URL，確認失敗不會卡住整個管線。

### 2. 頭像與圖片組合

直接使用現有素材，例如：

```text
Emoji/Neuro2.png
Emoji/Cafe.png
Emoji/elaina.png
Emoji/IMSoTired.png
Emoji/image4443.png
Emoji/HAA.jpg
Emoji/Tea.webp
Emoji/TokenCome2.png
OtherTool/Gift.webp
OtherTool/Gift100.jpeg
```

測試組需涵蓋：

| 類型 | 數量 | 範例 |
| --- | ---: | --- |
| 正常頭像 | 8–12 | `img` 指向 `/media/<hash>.png` |
| 大圖 | 2 | 接近 1 MB 的 PNG／JPEG |
| 小圖 | 2 | `Tea.webp` 這類小圖 |
| 無副檔名 media | 2 | `/media/<hash>` |
| 失效圖片 | 1 | 回 404 或連線逾時 |
| data URI | 2 | 小尺寸 png／jpeg，總量 < 768 KiB |
| 無頭像 | 2 | `img` 省略或空字串 |

### 3. 訊息模板

`messages-*.jsonl` 每行一個 JSON，至少涵蓋：

```text
一般中文
英文
混合 emoji
超長文字（約 500／1,000／2,000 字）
只有圖片 URL
文字內嵌圖片 URL
重複相同文字
相同使用者、不同頭像
不同使用者、相同文字
廣告 AdOverlay
加入事件 isMain=false
```

不得用空 `message` 當有效訊息；空字串在 ReplyKit 會被忽略，不能拿來測壓力。

### 4. 發送器

新增一支可重複執行的 CLI，例如：

```bash
node scripts/replykit-pressure.mjs \
  --profile sustained \
  --mode raw \
  --target-mode capacity \
  --endpoint 192.168.0.159:9322 \
  --target http://127.0.0.1:3332 \
  --token "<authToken>"
```

`--target` 是 TTW 主服務，不是 ReplyKit。容量模式用 `--endpoint host:port` 或 `*`；安全驗證用 `--target-mode verify`，目標由 `PRESSURE_SOCKET_API` 決定。壓力測試需要 `--token` 或 `TTW_AUTH_TOKEN`（主服務登入 cookie）。

建議參數：

| 參數 | 說明 |
| --- | --- |
| `--profile` | `baseline`／`sustained`／`high`／`ad`／`burst`／`boundary`／`reconnect` |
| `--mode` | 只接受 `raw`；壓力測試固定走 `/api/socket/test`，可送 `StreamMessage` 與 `AdOverlay` |
| `--target-mode` | `capacity`（正式容量）或 `verify`（測試安全驗證） |
| `--endpoint` | capacity 專用：`host:port` 或 `*`；verify 不可指定 |
| `--rate` | 每秒訊息數；0 表示不限速 |
| `--duration` | 秒數；與 `--messages` 擇一 |
| `--messages` | 固定訊息數 |
| `--target` | TTW 自身位址，不是 ReplyKit 位址 |
| `--replykit-log` | 可選，將發送時間寫入 sidecar 供對照 |
| `--json` | 輸出機器可讀摘要 |

發送器要求：

- 每筆使用唯一 `testId` 與 `msgId`，不可用真實平台 ID。
- 全部加 `isTest: true`，訊息／廣告文字統一加 `[壓力測試] ` 前綴；`isTest` 是機器判斷，文字前綴是顯示層的第二道辨識。
- 壓力測試不得污染正式熱度與 AutoClip。
- 預設 `useTTS: false`，避免高頻 TTS 把壓力測試變成 TTS 測試。
- raw 路徑不使用 `testDispatch`；`handleRawSocketTest` 不會發 Bark／ntfy。
- 支援 graceful stop；收到 SIGINT 後停止送新訊息，但讓既有佇列有限時間內送完。
- 輸出摘要：`sent`、`accepted`、`filtered`、`duplicate`、`dropped`、`reconnects`、耗時、每秒實際送出量。

### 5. 測試設定檔

建議提供以下 profile；實際數字可依現場調整，但要保留可比較的固定基線。

| Profile | 模式 | 速率／總量 | 目的 |
| --- | --- | ---: | --- |
| `baseline` | raw | 0.1 msg/s（6 則/分）× 120s | 接近實測安靜時段 |
| `sustained` | raw | 0.25 msg/s（15 則/分）× 240s | 接近實測 60 秒峰值 14 |
| `high` | raw | 1 msg/s（60 則/分）× 120s | 高於常態但仍可觀測 |
| `ad` | raw | 4 筆 × 1 msg/s | AdOverlay 單獨驗證；廣告不是爆量聊天 |
| `burst` | raw | 20 筆 × 4 msg/s（約 5 秒） | 短暫突發，不是一次 500 筆 |
| `boundary` | raw | 8 筆；最大 padding 200,000 bytes | 接近單筆 256 KiB 上限；1 MiB 是 TTW 佇列總量 |
| `reconnect` | raw | 送 30 秒後中斷連線／重啟 | 重連與 listener 恢復 |

注意：TTW 本身有待送佇列：

```text
Node.js：最多 200 筆、合計 1 MiB、30 秒有效
單筆 JSON：最多 256 KiB
```

`boundary` 測的是**單筆**接近 256 KiB；1 MiB 是 TTW 待送佇列的**合計**上限，不是單筆訊息大小。

如果測試速率超過這個上限，先丟棄的是 TTW 佇列，不是 ReplyKit。`high`／`burst` 必須同時記錄 TTW `[Socket] queued=… dropped=…`，否則不能把結果解讀成 ReplyKit 的問題。

這些預設值刻意貼近實測：2026-12-11 唯一一場有訊息的樣本是 34 則／8.4 分鐘（約 4.1 則/分，60 秒峰值 14），其中聊天只有 5 則。先前 `10 msg/s`、`50 msg/s`、`500 筆一次` 是容量上限，不是實際直播頻率；要測容量請用 CLI 明確覆寫 `--rate`／`--messages`，不要當成日常壓力測試。

## Phase 1 已提供

```text
TestData/ReplyKitPressure/manifest.json
TestData/ReplyKitPressure/messages-*.jsonl
scripts/replykit-pressure.mjs
Test/replykit_pressure.test.mjs
```

執行範例：

```bash
# 一般聊天基線（仍需主服務登入 cookie）
node scripts/replykit-pressure.mjs --profile baseline --messages 3 --rate 1 --token "<authToken>"

# 測試 Socket；需要主服務登入 cookie 與 PRESSURE_SOCKET_API
node scripts/replykit-pressure.mjs --profile high --mode raw --token "<authToken>"

# 邊界／爆量（同樣需要登入與 PRESSURE_SOCKET_API）
node scripts/replykit-pressure.mjs --profile boundary --token "<authToken>"
node scripts/replykit-pressure.mjs --profile burst --token "<authToken>"
```

`manifest.json` 的 `sourceUrl` 使用本 repo 的 jsDelivr 公開路徑；runner 依 `MEDIA_BASE_URL`（或自動偵測區網 IP）解析出預期 `/media/<hash>.<ext>`，不把 `127.0.0.1` 寫進給 ReplyKit 的 URL。媒體 profile 預設會先暖機，確認圖片已進 MediaCache 再開始計時；可用 `--no-warmup` 跳過。

每次執行有唯一 `runId`，`testId`／`msgId` 都帶本次前綴；`--replykit-log` 可輸出發送時間 sidecar，方便和 ReplyKit 的 `[SocketServerHealth]` 對照。

## Phase 2：`/pressure` 專用頁

```text
/pressure            專用頁（需主服務登入）
GET  /api/pressure/options
GET  /api/pressure/preview?profile=...
GET  /api/pressure/status
POST /api/pressure/start
POST /api/pressure/stop
```

- 沒有額外的「啟用壓力測試」開關；登入後只有「開始」與「停止」。
- 模式切換：`正式容量測試`（預設，使用正式 Socket）與 `測試安全驗證`（使用 `PRESSURE_SOCKET_API`）。
- 容量模式預設單一正式 endpoint；可切到 `*` 全部正式 endpoint（進階，會影響所有目標）。開始前必須確認目前沒有要保護的正式流量。
- 容量模式內有收合的「進階自訂負載」：速率（則/秒）＋持續秒數／總筆數；即時顯示「預估總量」與「每 15 秒約幾則」，用來做容量探測，不新增第三個模式或導覽入口。
- 頁面只顯示兩個前置條件：TikTok 子程序與當前模式的 Socket；MediaCache 只在媒體暖機時使用。
- 「本次測試內容」會列出該 profile 固定使用的素材檔名、預期 `/media/<hash>.<ext>`、筆數與全部訊息樣本（最多 200 筆，可捲動）。runner 依 JSONL 順序循環，不是從 MediaCache 隨機抽圖；暖機結果會回報每張圖片成功或失敗的名稱。
- 執行中每 1 秒輸出 `[Progress] sent=… rate=…/s httpOk=… errors=… pending=… results=… elapsed=… last=<testId>`，讓 `/pressure` 與 `/logs?category=pressure` 看得到活動軌跡；頁面日誌只有在新 job 或使用者原本貼底時才自動捲動。
- 停止會先送 CLI `stop`，讓既有請求收尾；Windows 不依賴 SIGINT。
- 不提供匿名或本機免登入入口。壓力測試會產生實際負載，登入是必要邊界。
- `isTest: true` 壓力訊息不會寫入 keyword 統計、audience 常客、traffic 場次、AutoClip 熱度或 monitor 歷史；容量模式會送到正式 Socket，`[壓力測試]` 只是辨識，不能當成隔離。MediaCache 仍可能快取測試圖片，之後由 LRU 清理。

## Payload 契約

### StreamMessage

```json
{
  "type": "StreamMessage",
  "platform": "Unknown",
  "transport": "userscript",
  "isTest": true,
  "testId": "replykit-pressure-000001",
  "msgId": "pressure-000001",
  "user": "壓力測試 0001",
  "message": "[壓力測試] 壓力測試訊息 0001 🙂 https://example.com/media/<hash>.png",
  "img": "http://192.168.x.x:3332/media/<hash>.png",
  "giftImg": null,
  "isMain": true,
  "useTTS": false,
  "testDispatch": { "socket": true, "notify": false },
  "sentAt": null
}
```

壓力測試走 raw，不使用 `testDispatch`；`handleRawSocketTest` 一律不發 Bark／ntfy。`testDispatch` 只屬於 `/monitor` 的 `/chat` 流程測試。容量模式與安全驗證都保留 `isTest: true` 與 `[壓力測試]` 前綴。

### AdOverlay

```json
{
  "type": "AdOverlay",
  "isTest": true,
  "testId": "replykit-ad-000001",
  "user": "壓力測試廣告",
  "text": "[壓力測試] 贊助訊息 0001 https://example.com/media/<hash>.png",
  "iconURL": "http://192.168.x.x:3332/media/<hash>.png",
  "useTTS": false
}
```

### 加入事件

```json
{
  "type": "StreamMessage",
  "platform": "Unknown",
  "isTest": true,
  "testId": "replykit-join-000001",
  "user": "壓力測試加入",
  "message": "來了",
  "isMain": false,
  "useTTS": false,
  "entrySource": "replykit-pressure"
}
```

### 邊界限制

- 單筆 JSON 不超過 256 KiB；超過由 TTW 或 ReplyKit 端關閉連線，不能當一般訊息。
- `data:image` 單張 encoded 256 KiB、單則合計 768 KiB、最多 20 張。
- `img`、`giftImg`、`AdOverlay.iconURL` 的 HTTP URL 需可由 ReplyKit 裝置連線。
- 不要用 `isTest: "true"` 字串；必須是布林 `true`。
- 不要自行產生假平台 ID 冒充真實訊息；合成資料一律用 `testId`／`msgId` 前綴區分。

## 兩端要一起留下的證據

### TTW 端

```text
[Socket] sent=… bytes=… queued=… dropped=… reconnects=…
[Socket] send category=… platform=… endpoints=… type=…   （SOCKET_LOG_SENDS=1 時）
```

以及發送器的 JSON 摘要。

### ReplyKit 端

```text
[SocketServerHealth] connections=… pendingMessages=… pendingBytes=… sendErrors=… slowClosures=… maxEnqueueWaitSeconds=… [SocketQueue] …
[SocketQueue] slow op=…
[SocketServer] New connection／Connection ready／removed
```

重點不是只看「有沒有收到」，而是：

```text
pendingMessages 是否長期 > 0
maxEnqueueWaitSeconds 是否上升
queue slow op 是否出現
sendErrors／slowClosures 是否增加
connections 是否反覆重建
UI／PiP 是否仍可操作
```

## 通過條件

### baseline／sustained

```text
ReplyKit 不明顯掉訊息
pendingMessages 不長期累積
maxEnqueueWaitSeconds 無持續上升
無 sendErrors／slowClosures
PiP／聊天畫面仍可操作
```

### high／burst

```text
可以接受 TTW 佇列依設計丟棄
但必須能從 sent／queued／dropped 對出丟在哪一層
ReplyKit 不得 crash、不得卡住 listener、不得無限累積 pending
```

### boundary

```text
大訊息不造成整個連線永久卡住
超限資料被拒絕或丟棄，且有可辨識日誌
後續正常訊息仍可送達
```

### reconnect

```text
TTW 能重連
ReplyKit listener 仍 ready
握手／連線數回到正常
不因重連產生重複訊息風暴
```

## 交付清單

- [x] `TestData/ReplyKitPressure/manifest.json`
- [x] `messages-normal.jsonl`
- [x] `messages-media.jsonl`
- [x] `messages-ad.jsonl`
- [x] `messages-burst.jsonl`
- [x] `messages-boundary.jsonl`
- [x] `scripts/replykit-pressure.mjs`
- [x] `Test/replykit_pressure.test.mjs`（payload 產生、ID 唯一、`isTest`、`testDispatch` 與大小限制）
- [x] `Docs/REPLYKIT_PRESSURE_TEST.md`（本文件）
- [x] `/pressure` 專用頁與開始／停止 API
- [ ] 一份實際跑完的 JSON 報告與兩端 log 檔名（需 ReplyKit 實機）

## 不在這份需求內

- 不修改 ReplyKit 的 Socket 協議。
- 不要求 TTW 產生真實平台事件。
- 不把高頻壓力測試結果直接當成 RTMP／影音同步結論。
- 不使用正式觀眾頭像或真實使用者資料；全部用 `isTest: true` 的合成資料。
