# 測試檔案參考

`Test/` 目錄包含開發過程中建立的測試與分析腳本，用於驗證 TikTok Live 連線機制、翻譯過濾與訊息解析等環節。

## 使用方式

所有腳本請**從專案根目錄**執行（部分腳本以 `node_modules/...` 相對路徑讀取 SDK）：

```bash
node Test/xxx.mjs
```

部分測試需要 Puppeteer / browser 環境，會自動啟動 headless Chrome。

## 翻譯與訊息過濾

| 檔案 | 測試內容 |
| ------ | --------- |
| `Test/translate_emoji.mjs` | 驗證翻譯前的純表情/純網址過濾（`extractTranslatableText`），不需連網 |
| `Test/img_regex.mjs` | G#Ad 頭像自動偵測的正規表示式（TikTok.js `handleGAd` 的 B 邏輯） |
| `Test/gad.mjs` | 模擬 G#Ad 完整解析流程（token 過濾 + B 自動偵測 + A 保留 + C 存已解析值） |

## X-Bogus 簽名測試

| 檔案 | 測試內容 |
| ------ | --------- |
| `Test/direct_signer.mjs` | 測試 Puppeteer 驅動的直接簽名器 — 注入 TikTok webmssdk、呼叫 u995、產生 X-Bogus |
| `Test/puppeteer.mjs` | Puppeteer SDK 注入驗證 — 檢查 byted_acrawler、__sdkN.u[995]、frontierSign |
| `Test/frontier.mjs` | 測試 byted_acrawler.frontierSign() 函數的可用性 |
| `Test/vm.mjs` | 測試在 Node.js VM sandbox 環境載入 TikTok SDK 執行簽名（替代 Puppeteer） |

## WebSocket 連線測試

| 檔案 | 測試內容 |
| ------ | --------- |
| `Test/ws.mjs` | 測試 WebSocket 連線到 webcast-ws 端點，含 X-Bogus 簽名驗證 |
| `Test/raw_ws.mjs` | 測試原生 WebSocket 到 webcast-ws.tiktok.com（不含簽名，檢查是否需要 X-Bogus） |
| `Test/raw_ws2.mjs` | 測試原生 WebSocket 到其他端點（im-ws-sg.tiktok.com），檢查 access_key 行為 |
| `Test/im_fetch.mjs` | 測試 WebSocket URL 參數建構，對照 library 的參數順序 |

## CDP 捕捉測試

| 檔案 | 測試內容 |
| ------ | --------- |
| `Test/capture.mjs` | 測試 Puppeteer 導航到直播頁，攔截 WebSocket constructor 取得真實 WS URL |

## 整合測試

| 檔案 | 測試內容 |
| ------ | --------- |
| `Test/integration.mjs` | 端到端測試：X-Bogus 簽名 → im/fetch API 呼叫 → WS URL 簽署 |

## UI 冒煙測試（需 Chrome／Edge，不在 `test:ci`）

