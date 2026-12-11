/**
 * ReplyKit 壓力測試的固定 profile、資料集與上限。
 * CLI 與 /pressure 頁共用，避免兩邊的數字漂移。
 */
const PROFILES = {
    baseline: {
        label: '一般基線',
        description: '0.1 msg/s（6 則/分）× 120 秒，接近實測安靜時段。',
        mode: 'chat',
        dataset: 'messages-normal.jsonl',
        rate: 0.1,
        duration: 120
    },
    sustained: {
        label: '持續聊天',
        description: '0.25 msg/s（15 則/分）× 240 秒，接近實測 60 秒峰值 14。',
        mode: 'chat',
        dataset: 'messages-media.jsonl',
        rate: 0.25,
        duration: 240
    },
    high: {
        label: 'Socket 高頻',
        description: '1 msg/s（60 則/分）× 120 秒，高於常態但仍可觀測。',
        mode: 'raw',
        dataset: 'messages-normal.jsonl',
        rate: 1,
        duration: 120
    },
    burst: {
        label: '瞬間突發',
        description: '20 筆、4 msg/s（約 5 秒），短暫突發；不再一次 500 筆。',
        mode: 'raw',
        dataset: 'messages-burst.jsonl',
        rate: 4,
        messages: 20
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
        description: '1 msg/s × 30 秒；期間由人工重啟 ReplyKit 或中斷網路。',
        mode: 'raw',
        dataset: 'messages-normal.jsonl',
        rate: 1,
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
