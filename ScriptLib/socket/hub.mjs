import { SocketEndpoint } from './endpoint.mjs';
import { MessageDedup } from './dedup.mjs';

/**
 * 把一則訊息扇出到所有已啟用端點；每個端點可各自帶 category 過濾。
 * 需要傳輸層、去重、emoji 取代與心跳，此處統一組裝，事件點不必知道有幾個端點。
 */
export class SocketHub {
    constructor({ endpoints = [], dedup = new MessageDedup(), replaceEmojis = (value) => value, onSend,
        onTransportFailure, onTransportRecover, mediaCache = null, logger = console } = {}) {
        // 保留停用端點，才能執行中重新開啟；send／connect 會自行檢查 enabled。
        this.endpoints = endpoints.filter(endpoint => endpoint);
        this.dedup = dedup;
        this.replaceEmojis = replaceEmojis;
        this.onSend = onSend;
        this.onTransportFailure = onTransportFailure;
        this.onTransportRecover = onTransportRecover;
        this.mediaCache = mediaCache;
        this.logger = logger;
    }

    /** 圖片欄位改成本機 media URL；快取不可用時保留原始 URL。 */
    mediaUrl(value) {
        if (!this.mediaCache || !value) return value;
        try { return this.mediaCache.localUrl(value) || value; } catch { return value; }
    }

    /** 主要（第一個啟用）端點，供既有診斷讀取連線狀態。 */
    get primary() { return this.endpoints.find(endpoint => endpoint.enabled) || this.endpoints[0] || null; }
    get enabled() { return this.endpoints.some(endpoint => endpoint.enabled); }

    /** 所有端點的連線與傳送統計；不含訊息內容。 */
    snapshot() {
        return {
            enabled: this.enabled,
            endpoints: this.endpoints.map((endpoint, index) => ({ index, ...endpoint.snapshot() }))
        };
    }

    /**
     * 執行中開關所有 socket 端點。
     * @param {boolean} enabled
     * @returns {boolean} 套用後是否有啟用端點。
     */
    setEnabled(enabled) {
        for (const endpoint of this.endpoints) endpoint.setEnabled(enabled);
        if (enabled) this.connect();
        return this.enabled;
    }

    /** 建立所有已啟用端點連線。 */
    connect() { for (const endpoint of this.endpoints) if (endpoint.enabled) endpoint.connect(); }

    /**
     * 關閉所有端點（受各端點的 timeoutMs 保護）。
     * @param {Object} [finalPayload] 關閉前送出的最後一則訊息。
     * @param {number} [timeoutMs=2000]
     * @returns {Promise<void>}
     */
    async close(finalPayload, timeoutMs = 2000) {
        await Promise.all(this.endpoints.map(endpoint => endpoint.close(finalPayload, timeoutMs)));
    }

    /**
     * 直接送出一則已組好的 payload（依 category 過濾）。
     * @param {Object} payload
     * @param {{only?: string}} [options] 只送指定 target（host:port）；省略＝全部。
     */
    send(payload, { only = '' } = {}) {
        let delivered = 0;
        const target = String(only || '').toLowerCase();
        for (const endpoint of this.endpoints) {
            if (target && endpoint.target !== target) continue;
            if (!endpoint.enabled || !endpoint.accepts(payload.category)) continue;
            if (endpoint.send(payload)) delivered++;
        }
        this.onSend?.(payload, { endpoints: delivered, only: target || null });
        return delivered;
    }

    /**
     * 只送指定正式 endpoint；找不到時回傳 0，不會 fallback 到全部。
     * @param {string} target host:port
     * @param {Object} payload
     * @returns {number}
     */
    sendTo(target, payload) {
        return this.send(payload, { only: target });
    }

    /**
     * 高階送訊息：去重 → 套用 emoji 取代 → 組 StreamMessage → 扇出。
     * @param {string} user
     * @param {string} message
     * @param {Object} [options]
     * @param {string} [options.img]
     * @param {string} [options.giftImg]
     * @param {boolean} [options.isMain=true]
     * @param {boolean} [options.useTTS=isMain] 是否朗讀；加入／非主要事件預設跟隨 isMain。
     * @param {string} [options.entrySource] 平台原始進場來源（例如 homepage_hot-live_cell）。
     * @param {number} [options.userNum]
     * @param {Array} [options.userList]
     * @param {string} [options.category] 訊息分類（供端點過濾）。
     * @param {string} [options.platform] 來源平台（tiktok／twitch／kick／youtube／odysee）。
     * @param {string} [options.dedupUser] 覆寫去重比對的使用者。
     * @param {string} [options.dedupMessage] 覆寫去重比對的訊息。
     * @param {string} [options.dedupVariant] 額外去重辨識（測試訊息可用頭貼區分）。
     * @param {Object} [options.session] 本場累計（加入／點讚／聊天）。
     * @param {Object} [options.guard] 安全冷卻狀態；monitor 只顯示提示，不寫入歷史。
     * @param {boolean} [options.isTest] 測試訊息；歷史不保存。
     * @returns {boolean} 是否實際送出（false = 被去重擋下）。
     */
    sendMessage(user, message, { img = '', giftImg = '', isMain = true, useTTS = isMain, entrySource = '', userNum = 0, userList = [], category, platform,
        dedupUser, dedupMessage, dedupVariant = '', session = null, guard = null, isTest = false } = {}) {
        const checkUser = String(dedupUser ?? user).trim();
        const checkMsg = String(dedupMessage ?? message).trim();
        const normalizedSource = typeof entrySource === 'string' ? entrySource.trim().slice(0, 200) : '';
        if (this.dedup.isDuplicate(checkUser, checkMsg, dedupVariant)) {
            this.logger.log?.(`🚫內部 重複訊息跳過: ${user} ${message} (原始: ${checkUser} : ${checkMsg})`);
            return false;
        }
        const payload = {
            type: 'StreamMessage',
            ...(category ? { category } : {}),
            ...(platform ? { platform } : {}),
            user: String(user),
            message: this.replaceEmojis(String(message)),
            img: this.mediaUrl(img),
            giftImg: this.mediaUrl(giftImg),
            isMain: Boolean(isMain),
            useTTS: Boolean(useTTS),
            ...(normalizedSource ? { entrySource: normalizedSource } : {}),
            userNum: Number(userNum),
            userList,
            ...(session && typeof session === 'object' ? { session } : {}),
            ...(guard && typeof guard === 'object' ? { guard } : {}),
            ...(isTest ? { isTest: true } : {})
        };
        this.send(payload);
        return true;
    }
}

