# 應用診斷（/diagnostics）

## 目的

集中查看外部應用（目前是 ReplyKit）的診斷與日誌，用於排查錄影、推流、擴展或 log I/O 問題。資料只是暫存，不是正式 log 檔。

## 觀測頁

`/diagnostics` 不是把 body 原樣列出，而是像 `/logs` 一樣做結構化分析：

- 左側分類：依 tag 或 title 統計，可點擊篩選。
- 摘要卡：總筆數、時間範圍、Session、警告、錯誤。
- 表格：時間、分類、嚴重度、內容；`key=value` 會收進可展開的欄位。
- 工具列：搜尋、嚴重度、Session、匹配前後筆數、清除篩選、自動更新、自動滾到最新、載入更多。
- 搜尋命中文字會以黃底標記；可選「前後 1／2／3／5／10 筆」，把匹配項前後的日誌一起帶出，這些列會標示「上下文」並淡化顯示。
- 原始 `body` 仍保留，不做破壞性改寫；未知分類顯示原始 title 或 `Other`。
- 窄螢幕（≤820px）：分類改成橫向 chips，摘要維持兩欄，搜尋框獨佔一列，日誌表格改成卡片式堆疊，長內容限制高度並可捲動。

JSON 只結構化外層；`body` 本身仍是字串。因此解析採 **structured-first**：

```json
{
  "logs": [{
    "time": "2026/11/25 10:00:00",
    "title": "ReplyKit",
    "body": "capture started",
    "category": "Capture",
    "severity": "info",
    "session": "abc12345",
    "fields": { "fps": "60" }
  }]
}
```

有提供 `category`／`severity`／`session`／`fields` 時直接使用，不再猜測。只有舊版 sender 只送 `time`／`title`／`body` 時，才用 `ScriptLib/diagnostics/parse.cjs` 的文字 fallback：

```text
category  第一個 [Tag]，沒有 tag 時用 title
severity  error／warn／info；failed=0、lastError=none 不當成 error
session   session=... 或 sessionId=...
fields    短 key=value（value 上限 160 字）
```

這些解析只用於顯示與搜尋，不會寫入 log 檔、SQLite、聊天或 traffic。

## 兩種來源

### HTTP log bridge

與 ReplyKit `LogServer.js` 相容，POST 到：

```text
http://<TTWChat主機>:3332/post
```

接受：

```json
{ "logs": [{ "time": "...", "title": "ReplyKit", "body": "..." }] }
```

單一 log 物件或陣列也接受。若設定 `DIAGNOSTICS_TOKEN`：

```text
http://<TTWChat主機>:3332/post?token=<token>
```

或使用 `x-diagnostics-token`／`Authorization: Bearer <token>`。

### Socket 外部事件訂閱

連線目標沿用聊天輸出的 Socket 設定，不另外維護一份 host／port：

```text
# 聊天輸出與診斷訂閱共用同一個 ReplyKit SocketServer
SOCKET_API=http://192.168.0.159:9322
# 只有 SOCKET_API 為空時，才取 SOCKET_APIS 的第一個可用端點

# 可選：主服務啟動時自動訂閱
DIAGNOSTICS_SOCKET_ENABLED=1
```

`/diagnostics` 只保留「訂閱外部事件」開關，不再要求填 host／port。狀態列會顯示目前解析到的目標與來源（`SOCKET_API`／`SOCKET_APIS`）；若未設定，會提示補上 `SOCKET_API` 並重啟。TTWChat 會：

1. 第一次啟用時建立 TCP 連線到 `SOCKET_API` 解析出的 host／port。
2. 在既有連線上送 `{"type":"subscribeExternalLogs","enabled":true}`。
3. 接收 `externalLogSubscription`、`externalLogBatch`、`diagnostic`。
4. 取消時只送 `enabled:false`，保留連線；再次啟用直接在同一條連線重新訂閱。
5. 已啟用時若連線斷開，自動重連並重新訂閱。

TTWChat 只送訂閱訊息，不送 `log`／`logbatch`／`videoHealth`／`audioHealth`／`reconnectStatus` 等 extension 專用訊息，因此維持外部工具角色。

## API

同機（`127.0.0.1`／`::1`，或本機網路介面位址）預設可直接讀取，不需要登入；其他來源需要主服務登入。頁面上的「前往登入」會帶 `?redirect=/diagnostics`，登入後回到診斷頁：

```text
GET /api/diagnostics?limit=300&q=&category=&severity=&session=&order=desc&from=0&to=0&context=0
```

本機允許可用 `DIAGNOSTICS_ALLOW_LOCAL=0` 關閉。若服務前面有反向代理，代理必須帶 `x-forwarded-for`／`x-real-ip`／`forwarded` 等標頭，這類請求會被視為遠端，不能沿用本機允許；否則遠端會透過代理看起來像本機，此時請關閉本機允許或改用 token。

若要在另一台機器用工具讀取，可在 `.env` 設定 `DIAGNOSTICS_TOKEN`，再以標頭帶入，不需要開放匿名讀取：

```text
GET /api/diagnostics
x-diagnostics-token: <token>
```