| 檔案 | 測試內容 |
| ------ | --------- |
| `Test/config_login_ui.cjs` | 設定／登入頁深色主題、安全閘門、24 個欄位、桌面側欄／手機導覽、390px 無溢出、未儲存狀態、登入錯誤與成功；輸出 `output/playwright/config-desktop.png`、`config-mobile.png`、`login-desktop.png` |
| `Test/console_mobile_ui.cjs` | 主控台手機選單收合高度、兩欄等寬與點擊高度、更多功能展開後 15 個連結與分類、搜尋／篩選獨佔列、360px 無水平溢出，以及桌面恢復橫向並自動展開 |
| `Test/replykit_pressure.test.mjs` | ReplyKit 壓力資料：manifest 檔案存在與 URL hash、JSONL 非空訊息／asset 參照、`isTest`／`testDispatch`、媒體／data URI／邊界大小與 CLI profile |
| `Test/tiktok_test_dispatch.test.mjs` | 測試訊息的派發目標：漏帶 `testDispatch` 時不發通知，通知需明確 opt-in；Socket 可獨立關閉 |
| `Test/pressure_routes.test.cjs` | `/pressure` 登入、options／preview、capacity／verify 目標、容量確認與 endpoint 驗證、單一 job、start 參數與 token、停止流程、非法 profile／rate／dataset／跨 Origin |
| `Test/pressure_ui.cjs` | `/pressure` 前置條件（含測試 Socket）、預覽／日誌穩定性、profile 選擇、high 確認、開始／停止按鈕狀態 |
| `Test/time_messages_ui.cjs` | `Time.html` 以 `file://` 載入：example 預設清單、local 覆寫、空清單停用跑馬燈 |
| `Test/runtime_ui.cjs` | 運行狀態頁的狀態卡、聊天來源 badge、manual／browser 顯示、執行中收發開關／加開平台、IPC 診斷、重新檢查／停止 toast、390px 無溢出；輸出 `runtime-desktop.png`、`runtime-mobile.png` |
| `Test/runtime_state.test.cjs` | 程序生命週期、停止逾時、啟動白名單、執行中加開平台、收發與診斷 API／runtime 狀態 |
| `Test/runtime_diagnostics.test.cjs` | IPC 診斷白名單、snapshot／ping 區塊與未知命令拒絕 |
| `Test/platform_manager.test.mjs` | 平台啟動冪等、失敗重試與狀態回報 |
| `Test/auto_stop.test.mjs` | 自動停止倒數、blocked 平台與執行中加開平台 |
| `Test/audience_tracker.test.cjs` | 常客分數、等級、上限、userId 優先、關係篩選、手動合併預覽與別名 |
| `Test/audience_routes.test.cjs` | 常客列表／明細 API、平台正規化、合併預覽與套用 |
| `Test/audience_ui.cjs` | 常客關係 badge／avatar、關係篩選、總頁數、明細、合併預覽／套用／還原與手機寬度 |
| `Test/monitor_audience_ui.cjs` | 監控聊天列、加入來源 badge、本場／歷史統計、測試訊息、Socket／通知派發、精確結果、即時／歷史切換、場次結束自動切歷史，以及大量訊息下頁面不溢出、訊息區自動貼底 |
| `Test/monitor_history.test.cjs` | 監控歷史 SQLite、場次跨平台統計、data URI materialize 與保留／釋放 |
| `Test/monitor_routes.test.cjs` | 監控歷史 API 的登入、場次、訊息與缺少場次 |
| `Test/navigation_guard.test.mjs` | Signer TikTok 導航最小間隔與 WAF 冷卻 |
| `Test/tiktok_raw_log.test.mjs` | MEMBER RAW 診斷欄位（進場來源、action、wave、互動摘要）與長字串截短 |
| `Test/video_tk_ui.cjs` | videoTK 劇院樣式還原、可拖動按鈕與拖曳不誤觸 |
| `Test/media_cache.test.cjs` | 圖片快取、`.ext` URL、相同內容跨 URL 去重、inline pin、LRU／大小上限、SVG／私有位址拒絕、路由與 SocketHub 改寫 |
| `Test/inline_image.test.cjs` | data URI 圖片格式、大小／數量限制與通知剝離 |
| `Test/socket_test_routes.test.cjs` | Raw Socket 測試入口的登入、子程序檢查與 payload 轉送 |
| `Test/socket_alert.test.mjs` | Socket 連續失敗通知門檻、通道可用性、重複間隔與 recovery 清除 |
| `Test/socket_transport.test.mjs` | Socket 重連失敗回報與 recovery 回呼 |
| `Test/log_store.test.cjs` | 系統日誌分類、SQLite 寫入、摘要、篩選與 keyset 分頁 |
| `Test/log_routes.test.cjs` | `/api/logs` 登入、summary 與列表篩選 |
| `Test/log_explorer_ui.cjs` | `/logs` 摘要卡、分類／等級篩選與欄位展開 |
| `Test/chat_stats.test.mjs` | 聊天收發計數、丟棄原因、最近事件上限與 IPC 暴露 |
| `Test/filter_diagnostics.test.mjs` | 過濾器決策計數、規則／throttle 快照與 processFilter 接線 |
| `Test/diagnostics.test.cjs` | 診斷日誌解析（分類／嚴重度／session／fields）、store 篩選、`/post`、diagnostic、token、Socket 外部事件訂閱、API、JSON／原始文字匯出與清空 |
| `Test/diagnostics_ui.cjs` | `/diagnostics` 分類側欄、摘要卡、嚴重度／欄位、日誌順序、自動滾到最新、匯出／清空按鈕、logio 卡片與無 page error |
| `Test/youtube_stop.test.mjs` | 未啟用 YouTube 時收尾不輸出聊天室斷線 |
| `Test/notify.test.mjs` | 通知格式化與 Bark／ntfy 逐通道結果 |
| `Test/traffic_planner_ui.cjs` | 人流分類、批次補分類、預覽／套用／復原與手機寬度 |
| `Test/traffic_planner_collecting_ui.cjs` | 資料累積建議、時段分組提醒與一週計畫 UI |
| `Test/traffic_history_ui.cjs` | 開播時段排名、下一步指引、時段累積進度、場次開場比較、每小時觀看時段與樣本不足狀態 |
| `Test/autoclip_history_ui.cjs` | AutoClip 歷史場次切換、本場最高、單人門檻、觸發證據與範圍摘要 |
| `Test/restream_monitor_ui.cjs` | Restream 助手自動暫停預覽、取消自動暫停與指標 payload |
| `Test/restream_metrics.test.cjs` | Restream 指標正規化、缺值、來源限制與記憶體保留上限 |
| `Test/restream_page_ui.cjs` | Restream 指標頁入口、固定表格寬度、Health badge 與 Mbps 顯示 |
| `Test/emoji_store.test.cjs` | 表情預設／本機覆寫、enabled、版本衝突、熱載入與圖片快取 |
| `Test/emoji_ui.cjs` | 真實 EmojiRoutes／Store／管理頁：停用、恢復預設、local 只寫與預設不變 |
| `Test/youtube_browser_ui.mjs` | 無 OAuth 時從頻道 `/live` discovery 後注入聊天 iframe |

截圖寫入 `output/playwright/`，該目錄已在 `.gitignore`，只作本機展示與版本比較。

## SDK 分析工具

| 檔案 | 測試內容 |
| ------ | --------- |
| `Test/check_sdk.mjs` | 分析 TikTok webmssdk 檔案結構，檢查 key 函數是否存在 |
| `Test/find_xgnarly.mjs` | 從 tiktok-signature/server.mjs 提取 encodeXGnarly 匯出函數 |
| `Test/tmp_check_cdn.mjs` | 從 TikTok CDN 下載最新 webmssdk.js，比對本地版本 |
| `Test/tmp_check_sdk.mjs` | 分析本地 SDK 檔案的版本號和關鍵函數 |

> **注意：** 這些腳本是開發過程中的產物，部分可能需要特定環境（如 Puppeteer、npm 套件）才能執行。如不需使用可直接刪除。