/**
 * 解析單一端點設定字串：`tcp://host:port` 或 `tcp://host:port?filter=chat,gift`。
 * @param {string} entry
 * @returns {{url: string, filter: (string|undefined)}}
 */
export function parseEndpointSpec(entry) {
    const text = String(entry || '').trim();
    const qIndex = text.indexOf('?');
    if (qIndex === -1) return { url: text, filter: undefined };
    const url = text.slice(0, qIndex);
    const filter = new URLSearchParams(text.slice(qIndex + 1)).get('filter') || undefined;
    return { url, filter };
}

/**
 * 把 SOCKET_APIS 輸入切成端點清單。
 * 分隔：換行或分號一定分隔；逗號只在「該段不含 ?」時才分隔，
 * 避免把 `?filter=chat,gift` 的逗號拆開。
 * @param {(string|string[])} input
 * @returns {string[]}
 */
export function splitApis(input) {
    if (Array.isArray(input)) return input.map(value => String(value).trim()).filter(Boolean);
    const parts = [];
    for (const chunk of String(input || '').split(/[\n;]+/)) {
        const trimmed = chunk.trim();
        if (!trimmed) continue;
        if (trimmed.includes('?')) parts.push(trimmed);
        else for (const sub of trimmed.split(',')) { const s = sub.trim(); if (s) parts.push(s); }
    }
    return parts;
}

/**
 * 依環境設定建立 hub。
 * 端點來源：`socketApi`（單一）＋ `apis`（多筆，見 splitApis 的分隔規則）。
 * 相同網址會合併；未帶 filter 者＝全收，帶 filter 者只收指定 category。
 * @param {Object} [options]
 * @param {string} [options.socketApi] 單一端點網址。
 * @param {(string|string[])} [options.apis] 額外端點（可含 ?filter=）。
 * @param {boolean} [options.enabled=true]
 * @param {() => void} [options.onConnect]
 * @param {(payload: object) => void} [options.onSend] 每送出一則 payload 時的回呼（監控鏡像用）。
 * @param {(value: string) => string} [options.replaceEmojis]
 * @param {import('./dedup.mjs').MessageDedup} [options.dedup]
 * @param {Object|null} [options.mediaCache] 圖片快取（需有 localUrl）。
 * @param {(info: Object) => void} [options.onTransportFailure] 任一端點連線失敗時的回呼。
 * @param {(info: Object) => void} [options.onTransportRecover] 任一端點恢復連線時的回呼。
 * @param {Console} [options.logger=console]
 * @returns {SocketHub}
 */
export function createHub({ socketApi, apis = [], enabled = true, onConnect, onSend, replaceEmojis, dedup,
    mediaCache = null, onTransportFailure, onTransportRecover, logger = console } = {}) {
    const specs = [];
    if (socketApi) specs.push(socketApi);
    for (const api of splitApis(apis)) specs.push(api);

    // 合併相同網址；收集各自的 filter（null 代表全收）。
    const byUrl = new Map();
    for (const spec of specs) {
        const { url, filter } = parseEndpointSpec(spec);
        if (!url) continue;
        if (!byUrl.has(url)) byUrl.set(url, new Set());
        const filters = byUrl.get(url);
        if (filter === undefined) {
            filters.add(null);
        } else {
            for (const name of String(filter).split(',')) {
                const trimmed = name.trim();
                if (trimmed) filters.add(trimmed);
            }
        }
    }

    const endpoints = [];
    for (const [url, filters] of byUrl) {
        const filter = filters.has(null) ? undefined : [...filters];
        // 即使 enabled=false 也建立端點，之後才能透過 setEnabled 動態連線。
        endpoints.push(new SocketEndpoint({ url, enabled, filter, onConnect,
            onFailure: onTransportFailure, onRecover: onTransportRecover, logger }));
    }
    return new SocketHub({ endpoints, dedup, replaceEmojis, onSend, mediaCache,
        onTransportFailure, onTransportRecover, logger });
}
