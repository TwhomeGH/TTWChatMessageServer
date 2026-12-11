# ReplyKit 壓力測試資料

這些檔案供 `scripts/replykit-pressure.mjs` 使用，不包含真實觀眾資料。

## 檔案

| 檔案 | 用途 |
| --- | --- |
| `manifest.json` | 圖片素材、公開來源 URL 與預期 TTW `/media` URL |
| `messages-normal.jsonl` | 一般聊天、重複文字、加入事件 |
| `messages-media.jsonl` | 頭像、禮物圖、內嵌圖片、失效 URL、data URI |
| `messages-ad.jsonl` | AdOverlay 專用：含 icon、無 icon、內嵌圖片與長文字 |
| `messages-burst.jsonl` | 只含爆量聊天訊息；runner 會循環到指定筆數，不混入 AdOverlay |
| `messages-boundary.jsonl` | 長文字與接近單筆上限的訊息 |

## 圖片來源

`manifest.json` 的 `sourceUrl` 指向本 repo 的 jsDelivr 公開路徑；TTW 的 MediaCache 下載後會改寫成 `MEDIA_BASE_URL/media/<hash>.<ext>`，ReplyKit 只會看到 LAN URL。不要把 `127.0.0.1` 寫進預期 URL。

`mediaUrl` 內的 `${MEDIA_BASE_URL}` 由 runner 解析；預設使用 `MEDIA_BASE_URL` 環境變數，找不到時才退回本機位址。

## 執行

```bash
node scripts/replykit-pressure.mjs \
  --profile baseline \
  --target http://127.0.0.1:3332
```

`raw` 模式需要登入 cookie；可設 `TTW_AUTH_TOKEN` 或傳 `--token`。`/chat` 模式不需要 token。

預設 profile 依實測聊天頻率設計（約 4–15 則/分），不是把機器打到容量上限。要測容量請明確用 CLI 覆寫 `--rate`／`--messages`；`burst` 預設只有 20 筆、4 msg/s。

壓力測試固定走 `/api/socket/test`，需要主服務登入。正式容量模式使用 `SOCKET_API`／`SOCKET_APIS`（預設單一 endpoint，可選全部）；安全驗證模式使用 `PRESSURE_SOCKET_API`。容量模式會影響正式端，開始前需確認沒有要保護的流量。容量語意與驗證語意不可混用。

高頻測試請同時開著 `/logs`，並以 `category=socket` 觀察 TTW 的 `sent`／`queued`／`dropped`。TTW 待送佇列上限是 200 筆、1 MiB、30 秒；`burst` 的丟棄不一定是 ReplyKit 的問題。
