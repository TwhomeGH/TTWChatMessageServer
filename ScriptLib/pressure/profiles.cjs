/**
 * ReplyKit 壓力測試的固定 profile、資料集與上限。
 * CLI 與 /pressure 頁共用，避免兩邊的數字漂移。
 */
const PROFILES = {
    baseline: {
        label: '一般基線',
        description: '1 msg/s × 120 秒，走 /chat。先確認正常聊天管線。',
        mode: 'chat',
        dataset: 'messages-normal.jsonl',
        rate: 1,
        duration: 120
    },
    sustained: {
        label: '持續聊天',
        description: '10 msg/s × 300 秒，走 /chat，含媒體與 TTS/PiP 壓力。',
        mode: 'chat',
        dataset: 'messages-media.jsonl',
        rate: 10,
        duration: 300
    },
    high: {
        label: 'Socket 高頻',
        description: '50 msg/s × 120 秒，走 raw，觀察 TTW 佇列與 ReplyKit 接收。',
        mode: 'raw',
        dataset: 'messages-normal.jsonl',
        rate: 50,
        duration: 120
    },
    burst: {
        label: '瞬間爆量',
        description: '500 筆一次送出，走 raw；TTW 佇列可能先丟棄。',
        mode: 'raw',
        dataset: 'messages-burst.jsonl',
        rate: 0,
        messages: 500
    },
    ad: {
        label: 'AdOverlay 單獨',
        description: '4 筆贊助 overlay，走 raw；廣告不是爆量聊天，單獨驗證 icon／文字。',
        mode: 'raw',
        dataset: 'messages-ad.jsonl',
        rate: 1,
        messages: 4
    },
    boundary: {
        label: '大小邊界',
        description: '長文字與接近 256 KiB 的訊息，走 raw。',
        mode: 'raw',
        dataset: 'messages-boundary.jsonl',
        rate: 1,
        messages: 8
    },
    reconnect: {
        label: '斷線重連',
        description: '30 秒 raw 發送；期間由人工重啟 ReplyKit 或中斷網路。',
        mode: 'raw',
        dataset: 'messages-normal.jsonl',
        rate: 5,
        duration: 30
    }
};

const DATASETS = [
    { id: 'messages-normal.jsonl', label: '一般聊天', mode: 'chat' },
    { id: 'messages-media.jsonl', label: '媒體／圖片／data URI', mode: 'chat' },
    { id: 'messages-ad.jsonl', label: 'AdOverlay 單獨', mode: 'raw' },
    { id: 'messages-burst.jsonl', label: '爆量聊天', mode: 'raw' },
    { id: 'messages-boundary.jsonl', label: '大小邊界', mode: 'raw' }
];

const LIMITS = {
    maxRate: 200,
    maxDuration: 900,
    maxMessages: 5000,
    minSettleMs: 0,
    maxSettleMs: 30000
};

module.exports = { PROFILES, DATASETS, LIMITS };