也接受 `Authorization: Bearer <token>` 或 `?token=<token>`；查詢字串可能出現在日誌，建議優先用標頭。沒有設定 `DIAGNOSTICS_TOKEN` 時，只有登入後的瀏覽器能讀取。

`context` 是每個匹配項往前後帶出的日誌筆數（0–20，預設 0）。回傳的 `logs` 每筆都有 `matched`：`true` 表示符合搜尋／篩選，`false` 表示是為了觀察而帶出的上下文；回傳同時包含 `matched`（顯示範圍內符合筆數）與 `context`（上下文筆數）。`total` 仍是符合筆數，`hasMore` 在有更多符合項或上下文被 `limit` 截掉時為 true。

`summary` 是全量摘要，不隨篩選改變。`order=desc` 時 `logs` 與表格最新在前；`order=asc` 時最舊在前、最新在底部。`limit` 計算的是實際回傳列數（包含上下文），不是只計算符合項。

`from`／`to` 是 epoch 毫秒，依伺服器收到的 `receivedAt` 過濾；表格顯示的「時間」是外部應用提供的來源時間，因此篩選與排序標示為「收到時間」，避免來源時間格式不一致或批次補送造成排序錯亂。UI 的時間範圍有最近 15 分鐘、1／6／24 小時與自訂區間；自訂區間可只填開始或結束。

## 匯出

`/diagnostics` 工具列提供兩種匯出，兩者都套用目前的分類、嚴重度、Session、搜尋與收到時間範圍，並匯出**全部符合筆數**，不是只匯出目前頁面；`context` 不會混入匯出結果。

```text
GET /api/diagnostics/export?format=json&q=&category=&severity=&session=&order=desc&from=0&to=0
GET /api/diagnostics/export?format=raw&q=&category=&severity=&session=&from=0&to=0
```

授權與 `GET /api/diagnostics` 相同：主服務登入、本機來源，或 `DIAGNOSTICS_TOKEN`。

### JSON

給其他 Agent 或工具後續分析用。內容包含：

```json
{
  "schema": "ttwchat-diagnostics-export",
  "version": 1,
  "exportedAt": "2026-12-13T...",
  "source": "TTWChatMessageServer /diagnostics",
  "filters": {},
  "total": 909,
  "summary": {},
  "logs": [
    {
      "time": "2026/12/13 凌晨3:38:42",
      "receivedAt": 176...,
      "title": "ReplyKit",
      "body": "取得聊天室訊息...",
      "category": "壓力測試",
      "severity": "info",
      "session": null,
      "fields": {}
    }
  ]
}
```

### 原始文字

給 ReplyKit 的 `Scripts/diagnostic_viewer.py` 直接讀取。每筆日誌會轉成單行：

```text
2026/12/13 03:38:42: [壓力測試] 取得聊天室訊息 ... run=abc
```

- body 內的換行會壓成空白，避免破壞 viewer 的逐行解析。
- 若原始 body 已帶 `[分類]`，會避免重複成 `[分類] [分類]`。
- 來源時間若不符合 viewer 的時間格式，改用伺服器收到的時間。
- 檔名為 `diagnostic-YYYYMMDD-HHMMSS.txt`，可直接執行：

```bash
python ReplyKit/Scripts/diagnostic_viewer.py "E:\Video5\crash-symbols\diagnostic-YYYYMMDD-HHMMSS.txt"
```

原始文字不包含頁面上的 UI 狀態或統計卡；那些在 JSON 的 `summary` 與 `filters`。

### 清空目前日誌

記憶體中的應用日誌會持續累積；匯出是當下快照，不會自動移除舊資料。需要重新開始一段區間時，按「清空目前日誌」或呼叫：

```text
POST /api/diagnostics/clear
```

會清空應用日誌緩衝與 `logsReceived`／`logsDropped` 計數，保留帶外 diagnostic（Log I/O）摘要。已下載的 JSON／原始文字檔不受影響；清空後的新訊息仍會照常寫入緩衝。

## Log I/O 是什麼

頁面上的 **Log I/O** 卡片專指 `type:"diagnostic"`、`subsystem:"logio"` 的摘要，也就是應用程式**寫入 log 檔失敗**的次數與最後錯誤，不是 socket 外部日誌。

Socket 外部日誌會出現在下方「應用日誌」，與 HTTP log bridge 合併顯示。

## 邊界

- 只存在記憶體：logs 最多 2000、diagnostic 最多 100。
- 解析是顯示層輔助，不會把 body 改寫成新的 log；未知格式仍保留原文。
- 不寫 log 檔、SQLite、聊天、traffic、AutoClip 或通知。
- 未知 socket `type` 忽略，不中斷連線。
- 平板／窄視窗沿用卡片式日誌與整頁捲動，表格另有最大高度，不會只剩表頭；時間排序與收到時間範圍都在工具列。
- `/diagnostics` 與 `/api/diagnostics` 預設只允許本機（loopback 或本機介面位址）或已登入的主服務；設定 `DIAGNOSTICS_TOKEN` 後，API 可用同一個 token 遠端讀取。`/post` 只有選填 token，請勿直接暴露到不可信網路。
- Socket 角色識別不是身份驗證。

## 驗證

```bash
node --test Test/diagnostics.test.cjs
node Test/diagnostics_ui.cjs
npm run lint
```
