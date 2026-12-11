const http = require('http');
const { spawn } = require('child_process');
const { URL } = require('url')

const fs = require('fs');
const path = require('path');
const { isDeepStrictEqual } = require('node:util');
const kickTokens = require('./ScriptLib/kick/tokens.cjs');
const youtubeTokens = require('./ScriptLib/youtube/tokens.cjs');

// PKCE helpers for Kick OAuth
function base64URLEncode(buffer) {
    return buffer.toString('base64')
        .replace(/\+/g, '-')
        .replace(/\//g, '_')
        .replace(/=+$/, '');
}

let pkceVerifier = null;
let pkceChallenge = null;
let _twitchOAuthCode = null;
let isBark = false;
let isNtfy = false;
let isSocket = false;

let messageFilter = null;
import('./MessageFilter.js').then(mod => {
    messageFilter = mod.default || mod;
}).catch(err => {
    console.error('❌ 無法載入 MessageFilter 模組:', err);
});


var TEST_LOG = [
    Date.now().toLocaleString(),
    "測試主 LOG文件"
]

writeLog("Default",TEST_LOG.join("\n"))

process.loadEnvFile(".env"); // 讀取 .env
// 提醒由主服務啟動，不依賴聊天子程序或是否有人開啟人流頁。
const { servePlanner, planner } = require('./TrafficReminderRoutes.cjs');
const { database } = require('./TrafficRoutes.cjs');
const { createAudienceTracker } = require('./ScriptLib/audience/tracker.cjs');
const { createAudienceRoutes } = require('./AudienceRoutes.cjs');
// 觀眾活躍度獨立存放；場次邊界只向 traffic 讀取，不參與分類。
const audience = createAudienceTracker({
    sessionFor(platform, time) {
        const row = database.db.prepare(`SELECT id FROM sessions WHERE platform=? AND started<=?
            AND (ended IS NULL OR ended>=?) ORDER BY started DESC LIMIT 1`).get(platform, time, time);
        return row ? row.id : null;
    },
    recentSessions(platform, limit) {
        return database.db.prepare('SELECT id FROM sessions WHERE platform=? ORDER BY started DESC LIMIT ?')
            .all(platform, limit).map(row => row.id);
    },
    timezone: () => planner.settings().timezone
});
const serveAudience = createAudienceRoutes(audience);
const mediaRoutes = require('./MediaRoutes.cjs');
const { defaultMediaCache } = require('./ScriptLib/media/cache.cjs');
const serveMedia = mediaRoutes.createMediaRoutes();
const serveMediaAdmin = mediaRoutes.createMediaAdminRoutes();
const { DiagnosticsStore } = require('./ScriptLib/diagnostics/store.cjs');
const { DiagnosticsSocketClient } = require('./ScriptLib/diagnostics/socket-client.cjs');
const { resolveDiagnosticsTarget } = require('./ScriptLib/diagnostics/target.cjs');
const { createDiagnosticsRoutes } = require('./DiagnosticsRoutes.cjs');
const diagnosticsStore = new DiagnosticsStore();
const diagnosticsSocket = new DiagnosticsSocketClient({ store: diagnosticsStore });
const diagnosticsRoutes = createDiagnosticsRoutes(diagnosticsStore, {
    token: process.env.DIAGNOSTICS_TOKEN || '',
    socketClient: diagnosticsSocket,
    resolveTarget: () => resolveDiagnosticsTarget(process.env),
    allowLocal: !/^(0|false|no|off)$/i.test(process.env.DIAGNOSTICS_ALLOW_LOCAL || '1')
});
if (/^(1|true|yes|on)$/i.test(process.env.DIAGNOSTICS_SOCKET_ENABLED || '')) {
    const target = resolveDiagnosticsTarget(process.env);
    if (target.configured) {
        diagnosticsSocket.start(target.host, target.port);
    } else {
        console.warn('[Diagnostics] DIAGNOSTICS_SOCKET_ENABLED=1，但 SOCKET_API 尚未設定；略過自動訂閱。');
    }
}
const audiencePrune = setInterval(() => {
    try { audience.prune(180); } catch (error) { console.error('[Audience] 清理失敗:', error.message); }
}, 24 * 3600000);
audiencePrune.unref();

// 直播訊息歷史：子程序一場寫入同一 session，重啟後仍可回顧。
const { createMonitorHistoryStore } = require('./ScriptLib/monitor/store.cjs');
const monitorHistory = createMonitorHistoryStore({
    retentionDays: Number(process.env.MONITOR_HISTORY_DAYS) || 14,
    maxSessions: Number(process.env.MONITOR_HISTORY_SESSIONS) || 10,
    maxMessagesPerSession: Number(process.env.MONITOR_HISTORY_MAX_MESSAGES) || 20000,
    mediaCache: defaultMediaCache
});
const serveMonitorHistory = require('./MonitorRoutes.cjs').createMonitorRoutes(monitorHistory);
const mediaPrune = setInterval(() => {
    try { defaultMediaCache.prune(); } catch (error) { console.error('[MediaCache] prune 失敗:', error.message); }
}, 3600000);
mediaPrune.unref();
let monitorSessionId = null;
let monitorSessionInfo = null;

let tiktokProcess = null;
let logStore = null;
const { RuntimeState } = require('./ScriptLib/runtime/state.cjs');
const runtimeState = new RuntimeState(Date.now, { stopTimeoutMs: 15000, logger: (...parts) => pushLog('[RUNTIME]', ...parts) });
const { sendRuntimePage, serveRuntime } = require('./RuntimeRoutes.cjs');
const { DIAGNOSTIC_COMMANDS } = require('./ScriptLib/runtime/diagnostics.cjs');
const pendingDiagnostics = new Map();
let diagnosticSeq = 0;

/**
 * 透過既有 IPC 詢問執行中的子程序；只接受白名單命令，不執行任意程式碼。
 * @param {string} command
 * @returns {Promise<Object>}
 */
function runRuntimeDiagnostic(command) {
    const name = String(command || '').trim().toLowerCase();
    if (!DIAGNOSTIC_COMMANDS.includes(name)) {
        throw Object.assign(new Error(`不支援的診斷命令：${name || '(空白)'}`), { status: 400, code: 'INVALID_DIAGNOSTIC_COMMAND' });
    }
    if (!tiktokProcess || !tiktokProcess.connected) {
        throw Object.assign(new Error('目前沒有執行中的聊天子程序'), { status: 409, code: 'RUNTIME_STOPPED' });
    }
    const requestId = `diag-${Date.now().toString(36)}-${++diagnosticSeq}`;
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
            pendingDiagnostics.delete(requestId);
            reject(Object.assign(new Error('子程序診斷逾時'), { status: 504, code: 'DIAGNOSTIC_TIMEOUT' }));
        }, 5000);
        timer.unref?.();
        pendingDiagnostics.set(requestId, { resolve, reject, timer, command: name });
        try {
            tiktokProcess.send({ type: 'DIAGNOSTIC_REQUEST', requestId, command: name }, error => {
                if (!error) return;
                clearTimeout(timer);
                pendingDiagnostics.delete(requestId);
                reject(Object.assign(new Error(`無法送出診斷請求：${error.message}`), { status: 500, code: 'DIAGNOSTIC_SEND_FAILED' }));
            });
        } catch (error) {
            clearTimeout(timer);
            pendingDiagnostics.delete(requestId);
            reject(Object.assign(new Error(`無法送出診斷請求：${error.message}`), { status: 500, code: 'DIAGNOSTIC_SEND_FAILED' }));
        }
    });
}

let logs = [];
const MAX_LOG_LINES = 200; // 記憶體即時 console；歷史請查 /logs
const { LogStore } = require('./ScriptLib/logs/store.cjs');
const { createChildOutputAccumulator } = require('./ScriptLib/logs/child-output.cjs');
try {
    logStore = new LogStore({
        file: path.join(__dirname, 'data', 'logs.sqlite'),
        retentionDays: Number(process.env.LOG_RETENTION_DAYS) || 14,
        maxRows: Number(process.env.LOG_MAX_ROWS) || 200000
    });
} catch (error) {
    console.error('[LogStore] 初始化失敗，歷史日誌停用:', error.message);
}
const serveLogs = logStore ? require('./LogRoutes.cjs').createLogRoutes(logStore) : null;
if (logStore) {
    const logPrune = setInterval(() => logStore.prune(), 3600000);
    logPrune.unref?.();
}

const sseClients = new Set();

// 直播訊息監控：子程序以 IPC 鏡像回來的 socket payload（有界環形緩衝）＋監控頁 SSE client。
const MAX_STREAM_MESSAGES = 500;
const streamMessages = [];
const messageClients = new Set();
const MESSAGE_CATEGORIES = require('./ScriptLib/messages/categories.cjs').MESSAGE_CATEGORIES;

/** 把場次邊界通知送到所有監控頁；/status/stream/messages 也會在初次連線時補送。 */
function broadcastMonitorSession(info) {
    if (!info) return;
    const payload = { type: 'monitor-session', ...info };
    for (const client of messageClients) {
        try { client.write(`data: ${JSON.stringify(payload)}\n\n`); }
        catch { messageClients.delete(client); }
    }
}

/**
 * 開始新的監控場次；舊場次若還開著先收尾。
 * 不保留上一場的即時緩衝，舊訊息只從歷史 API 讀取。
 * @returns {string|null} 新場次 id。
 */
function startMonitorSession() {
    if (monitorSessionId) endMonitorSession(monitorSessionId, { notify: false });
    const startedAt = Date.now();
    try {
        const id = monitorHistory.startSession({ startedAt });
        monitorSessionId = id;
        monitorSessionInfo = { sessionId: id, state: 'started', startedAt };
        streamMessages.length = 0;
        broadcastMonitorSession(monitorSessionInfo);
        return id;
    } catch (error) {
        pushLog('[MonitorHistory] 建立場次失敗:', error.message);
        monitorSessionId = null;
        return null;
    }
}

/**
 * 結束目前監控場次；通知監控頁切換到歷史，並清空即時緩衝。
 * @param {string} id
 * @param {{notify?: boolean}} [options]
 */
function endMonitorSession(id, { notify = true } = {}) {
    if (!id) return;
    let ended = false;
    try {
        monitorHistory.endSession(id);
        ended = true;
    } catch (error) {
        pushLog('[MonitorHistory] 結束場次失敗:', error.message);
    }
    if (monitorSessionId !== id) return;
    monitorSessionId = null;
    if (monitorSessionInfo?.sessionId === id) monitorSessionInfo = { ...monitorSessionInfo, state: 'ended', endedAt: Date.now() };
    streamMessages.length = 0;
    if (notify && ended) broadcastMonitorSession(monitorSessionInfo);
}

/**
 * 收到子程序鏡像的 socket 訊息：存入緩衝並推送給監控頁。
 * @param {object} payload 已組好的 socket payload（含 category／platform）。
 */
function pushStreamMessage(payload) {
    if (!payload || typeof payload !== 'object') return;
    const entry = { t: Date.now(), ...payload };
    if (!entry.guard) {
        try {
            const audienceInfo = audience.observe(entry);
            if (audienceInfo) entry.audience = audienceInfo;
        } catch (error) {
            console.error('[Audience] 活躍度寫入失敗:', error.message);
        }
    }
    streamMessages.push(entry);
    if (streamMessages.length > MAX_STREAM_MESSAGES) streamMessages.shift();
    if (monitorSessionId && !entry.guard) {
        try { monitorHistory.append(monitorSessionId, entry); }
        catch (error) { console.error('[MonitorHistory] 寫入失敗:', error.message); }
    }
    for (const client of messageClients) {
        try { client.write(`data: ${JSON.stringify(entry)}\n\n`); }
        catch { messageClients.delete(client); }
    }
}

// 測試訊息的精確結果（sent／duplicate／filtered／ignored／offline）；不含訊息本文。
const MAX_TEST_RESULTS = 100;
const testResults = [];
const testResultClients = new Set();

/** 推送測試結果給診斷 SSE；只保留最近 100 筆。 */
function pushTestResult(payload) {
    if (!payload || typeof payload !== 'object' || typeof payload.testId !== 'string' || !payload.testId) return;
    const notify = payload.notify && typeof payload.notify === 'object' ? payload.notify : {};
    const entry = {
        t: Date.now(), testId: payload.testId,
        mode: payload.mode === 'raw' ? 'raw' : 'chat',
        endpoints: Number.isFinite(Number(payload.endpoints)) ? Math.max(0, Number(payload.endpoints)) : null,
        status: typeof payload.status === 'string' ? payload.status : 'unknown',
        remainingMs: Number.isFinite(payload.remainingMs) ? Math.max(0, payload.remainingMs) : 0,
        notify: {
            status: typeof notify.status === 'string' ? notify.status : 'skipped',
            channels: Array.isArray(notify.channels)
                ? notify.channels.slice(0, 10).map(channel => ({
                    name: typeof channel?.name === 'string' ? channel.name : '',
                    ok: channel?.ok === true
                }))
                : []
        }
    };
    testResults.push(entry);
    if (testResults.length > MAX_TEST_RESULTS) testResults.shift();
    for (const client of testResultClients) {
        try { client.write(`data: ${JSON.stringify(entry)}\n\n`); }
        catch { testResultClients.delete(client); }
    }
}

var cacheKeywordDataTop = []
var cacheKeywordDataAll = []
// 自動剪輯分析歷史：執行時存記憶體（由 TikTok.js 透過 stdout 推播），僅在 TikTok.js 結束時寫入磁碟
var cacheAutoClipStats = { config: {}, stats: [] }
var lastAutoClipStatsLogAt = 0 // 自動剪輯統計心跳節流（避免每次推播洗版）
const { AutoClipHistory } = require('./ScriptLib/autoclip/history.cjs');
const { tiktokChatSource } = require('./ScriptLib/tiktok/source.cjs');
const autoClipHistory = new AutoClipHistory(path.join(__dirname, 'data', 'autoclip.sqlite'));
try {
    autoClipHistory.importLegacy(path.join(__dirname, 'autoclip_stats.json'));
    autoClipHistory.prune(30);
} catch (error) {
    console.warn('AutoClip 歷史初始化失敗:', error.message);
}
var stdoutBuffer = ''
let childOutput = createChildOutputAccumulator();

function recordMessageStat(message, metadata = {}) {
    if (!message) return;
    if (messageFilter) messageFilter.recordMessageStat(message, metadata);
}

function getTopMessages(limit = 10) {
    return messageFilter ? messageFilter.getTopMessages(limit) : [];
}

function getAllMessageStatsSorted() {
    return messageFilter ? messageFilter.getAllMessageStatsSorted() : [];
}

function processFilter({ user, message } = {}) {
    return messageFilter ? messageFilter.processFilter({ user, message }) : { user, message, blocked: false, modified: false };
}

// 頻率規則（throttle）summarize 的摘要：/chat 轉接路徑的狀態在這個行程，定時轉給 TikTok.js 顯示。
setInterval(() => {
    if (!messageFilter) return;
    try {
        for (const summary of messageFilter.takeThrottleSummaries()) {
            sendToTikTok({ type: 'ThrottleSummary', user: summary.user, message: summary.message });
        }
    } catch (err) {
        pushLog('⚠️ 頻率摘要送出失敗:', err.message);
    }
}, 5000).unref();

function readFileStats() {
    try {
        const previous = JSON.parse(fs.readFileSync('./message_stats.json', 'utf-8'));
        return Array.isArray(previous) ? previous : [];
    } catch { return []; }
}

function mergeWithFileStats(previous, snapshot) {
    return messageFilter ? messageFilter.mergeStatEntries(previous, snapshot) : snapshot;
}

function SaveCacheKeywordDataAll() {
    const previous = readFileStats();
    const merged = mergeWithFileStats(previous, getAllMessageStatsSorted());
    cacheKeywordDataAll = merged;
    // 合併結果與檔案相同時不重寫，避免每次開關都產生無謂的磁碟 IO。
    if (isDeepStrictEqual(merged, previous)) {
        pushLog('💾 message_stats.json 無變動，略過寫入（共 ' + merged.length + ' 條）', "Top", cacheKeywordDataTop);
        return;
    }
    fs.writeFileSync('./message_stats.json', JSON.stringify(merged, null, 2));
    pushLog('💾 已將所有關鍵字統計寫入 message_stats.json (合併檔案, 共 ' + merged.length + ' 條)', "Top", cacheKeywordDataTop);
}


/**
 * 將日誌訊息追加到檔案尾端
 * @param {string} filename - 日誌檔案名稱
 * @param {string} message - 要寫入的訊息
 */
function writeLog(filename="Main_Log.log", message) {

    var FileN = filename
    if (filename.toLowerCase().startsWith("default")) {
    console.log("使用預設",FileN)
    FileN = "Main_Log.log"
    }
    const logPath = path.resolve(__dirname, FileN);
    const logLine = `${new Date().toLocaleString()} - ${message}\n`;

    fs.appendFile(logPath, logLine, (err) => {
        if (err) {
        console.error('寫入日誌失敗:', err);
        }
    });

}

/**
 * 日誌推送函數，會同時推送給所有 SSE client
 * @param  {...any} line 
 */
/**
 * 由日誌行開頭的 [TAG] 推斷類型，供日誌面板分類與上色。
 * @param {string} text 已合併的日誌文字
 * @returns {'error'|'out'|'system'|'metrics'|'info'}
 */
function classifyLogLevel(text) {
    const tag = /^\[([A-Za-z]+)\]/.exec(text)?.[1]?.toLowerCase();
    if (tag === 'err') return 'error';
    if (tag === 'out') return 'out';
    if (tag === 'system' || tag === 'runtime') return 'system';
    if (tag === 'metrics') return 'metrics';
    return 'info';
}

function pushLog(...line) {


    console.log(...line);


    const text = line.map(item =>
        typeof item === 'object' ? JSON.stringify(item) : String(item)
    ).join(' ');
    const entry = { t: Date.now(), level: classifyLogLevel(text), text };
    try { logStore?.append({ t: entry.t, text, session: monitorSessionId || null }); }
    catch (error) { console.error('[LogStore] 寫入失敗:', error.message); }

    logs.push(entry);
    if (logs.length > MAX_LOG_LINES) logs.shift();



    // 推送給所有 SSE client：純文字端點沿用原格式；結構化端點收到 JSON。
    for (const client of sseClients) {
        client.write(client.structured ? `data: ${JSON.stringify(entry)}\n\n` : `data: ${text}\n\n`);
    }

}


function sendToTikTok(obj) {

    if (tiktokProcess && !tiktokProcess.killed) {
        pushLog("正在運行主TikTok,js 傳遞Socket與訊息紀錄")
        try {
            tiktokProcess.stdin.write(JSON.stringify(obj) + '\n');
        } catch (err) {
            pushLog(`寫入 TikTok 進程失敗: ${err.message}`)
        }
    } else {
        pushLog("未運行TikTok.js")
    }

}

const serveSocketTest = require('./SocketTestRoutes.cjs').createSocketTestRoutes({
    sendToTikTok,
    pushTestResult,
    hasChild: () => Boolean(tiktokProcess && !tiktokProcess.killed)
});

function socketKey(value) {
    return String(value || '').trim().replace(/^[a-z]+:\/\//i, '').split(/[/?#]/, 1)[0].toLowerCase();
}

function splitSocketSpecs(value) {
    return String(value || '').split(/[\n;]+/).flatMap(part => {
        const text = part.trim();
        if (!text) return [];
        return text.includes('?') ? [text] : text.split(',').map(item => item.trim()).filter(Boolean);
    });
}

/** 正式 Socket 端點清單；只回傳 host:port，供容量測試選擇。 */
function productionSocketInfo() {
    const targets = [...new Set([
        process.env.SOCKET_API || 'tcp://localhost:9322',
        ...splitSocketSpecs(process.env.SOCKET_APIS)
    ].map(socketKey).filter(Boolean))].sort();
    return { enabled: Boolean(isSocket), configured: targets.length > 0, targets };
}

/**
 * 壓力測試只允許專用 Socket，且不可與正式端點相同。
 * 回傳頁面顯示用的 host:port，不暴露 query／憑證。
 */
function pressureSocketInfo() {
    const target = String(process.env.PRESSURE_SOCKET_API || '').trim();
    if (!target) return { configured: false, target: '', reason: 'missing' };
    const production = new Set(productionSocketInfo().targets);
    const display = target.replace(/^[a-z]+:\/\//i, '').split(/[/?#]/, 1)[0];
    if (production.has(socketKey(target))) {
        return { configured: false, target: display, reason: 'same-as-production' };
    }
    return { configured: true, target: display, reason: '' };
}

const pressureRoutes = require('./PressureRoutes.cjs').createPressureRoutes({
    hasChild: () => Boolean(tiktokProcess && !tiktokProcess.killed),
    pressureSocket: pressureSocketInfo,
    productionSocket: productionSocketInfo,
    // 使用 MediaCache 實際解析出的 LAN URL，避免未設定環境變數時頁面誤顯示 X。
    mediaBaseUrl: () => defaultMediaCache.baseUrl,
    log: (line) => pushLog(line)
});



// server.js
const crypto = require('crypto');


const server_tokenFile = path.join(__dirname, 'server_tokens.json');

// 控制台登入 token 的有效期；cookie Max-Age 必須與它一致。
const CONTROL_TOKEN_TTL_SECONDS = Math.max(60, Number(process.env.CONTROL_TOKEN_TTL_SECONDS) || 14 * 24 * 60 * 60);
const CONTROL_TOKEN_TTL_MS = CONTROL_TOKEN_TTL_SECONDS * 1000;

// 用 Map 儲存 token -> expiry
var validTokens = new Map();


// 啟動時載入
if (fs.existsSync(server_tokenFile)) {
    const data = JSON.parse(fs.readFileSync(server_tokenFile, 'utf8'));
    validTokens = new Map(Object.entries(data));
}

    // 儲存到檔案
    function saveTokens() {
    const obj = Object.fromEntries(validTokens);
    fs.writeFileSync(server_tokenFile, JSON.stringify(obj, null, 2));
}

// 建立 token；登入當下就落地，避免重啟後尚未驗證過的 token 消失。
function createToken() {
    const token = crypto.randomBytes(32).toString('hex');
    validTokens.set(token, Date.now() + CONTROL_TOKEN_TTL_MS);
    saveTokens();
    return token;
}

// 驗證 token；只有建立／過期清理時才寫檔，不在每個請求重寫。
function isValidToken(token) {
    if (!token) return false;
    const expiry = validTokens.get(token);
    if (!expiry) return false;
    if (Date.now() > expiry) {
        validTokens.delete(token);
        saveTokens();
        return false;
    }
    return true;
}

/**
 * 安全遮罩函式：只保留開頭與結尾少量字元，避免日誌洩漏大部分金鑰。
 * @param {string} key - 要保護的字串或金鑰
 * @param {number} visible - 開頭／結尾各保留幾個字元
 * @returns {string} - 遮罩後的字串
 */
function maskKey(key, visible = 4) {
    if (typeof key !== "string" || !key) return "";
    if (key.length <= visible * 2) return "*".repeat(key.length);
    return `${key.slice(0, visible)}…${key.slice(-visible)}`;
}

function parseCookies(req) {
    const cookies = req.headers.cookie || '';
    const result = {};
    cookies.split(';').forEach(c => {
        const parts = c.trim().split('=');
        if (parts.length >= 2) result[parts[0].trim()] = parts.slice(1).join('=');
    });
    return result;
}

/** 新舊入口共用程序啟動；同步鎖定程序，避免連續請求重複建立。 */
function startRuntime(url) {
    if (tiktokProcess) throw Object.assign(new Error('程序已啟動或正在停止'), { status: 409, code: 'RUNTIME_BUSY' });
        console.log("開啟通知!!");

        // ✅ 新增：解析 query


        const user = url.searchParams.get('user') ?? ''
        const twitchUser = url.searchParams.get('twitchUser') ?? ''
        const kickUser = url.searchParams.get('kickUser') ?? ''
        const odyseeUser = url.searchParams.get('odyseeUser') ?? ''
        const youtubeUser = url.searchParams.get('youtubeUser') ?? ''

        var isTK = url.searchParams.get('isTK') === '1'
        var isTwitch = url.searchParams.get('isTwitch') === '1'
        var isKick = url.searchParams.get('isKick') === '1'
        var isOdysee = url.searchParams.get('isOdysee') === '1'
        var isYoutube = url.searchParams.get('isYouTube') === '1'

        isBark = url.searchParams.get('isBark') === '1'
        isNtfy = url.searchParams.get('isNtfy') === '1'
        isSocket = url.searchParams.get('isSocket') === '1'
        const isBoth = url.searchParams.get('isBoth') === '1'
        const platforms = url.searchParams.get('platforms')  // e.g. "tiktok,twitch,kick"

        // platforms 參數優先：可任意組合平台
        if (platforms) {
            const list = platforms.split(',').map(p => p.trim().toLowerCase())
            isTK = list.includes('tiktok')
            isTwitch = list.includes('twitch')
            isKick = list.includes('kick')
            isOdysee = list.includes('odysee')
            isYoutube = list.includes('youtube')
        } else if (isBoth) {
            // 向後相容：isBoth=1 → tiktok + twitch
            isTK = true
            isTwitch = true
        }

        if (twitchUser) process.env.TWITCH_USER_NAME = twitchUser;
        if (kickUser) process.env.KICK_USER_NAME = kickUser;
        if (odyseeUser) process.env.ODYSEE_CHANNEL_NAME = odyseeUser;
        if (youtubeUser) process.env.YOUTUBE_CHANNEL_ID = youtubeUser;

        pushLog('Starting TikTok.js with user=', user, 'isTK=', isTK);
        pushLog('isBark=', isBark, 'isNtfy=', isNtfy, 'isSocket=', isSocket, 'isTwitch=', isTwitch, 'isKick=', isKick, 'isOdysee=', isOdysee, 'isYoutube=', isYoutube);
        pushLog('isBoth=', isBoth, 'platforms=', platforms);
        if (twitchUser) pushLog('Twitch user=', twitchUser);
        if (kickUser) pushLog('Kick user=', kickUser);
        if (odyseeUser) pushLog('Odysee user=', odyseeUser);
        if (youtubeUser) pushLog('Youtube user=', youtubeUser);

        logs = [];
        pushLog('[SYSTEM] Starting TikTok.js');
        pushLog(`[SYSTEM] user=${user} ${isTK ? '(TikTok)' : ''}${isTwitch ? '(Twitch)' : ''}${isKick ? '(Kick)' : ''}${isOdysee ? '(Odysee)' : ''}${isYoutube ? '(Youtube)' : ''}`);

        // ✅ 關鍵：把參數傳給 node
        const args = ['--require', path.join(__dirname, 'ScriptLib/runtime/resource-preload.cjs'), 'TikTok.js']
        if (user) args.push(user)

        // 若有 platforms 則傳遞組合字串，否則逐一傳遞個別旗標
        const activePlatforms = []
        if (isTK) activePlatforms.push('tiktok')
        if (isTwitch) activePlatforms.push('twitch')
        if (isKick) activePlatforms.push('kick')
        if (isOdysee) activePlatforms.push('odysee')
        if (isYoutube) activePlatforms.push('youtube')
        if (activePlatforms.length > 0) {
            args.push(`--platforms=${activePlatforms.join(',')}`)
        }

        if (isBark) args.push('--bark')
        if (isNtfy) args.push('--ntfy')
        if (isSocket) args.push('--socket')
        // 向後相容：仍保留個別旗標給舊版 TikTok.js
        if (isTK) args.push('--tiktok')
        if (isTwitch) args.push('--twitch')
        if (isKick) args.push('--kick')
        if (isOdysee) args.push('--odysee')
        if (isYoutube) args.push('--youtube')
        if (isBoth) args.push('--both')

        // Persist the parent baseline so a new child continues the same counts.
        SaveCacheKeywordDataAll();
        const launchMonitorSession = startMonitorSession();
        tiktokProcess = spawn(process.execPath, args, { stdio: ['pipe', 'pipe', 'pipe', 'ipc'] });

        if (isTK && tiktokChatSource() === 'browser') {
            const handle = user || process.env.TIKTOK_NAME || '';
            if (!handle) {
                pushLog('[BROWSER] TikTok browser 模式缺少帳號，無法開啟直播頁');
            } else {
                const { openTikTokLive } = require('./BrowserRoutes.cjs');
                void openTikTokLive(handle).then(result => {
                    pushLog('[BROWSER] 已開啟 TikTok 直播頁:', result.url);
                    pushLog('[BROWSER] 請確認專用瀏覽器已安裝 TikTokChat.user.js；不要另開 Edge 掛同一支腳本。');
                }).catch(error => {
                    pushLog('[BROWSER] 開啟 TikTok 直播頁失敗:', error.message);
                });
            }
        } else if (isTK && tiktokChatSource() === 'manual') {
            pushLog('[BROWSER] TikTok manual 模式：不開程式瀏覽器，請自行在 Edge／Tampermonkey 開啟 userscript。');
        }

        const launchedProcess = tiktokProcess;
        launchedProcess.on('message', event => {
            if (tiktokProcess !== launchedProcess) return;
            if (event?.type === 'TRAFFIC_EVENT') require('./TrafficRoutes.cjs').traffic.record(event.data);
            else if (event?.type === 'STREAM_MESSAGE') pushStreamMessage(event.data);
            else if (event?.type === 'TEST_RESULT') pushTestResult(event.data);
            else if (event?.type === 'PLATFORM_STATE' && event.data?.platform) {
                runtimeState.setPlatformState(event.data.platform, event.data.state, event.data.error || null);
            } else if (event?.type === 'TRANSPORT_STATE' && event.data) {
                runtimeState.setTransports(event.data);
            } else if (event?.type === 'DIAGNOSTIC_RESULT' && event.requestId) {
                const pending = pendingDiagnostics.get(event.requestId);
                if (pending) {
                    clearTimeout(pending.timer);
                    pendingDiagnostics.delete(event.requestId);
                    if (event.ok === false) {
                        pending.reject(Object.assign(new Error(event.error || '診斷失敗'), { status: 502, code: 'DIAGNOSTIC_FAILED' }));
                    } else {
                        pending.resolve(event.data ?? null);
                    }
                }
            }
        });
        runtimeState.attach(launchedProcess, activePlatforms);
        runtimeState.data.features = { isSocket, isBark, isNtfy };
        runtimeState.setTransports({ socket: isSocket, bark: isBark, ntfy: isNtfy });
        launchedProcess.once('error', error => {
            pushLog('[SYSTEM] 程序啟動失敗:', error.code || 'PROCESS_ERROR');
            if (tiktokProcess === launchedProcess) tiktokProcess = null;
            if (monitorSessionId && monitorSessionId === launchMonitorSession) {
                endMonitorSession(monitorSessionId);
            }
        });
        launchedProcess.stdin.on('error', error => pushLog('[SYSTEM] 程序輸入錯誤:', error.code || 'STDIN_ERROR'));

        stdoutBuffer = ''; // 新進程開始，重置緩衝
        childOutput = createChildOutputAccumulator();

        tiktokProcess.stdout.on('data', (data) => {
            stdoutBuffer += data.toString();

            const lines = stdoutBuffer.split('\n');
            stdoutBuffer = lines.pop(); // 留下未完成的半行

            for (const raw of lines) {
                const output = childOutput.push(raw);
                if (!output) continue;
                const line = output.text.trim();
                if (!line) continue;

                // 多行 JSON 已合併成一筆；分類由第一行（例如「收到 JSON 訊息」）決定。
                if (output.multiline) {
                    pushLog(line.startsWith('[RAW]') ? line : `[OUT] ${line}`);
                    continue;
                }

                // 非 JSON 行：直接顯示；RAW 已有自己的標記，不再包一層 [OUT]。
                if (!line.startsWith('{') || !line.endsWith('}')) {
                    pushLog(line.startsWith('[RAW]') ? line : `[OUT] ${line}`);
                    continue;
                }

                try {
                    const clean = line.replace(/^[^{]*/, '').replace(/[^}]*$/, ''); // 嘗試提取 JSON 部分
                    const json = JSON.parse(clean);

                    var PType = json.type;

                    if (PType == "AUTOCLIP_STATS") {
                        const sessionId = typeof json.session === 'string' && json.session ? json.session : 'live';
                        cacheAutoClipStats = {
                            config: json.data?.config || {},
                            stats: (Array.isArray(json.data?.stats) ? json.data.stats : []).slice(-2000),
                            session: sessionId,
                        };
                        try {
                            autoClipHistory.append(sessionId, cacheAutoClipStats.config, cacheAutoClipStats.stats);
                        } catch (error) {
                            pushLog('⚠️ AutoClip 歷史寫入失敗:', error.message);
                        }
                        // 巨大 JSON 不印原始內容，只印摘要，避免洗版。
                        // 子程序已輸出節流後的狀態列；這裡只保留低頻心跳，確認統計有送達伺服器。
                        const last = cacheAutoClipStats.stats[cacheAutoClipStats.stats.length - 1];
                        const nowMs = Date.now();
                        if (last?.triggered === true || nowMs - lastAutoClipStatsLogAt >= 60000) {
                            lastAutoClipStatsLogAt = nowMs;
                            pushLog(`📈 [AutoClip] 統計更新 (${cacheAutoClipStats.stats.length} 筆, 門檻=${cacheAutoClipStats.config.scoreThreshold}, 最近: 觀眾=${last?.viewers} 基準=${last?.baseViewers} 訊息=${last?.msgRate}/min 分數=${last?.score})`);
                        }
                    } else {
                        if (PType === "top10" || PType === "all") {
                            if (!Array.isArray(json.data)) {
                                pushLog(`[OUT] 關鍵字統計格式錯誤 (${PType}): data 必須為陣列`);
                                continue;
                            }
                            if (PType === "top10") {
                                cacheKeywordDataTop = json.data;
                            } else {
                                cacheKeywordDataAll = json.data;
                                if (messageFilter) messageFilter.mergeStats(json.data);
                            }
                            // 完整快照用於快取／保存，不將聊天與 recent 明細複製進診斷日誌。
                            pushLog(`[OUT] 關鍵字統計已同步 (${PType === "all" ? "完整快照" : "Top 10"}，${json.data.length} 種留言)`);
                        } else {
                            pushLog(`[OUT] ${line}`);
                        }
                    }
                } catch (err) {
                    pushLog('[OUT] JSON 解析或處理失敗（省略原始資料）:', String(err.message).slice(0, 160));
                }
            }
        });

        tiktokProcess.stderr.on('data', (data) => {
            data
                .toString()
                .split('\n')
                .forEach(line => line && pushLog(`[ERR] ${line}`));
        });

        tiktokProcess.on('exit', (code, signal) => {
            // 子程序若在 JSON 區塊中途結束，把已收到的內容留成一筆，不丟棄。
            const pendingOutput = childOutput.flush();
            if (pendingOutput?.text?.trim()) pushLog(`[OUT] ${pendingOutput.text.trim()}`);
            childOutput = createChildOutputAccumulator();
            pushLog(`[SYSTEM] Exit code=${code} signal=${signal}`);
            for (const [requestId, pending] of pendingDiagnostics) {
                clearTimeout(pending.timer);
                pending.reject(Object.assign(new Error('子程序已結束，診斷未完成'), { status: 410, code: 'RUNTIME_STOPPED' }));
                pendingDiagnostics.delete(requestId);
            }
            if (tiktokProcess === launchedProcess) tiktokProcess = null;
            if (monitorSessionId && monitorSessionId === launchMonitorSession) {
                endMonitorSession(monitorSessionId);
            }

            // 離線（TikTok.js 結束）時才把自動剪輯即時快照寫入磁碟；跨場次歷史已在 SQLite。
            try {
                if (cacheAutoClipStats.session) autoClipHistory.finish(cacheAutoClipStats.session);
                fs.writeFileSync(path.join(__dirname, 'autoclip_stats.json'), JSON.stringify(cacheAutoClipStats,"",5), 'utf-8');
                pushLog(`💾 已將自動剪輯分析歷史寫入 autoclip_stats.json (${cacheAutoClipStats.stats.length} 筆)`);
            } catch (err) {
                pushLog('⚠️ 寫入 autoclip_stats.json 失敗:', err.message);
            }
        });







        let consoleLog = `TikTok.js started (user=${user}) isTK=${isTK} isBark=${isBark} isSocket=${isSocket} isTwitch=${isTwitch} isKick=${isKick} isBoth=${isBoth} platforms=${platforms}`;

        pushLog(`[SYSTEM] ${consoleLog}`);


    return runtimeState.snapshot();
}

/** 執行中切換 socket／Bark／ntfy；只送差異，不重啟子程序。 */
function setRuntimeTransports(next = {}) {
    if (!next || typeof next !== 'object' || Array.isArray(next)) {
        throw Object.assign(new Error('收發參數無效'), { status: 400, code: 'INVALID_TRANSPORTS' });
    }
    const payload = {};
    for (const key of ['socket', 'bark', 'ntfy']) {
        if (next[key] !== undefined) {
            if (typeof next[key] !== 'boolean') {
                throw Object.assign(new Error(`${key} 必須是布林值`), { status: 400, code: 'INVALID_TRANSPORTS' });
            }
            payload[key] = next[key];
        }
    }
    if (!Object.keys(payload).length) {
        throw Object.assign(new Error('沒有要套用的收發設定'), { status: 400, code: 'INVALID_TRANSPORTS' });
    }
    if (!tiktokProcess || tiktokProcess.connected === false) {
        throw Object.assign(new Error('目前沒有執行中的聊天子程序'), { status: 409, code: 'RUNTIME_STOPPED' });
    }
    try {
        tiktokProcess.send({ type: 'SET_TRANSPORTS', data: payload });
    } catch (error) {
        throw Object.assign(new Error(`無法通知子程序：${error.message}`), { status: 500, code: 'TRANSPORT_UPDATE_FAILED' });
    }
    runtimeState.setTransports(payload);
    pushLog(`[RUNTIME] 收發設定: ${Object.entries(payload).map(([key, value]) => `${key}=${value}`).join(', ')}`);
    return { ok: true, transports: runtimeState.snapshot().transports };
}

/** 執行中加開平台；不重啟子程序，monitor 場次與統計保持連續。 */
function addRuntimePlatform(platform) {
    const name = String(platform || '').trim().toLowerCase();
    const allowed = new Set(['tiktok', 'twitch', 'kick', 'youtube', 'odysee']);
    if (!allowed.has(name)) {
        throw Object.assign(new Error('不支援的平台'), { status: 400, code: 'INVALID_PLATFORM' });
    }
    if (!tiktokProcess || tiktokProcess.connected === false) {
        throw Object.assign(new Error('目前沒有執行中的聊天子程序'), { status: 409, code: 'RUNTIME_STOPPED' });
    }
    const current = runtimeState.snapshot();
    if ((current.platforms || []).includes(name)) {
        if (current.platformStates?.[name] !== 'failed') {
            throw Object.assign(new Error(`${name} 已在本次執行中`), { status: 409, code: 'PLATFORM_ALREADY_RUNNING' });
        }
        // 上次加開失敗：允許重新嘗試，子程序端也已清除啟動狀態。
        runtimeState.removePlatform(name);
    }
    runtimeState.addPlatform(name);
    try {
        tiktokProcess.send({ type: 'ADD_PLATFORM', platform: name });
    } catch (error) {
        runtimeState.setPlatformState(name, 'failed', error.message);
        throw Object.assign(new Error(`無法通知子程序：${error.message}`), { status: 500, code: 'PLATFORM_ADD_FAILED' });
    }
    pushLog(`[RUNTIME] 加開平台: ${name}`);
    if (name === 'tiktok' && tiktokChatSource() === 'browser') {
        const handle = process.env.TIKTOK_NAME || '';
        if (handle) {
            const { openTikTokLive } = require('./BrowserRoutes.cjs');
            void openTikTokLive(handle).catch(error => pushLog('[BROWSER] 加開 TikTok 瀏覽器失敗:', error.message));
        }
    }
    return { ok: true, platform: name, state: runtimeState.snapshot() };
}

const server = http.createServer((req, res) => {
    if (serveAudience(req,res,isValidToken(parseCookies(req).authToken))) return;
    if (servePlanner(req,res)) return;
    if (require('./TrafficRoutes.cjs').serveTraffic(req,res,isValidToken(parseCookies(req).authToken))) return;
    if (serveMonitorHistory(req, res, isValidToken(parseCookies(req).authToken))) return;
    if (serveLogs && serveLogs(req, res, isValidToken(parseCookies(req).authToken))) return;
    if (require('./RestreamRoutes.cjs').serveRestream(req,res,isValidToken(parseCookies(req).authToken))) return;
    if (serveRuntime(req, res, runtimeState, startRuntime, addRuntimePlatform, setRuntimeTransports, runRuntimeDiagnostic)) return;
    if (diagnosticsRoutes.serveIntake(req, res)) return;
    if (diagnosticsRoutes.servePage(req, res)) return;
    if (diagnosticsRoutes.serveApi(req, res, isValidToken(parseCookies(req).authToken))) return;
    if (diagnosticsRoutes.serveSocket(req, res, isValidToken(parseCookies(req).authToken))) return;
    if (serveMediaAdmin(req, res, isValidToken(parseCookies(req).authToken))) return;
    if (serveSocketTest(req, res, isValidToken(parseCookies(req).authToken))) return;
    if (pressureRoutes.serve(req, res, isValidToken(parseCookies(req).authToken))) return;
    if (serveMedia(req, res)) return;
    if (require('./WebAssets.cjs').serveWebAsset(req, res)) return;
    if (require('./EmojiRoutes.cjs').serveEmoji(req, res, isValidToken(parseCookies(req).authToken))) return;
    if (require('./BrowserRoutes.cjs').serveBrowser(req, res, isValidToken(parseCookies(req).authToken))) return;
    // 供使用者腳本測試主服務位址；與 /chat 一樣不要求登入。
    if (req.method === 'GET' && req.url.split('?')[0] === '/ping') {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: true, service: 'ttw-chat-message-server' }));
        return;
    }
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');

    // =======================
    // /open
    // =======================
    if (req.url.split('?')[0] === '/open') {
        if (tiktokProcess) {
            sendRuntimePage(res);
            return;
        }

        startRuntime(new URL(req.url, 'http://localhost'));

        sendRuntimePage(res);

    }
    // ===============================
    // Chat 主入口
    // ===============================

    else if (req.method === 'POST' && req.url === '/chat') {
        let body = '';

        req.on('data', chunk => {
            body += chunk.toString();
        });

        req.on('end', () => {

            try {



                const raw = JSON.parse(body);
                const data = { ...raw, ...(messageFilter?.normalizeSource(raw, 'userscript') || { platform: 'Unknown', transport: 'userscript', isTest: raw.isTest === true, heatEligible: raw.isTest !== true }), receivedAt: Date.now() };
                const testId = data.isTest === true && typeof data.testId === 'string' && data.testId ? data.testId : null;

                const trafficRecorded = require('./TrafficRoutes.cjs').traffic.record(data);
                // metrics 由主服務直接保存，與聊天及子程序生命週期無關。
                if (data.type === 'metrics') {
                    pushLog(`[METRICS] ${data.platform} 統計${trafficRecorded ? '已記錄' : '未納入（無有效欄位、測試或重複資料）'}`);
                    res.writeHead(200);
                    res.end('OK');
                    return;
                }
                // 壓力測試會連續送大量 JSON；測試訊息不把完整 body 寫進日誌。
                if (data.isTest === true) {
                    pushLog(`[Chat] 測試訊息 testId=${testId || '-'} bytes=${Buffer.byteLength(body)} type=${data.type || 'StreamMessage'}`);
                } else {
                    pushLog('Chat入口📩 收到訊息:', body);
                }
                const { user, message } = data;

                if (data.type === 'audience') {
                    sendToTikTok(data);
                    pushLog('📩 發送 Audience:', data.userNum, `(${(data.userList||[]).length}人)`);
                    res.writeHead(200);
                    res.end("OK");
                    return;
                }

                const fr = processFilter({ user, message });
                if (fr.blocked) {
                    // 另記一筆 filter 事件：只進攔截率／廣告比例，不算聊天數（chat 已在上面記過）。
                    require('./TrafficRoutes.cjs').traffic.record({ ...data, type: 'filter', rule: fr.reason, ad: fr.ad === true });
                    const filterLabel = fr.field === 'throttle' ? '頻率規則阻擋' : '過濾器阻擋';
                    pushLog(`🚫 ${filterLabel}(/chat):`, user, message, `(規則: ${fr.reason}, 欄位: ${fr.field || '—'})`);
                    if (testId) pushTestResult({ testId, status: 'filtered', remainingMs: 0, notify: { status: 'skipped', channels: [] } });
                    res.writeHead(200);
                    res.end("Filtered");
                    return;
                }

                // 傳原始資料給 TikTok.js，讓它自己跑 filter + 去重
                const payload = { type: 'StreamMessage', ...data };

                const hadProcess = Boolean(tiktokProcess && !tiktokProcess.killed);
                sendToTikTok(payload);

                if (!tiktokProcess) recordMessageStat(fr.modified ? fr.message : message, {
                    ...data, id: data.msgId || data.id, sentAt: data.sentAt || data.createTime, user
                });
                if (testId && !hadProcess) pushTestResult({ testId, status: 'offline', remainingMs: 0, notify: { status: 'skipped', channels: [] } });

                if (data.isTest !== true) {
                    pushLog('📩 發送訊息:', fr.modified ? fr.user : user, fr.modified ? fr.message : message);
                }

                res.writeHead(200);
                res.end("OK");

            } catch (err) {
                console.error("❌ 處理 /chat 訊息失敗:", err.message);
                res.writeHead(400);
                res.end("Invalid JSON");
            }

        });

    }
    // =======================
    // /close
    // =======================
    else if (req.url === '/close') {
        if (tiktokProcess) {
            pushLog(`[SYSTEM] 停止要求：PID=${runtimeState.data.pid ?? '?'}，逾時 ${runtimeState.stopTimeoutMs}ms 後強制終止`);
            runtimeState.stop(tiktokProcess);
        } else {
            pushLog('[SYSTEM] 停止要求：目前沒有執行中的程序');
        }
        sendRuntimePage(res);
    }

    // =======================
    // /status
    // =======================
    else if (req.url === '/status') {
        res.write(`Running: ${tiktokProcess ? 'YES' : 'NO'}\n`);
        res.write('-------------------------\n');
        res.write(logs.map(entry => entry.text).join('\n'));
        res.write('\n');
        res.end();
    }
    else if (req.url === '/status/stream') {
        res.writeHead(200, {
            'Content-Type': 'text/event-stream',
            'Cache-Control': 'no-cache',
            'Connection': 'keep-alive',
            'Access-Control-Allow-Origin': '*'
        });

        // 立刻送一次目前狀態
        res.write(`data: Running: ${tiktokProcess ? 'YES' : 'NO'}\n\n`);
        res.write(`data: -------------------------\n\n`);

        logs.forEach(entry => {
            res.write(`data: ${entry.text}\n\n`);
        });

        // 註冊純文字 client（沿用原格式）
        const client = res;
        client.structured = false;
        sseClients.add(client);

        // client 中斷時清理
        req.on('close', () => {
            sseClients.delete(client);
        });
    }
    // 結構化日誌串流：每筆為 { t, level, text } JSON，供系統日誌面板分類與顯示時間。
    else if (req.url === '/status/stream/logs') {
        res.writeHead(200, {
            'Content-Type': 'text/event-stream',
            'Cache-Control': 'no-cache',
            'Connection': 'keep-alive',
            'Access-Control-Allow-Origin': '*'
        });

        // 先補上目前歷史（結構化），再接續即時推送
        logs.forEach(entry => {
            res.write(`data: ${JSON.stringify(entry)}\n\n`);
        });

        const client = res;
        client.structured = true;
        sseClients.add(client);

        req.on('close', () => {
            sseClients.delete(client);
        });
    }

    // 直播訊息監控串流：先補歷史，再接續即時推送。
    else if (req.url === '/status/stream/messages') {
        res.writeHead(200, {
            'Content-Type': 'text/event-stream',
            'Cache-Control': 'no-cache',
            'Connection': 'keep-alive',
            'Access-Control-Allow-Origin': '*'
        });

        // 先告知目前場次狀態（進行中或已結束），再補目前場次訊息。
        if (monitorSessionInfo) {
            res.write(`data: ${JSON.stringify({ type: 'monitor-session', ...monitorSessionInfo })}\n\n`);
        }
        streamMessages.forEach(entry => res.write(`data: ${JSON.stringify(entry)}\n\n`));

        messageClients.add(res);
        req.on('close', () => messageClients.delete(res));
    }

    // 測試訊息的精確去重／處理結果；不寫入正式訊息歷史。
    else if (req.url === '/status/stream/test-results') {
        res.writeHead(200, {
            'Content-Type': 'text/event-stream',
            'Cache-Control': 'no-cache',
            'Connection': 'keep-alive',
            'Access-Control-Allow-Origin': '*'
        });
        testResults.slice(-20).forEach(entry => res.write(`data: ${JSON.stringify(entry)}\n\n`));
        testResultClients.add(res);
        req.on('close', () => testResultClients.delete(res));
    }

    // 供監控頁建立篩選按鈕的分類清單（單一來源：ScriptLib/messages/categories.cjs）。
    else if (req.url === '/api/message-categories') {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-cache' });
        res.end(JSON.stringify({ categories: MESSAGE_CATEGORIES }));
    }

    // 直播訊息監控面板頁面。
    else if (req.url === '/monitor' || req.url === '/messages') {
        const filePath = path.join(__dirname, 'monitor.html');
        fs.readFile(filePath, 'utf8', (err, html) => {
            if (err) { res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end('Error loading monitor.html'); return; }
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
            res.end(html);
        });
    }


    // 補丁前端頁面 status/keyword

    else if (req.url === '/status/keyword') {
        res.writeHead(200, {
            'Content-Type': 'text/event-stream',
            'Cache-Control': 'no-cache',
            'Connection': 'keep-alive',
            'Access-Control-Allow-Origin': '*'
        });


        // 透過 stdin 發送退出命令
        if (!tiktokProcess) {

            res.write(`data: ${JSON.stringify({
                type: 'error',
                message: 'TikTok.js 未啟動，沒有實時關鍵字資料'
            })}\n\n`);

        }

        function sendKeywordDataCacheTop() {

            if (!tiktokProcess) {

                cacheKeywordDataTop = getTopMessages(10);
                if (cacheKeywordDataTop.length > 0) {
                    res.write(`data: ${JSON.stringify({
                        type: 'top10',
                        data: cacheKeywordDataTop
                    })}\n\n`);
                }

            } else {
                tiktokProcess.stdin.write('GETTOP\n');

                if (cacheKeywordDataTop.length > 0) {
                    res.write(`data: ${JSON.stringify({
                        type: 'top10',
                        data: cacheKeywordDataTop
                    })}\n\n`);
                }

            }


        }


        function sendKeywordDataCacheAll() {
            if (!tiktokProcess) cacheKeywordDataAll = getAllMessageStatsSorted();
            else if (!tiktokProcess.killed && tiktokProcess.stdin.writable) tiktokProcess.stdin.write('GETALL\n');
            res.write('data: ' + JSON.stringify({ type: 'all', data: cacheKeywordDataAll }) + '\n\n');
        }

        function sendKeywordData() {
            try {
                const raw = fs.readFileSync('./message_stats.json', 'utf-8');
                const json = JSON.parse(raw);


                const stats = json || [];

                const top10 = stats
                    .slice(0, 10); // 你存檔時已排序就直接 slice


                res.write(`data: ${JSON.stringify({
                    type: 'top10',
                    data: top10
                })}\n\n`);

                res.write(`data: ${JSON.stringify({
                    type: 'all',
                    data: stats
                })}\n\n`);

            } catch {
                res.write(`data: ${JSON.stringify({
                    type: 'error',
                    message: '無法讀取關鍵字檔案'
                })}\n\n`);
            }
        }

        // 進來先送一次
        sendKeywordData();


        // 如果你未來會更新檔案，可以定時推
        const interval = setInterval(sendKeywordDataCacheTop, 1000);
        const intervalAll = setInterval(sendKeywordDataCacheAll, 5000);


        req.on('close', () => {
            clearInterval(interval);
            clearInterval(intervalAll);

            if (!tiktokProcess) {
                SaveCacheKeywordDataAll();
                pushLog('TikTok.js not running, saved cache keyword data to file on client disconnect');
                pushLog('Saved cache keyword data to file on client disconnect');
            }

        });


    }

    else if (req.url === '/keyword') {
        fs.readFile('./keyword.html', (err, data) => {
            if (err) {
                res.writeHead(500);
                res.end('Error loading keyword.html');
                return;
            }

            res.writeHead(200, { 'Content-Type': 'text/html' });
            res.end(data);
        });
    }

    // 清空關鍵字統計
    else if (req.url === '/keyword/clear' && req.method === 'POST') {
        try {
            if (messageFilter) messageFilter.clearStats();
            fs.writeFileSync('./message_stats.json', '[]');
            cacheKeywordDataTop = [];
            cacheKeywordDataAll = [];
            if (tiktokProcess && !tiktokProcess.killed) {
                tiktokProcess.stdin.write('CLEAR\n');
            }
            pushLog('🗑️ 已清空關鍵字統計 (記憶體 + message_stats.json' + (tiktokProcess ? ' + TikTok.js' : '') + ')');
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ success: true }));
        } catch (err) {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: err.message }));
        }
    }

    // 目前生效的過濾規則（只回可序列化的中繼資料，供 /keyword 顯示；test 是函式無法外送）
    else if (req.url === '/api/filter/rules') {
        try {
            const rules = messageFilter ? messageFilter.getFilterRules().map(rule => ({
                name: rule.name,
                field: rule.field,
                action: rule.action || 'block',
                detail: rule.action === 'throttle'
                    ? `${rule.scope === 'content' ? '同內容跨人' : '同一人'} · ${rule.windowMs / 1000} 秒內 ${rule.max} 則 · ${rule.similarity || 'normalized'} · ${rule.onExceed || 'drop'}`
                    : ''
            })) : [];
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ rules }));
        } catch (err) {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: err.message }));
        }
    }

    // 讀取自訂規則檔，讓 /keyword 能引導使用者「片段要貼在哪裡」
    else if (req.url === '/api/filter/custom' && req.method === 'GET') {
        const customFile = require('node:path').join(__dirname, 'FilterRules.custom.js');
        const exists = require('node:fs').existsSync(customFile);
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({
            path: customFile,
            exists,
            content: exists ? require('node:fs').readFileSync(customFile, 'utf8') : ''
        }));
    }

    // 用「目前生效的規則集」跑一串訊息（模擬時間），看頻率規則的實際行為
    else if (req.url === '/api/filter/sequence' && req.method === 'POST') {
        let body = '';
        req.on('data', chunk => body += chunk);
        req.on('end', () => {
            try {
                const { user, messages, stepMs, rule } = JSON.parse(body || '{}');
                const result = messageFilter
                    ? messageFilter.simulateSequence({ user, messages, stepMs, extraRules: rule ? [rule] : [] })
                    : { results: [], summaries: [] };
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify(result));
            } catch (err) {
                res.writeHead(400, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: err.message }));
            }
        });
    }

    // 用「目前生效的規則集」測一筆，回傳實際結果（阻擋原因，或改寫後的值）
    else if (req.url === '/api/filter/check' && req.method === 'POST') {
        let body = '';
        req.on('data', chunk => body += chunk);
        req.on('end', () => {
            try {
                const { user, message } = JSON.parse(body || '{}');
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify(processFilter({ user, message })));
            } catch (err) {
                res.writeHead(400, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: err.message }));
            }
        });
    }

    // ── 剪輯歷史頁面 ──
    else if (req.url === '/clips') {
        const filePath = path.join(__dirname, 'clips.html');
        fs.readFile(filePath, 'utf8', (err, data) => {
            if (err) {
                res.writeHead(500, { 'Content-Type': 'text/plain' });
                res.end('Error loading clips.html');
                return;
            }
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
            res.end(data);
        });
    }

    // 讀取剪輯歷史
    else if (req.url === '/clips/data') {
        const clipFile = path.join(__dirname, 'clip_history.json');
        try {
            let clips = [];
            if (fs.existsSync(clipFile)) {
                const raw = fs.readFileSync(clipFile, 'utf-8');
                const data = JSON.parse(raw);
                clips = Array.isArray(data) ? data : (data.clips || []);
            }
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ success: true, clips }));
        } catch (err) {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: err.message }));
        }
    }

    // 清空剪輯歷史
    else if (req.url === '/clips/clear' && req.method === 'POST') {
        try {
            fs.writeFileSync(path.join(__dirname, 'clip_history.json'), '[]', 'utf-8');
            pushLog('🗑️ 已清空剪輯歷史');
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ success: true }));
        } catch (err) {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: err.message }));
        }
    }

    // 刪除單筆剪輯歷史
    else if (req.url === '/clips/delete' && req.method === 'POST') {
        let body = '';
        req.on('data', chunk => { body += chunk.toString(); });
        req.on('end', () => {
            try {
                const { id } = JSON.parse(body || '{}');
                if (!id) {
                    res.writeHead(400, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ error: '缺少 clip id' }));
                    return;
                }
                const clipFile = path.join(__dirname, 'clip_history.json');
                let clips = [];
                if (fs.existsSync(clipFile)) {
                    const raw = fs.readFileSync(clipFile, 'utf-8');
                    const data = JSON.parse(raw);
                    clips = Array.isArray(data) ? data : (data.clips || []);
                }
                const before = clips.length;
                clips = clips.filter(c => c.id !== id);
                fs.writeFileSync(clipFile, JSON.stringify(clips, null, 2), 'utf-8');
                pushLog(`🗑️ 已刪除單筆剪輯歷史: ${id} (剩 ${clips.length}/${before} 筆)`);
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ success: true, removed: before - clips.length, clips }));
            } catch (err) {
                res.writeHead(500, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: err.message }));
            }
        });
    }

    // ── 自動剪輯分析頁面 ──
    else if (req.url === '/autoclip') {
        const filePath = path.join(__dirname, 'autoclip.html');
        fs.readFile(filePath, 'utf8', (err, data) => {
            if (err) {
                res.writeHead(500, { 'Content-Type': 'text/plain' });
                res.end('Error loading autoclip.html');
                return;
            }
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
            res.end(data);
        });
    }

    // ── SRS 推流診斷頁面 ──
    else if (req.url === '/pushdiag') {
        const filePath = path.join(__dirname, 'pushdiag.html');
        fs.readFile(filePath, 'utf8', (err, data) => {
            if (err) {
                res.writeHead(500, { 'Content-Type': 'text/plain' });
                res.end('Error loading pushdiag.html');
                return;
            }
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
            res.end(data);
        });
    }

    // 讀取自動剪輯評估歷史（執行時取自記憶體，避免每次讀磁碟）
    else if (req.url === '/autoclip/data') {
        // 若記憶體還是空的（Server 剛啟動 / TikTok.js 未執行），從磁碟載入最後一次離線快照
        if (cacheAutoClipStats.stats.length === 0) {
            try {
                const statsFile = path.join(__dirname, 'autoclip_stats.json');
                if (fs.existsSync(statsFile)) {
                    const data = JSON.parse(fs.readFileSync(statsFile, 'utf-8'));
                    if (Array.isArray(data)) {
                        cacheAutoClipStats = { config: {}, stats: data };
                    } else {
                        cacheAutoClipStats = { config: data.config || {}, stats: data.stats || [] };
                    }
                }
            } catch (err) {
                // 檔案不存在或損壞就維持空
                console.warn('讀取 AutoClip 統計失敗，維持空:', err?.message || err);
            }
        }
        const lastStats = cacheAutoClipStats.stats.at(-1);
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({
            success: true, stats: cacheAutoClipStats.stats, config: cacheAutoClipStats.config,
            session: cacheAutoClipStats.session ?? null,
            configured: {
                mode: process.env.AUTO_CLIP_MODE === 'live' ? 'live' : 'shadow',
                enabled: process.env.AUTO_CLIP_ENABLED === '1'
            },
            runtime: {
                running: Boolean(tiktokProcess),
                source: tiktokProcess ? 'live' : 'snapshot',
                lastStatsAt: lastStats?.t ?? null
            }
        }));
    }

    // 自動剪輯歷史場次清單
    else if (req.url.split('?')[0] === '/autoclip/sessions') {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ success: true, sessions: autoClipHistory.listSessions() }));
    }

    // 自動剪輯歷史：session／from／to／maxPoints
    else if (req.url.split('?')[0] === '/autoclip/history') {
        try {
            const url = new URL(req.url, 'http://localhost');
            const session = url.searchParams.get('session') || null;
            const intParam = name => {
                const value = url.searchParams.get(name);
                if (value === null || value === '') return null;
                const parsed = Number(value);
                return Number.isSafeInteger(parsed) ? parsed : null;
            };
            const result = autoClipHistory.query({
                session,
                from: intParam('from'),
                to: intParam('to'),
                maxPoints: intParam('maxPoints') ?? 4000
            });
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ success: true, ...result }));
        } catch (error) {
            res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ success: false, error: error.message }));
        }
    }

    // 清空自動剪輯分析歷史
    else if (req.url === '/autoclip/clear' && req.method === 'POST') {
        try {
            cacheAutoClipStats = { config: {}, stats: [] };
            autoClipHistory.clear();
            fs.writeFileSync(path.join(__dirname, 'autoclip_stats.json'), JSON.stringify(cacheAutoClipStats), 'utf-8');
            if (tiktokProcess && !tiktokProcess.killed) {
                tiktokProcess.stdin.write('AUTOCLIP_CLEAR\n');
            }
            pushLog('🗑️ 已清空自動剪輯分析歷史 (記憶體 + autoclip_stats.json' + (tiktokProcess ? ' + TikTok.js' : '') + ')');
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ success: true }));
        } catch (err) {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: err.message }));
        }
    }

    // 登入 API
    else if (req.url === '/login' && req.method === 'POST') {
        let body = '';
        req.on('data', chunk => body += chunk);
        req.on('end', () => {
            const { password } = JSON.parse(body);

            if (password === process.env.CONFIG_KEY) {
            const token = createToken(); // 你自己的 token 生成邏輯
            res.writeHead(200, {
                'Content-Type': 'application/json',
                'Set-Cookie': `authToken=${token}; HttpOnly; Path=/; SameSite=Strict; Max-Age=${CONTROL_TOKEN_TTL_SECONDS}`
            });
            res.end(JSON.stringify({ success: true }));
            } else {
            res.writeHead(401, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'Invalid password' }));
            }
        });
        }

    // GET /login → 顯示登入頁；可帶 redirect 回到原始頁面。
    else if (req.method === 'GET' && (req.url === '/login' || req.url.startsWith('/login?'))) {
        const loginUrl = new URL(req.url, 'http://localhost');
        const requested = String(loginUrl.searchParams.get('redirect') || '');
        const redirect = requested.startsWith('/')
            && !requested.startsWith('//')
            && !requested.includes('\\')
            && !/[\r\n]/.test(requested)
            ? requested
            : '';
        const loginPath = path.join(__dirname, 'login.html');
        fs.readFile(loginPath, 'utf8', (err, html) => {
            if (err) {
                res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
                res.end('Error loading login.html');
                return;
            }
            // 沒有明確目標時不預設 /config；登入頁會用 referrer 或顯示返回按鈕。
            const withRedirect = redirect
                ? html.replace(
                    '</head>',
                    `<script>const REDIRECT_AFTER_LOGIN = ${JSON.stringify(redirect)};</script>\n</head>`
                )
                : html;
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
            res.end(withRedirect);
        });
    }


    // 保護的 config API
    
    // GET /config → 顯示表單
    else if (req.url.startsWith('/config') && req.method === 'GET') {

        const cookies = req.headers.cookie || '';
        const token = cookies.split(';')
            .map(c => c.trim())
            .find(c => c.startsWith('authToken='))
            ?.split('=')[1];

        if (!isValidToken(token)) {
            // 直接回傳 login.html，而不是 302
            const loginPath = path.join(__dirname, 'login.html');
            fs.readFile(loginPath, 'utf8', (err, html) => {
            if (err) {
                res.writeHead(500, { 'Content-Type': 'text/plain' });
                res.end('Server Error');
                return;
            }
            const withRedirect = html.replace(
                '</head>',
                '<script>const REDIRECT_AFTER_LOGIN = "/config";</script>\n</head>'
            );
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
            res.end(withRedirect);
            });
            return;
        }

        // 讀取分離好的 config.html
        const filePath = path.join(__dirname, 'config.html');
        fs.readFile(filePath, 'utf8', (err, html) => {
            if (err) {
            res.writeHead(500, { 'Content-Type': 'text/plain' });
            res.end('Server Error');
            return;
            }

            // 在 HTML 裡替換佔位符
            let filledHtml = html
            .replace('${BARK_API}', process.env.BARK_API || '')
            .replace('${NTFY_API}', process.env.NTFY_API || '')
            .replace('${SOCKET_API}', process.env.SOCKET_API || '')
            .replace('${SOCKET_APIS}', (process.env.SOCKET_APIS || '').split(';').join('\n'))
            .replace('${BING_TRANSLATE_API_KEY}', process.env.BING_TRANSLATE_API_KEY || '')
            .replace('${KICK_CLIENT_ID}', process.env.KICK_CLIENT_ID || '')
            .replace('${KICK_CLIENT_SECRET}', process.env.KICK_CLIENT_SECRET || '')
            .replace('${KICK_USER_NAME}', process.env.KICK_USER_NAME || '')
            .replace('${TIKTOK_CHAT_SOURCE}', ['auto', 'native', 'browser', 'manual'].includes(process.env.TIKTOK_CHAT_SOURCE) ? process.env.TIKTOK_CHAT_SOURCE : 'auto')
            .replace('${YOUTUBE_CHAT_SOURCE}', ['auto', 'native', 'browser', 'manual'].includes(process.env.YOUTUBE_CHAT_SOURCE) ? process.env.YOUTUBE_CHAT_SOURCE : 'auto')
            .replace('${AUTO_CLIP_MODE}', process.env.AUTO_CLIP_MODE === 'live' ? 'live' : 'shadow')
            .replace('${AUTO_CLIP_ENABLED}', process.env.AUTO_CLIP_ENABLED || '0')
            .replace('${AUTO_CLIP_W_VIEWERS}', process.env.AUTO_CLIP_W_VIEWERS || '0.2')
            .replace('${AUTO_CLIP_W_MSG}', process.env.AUTO_CLIP_W_MSG || '0.8')
            .replace('${AUTO_CLIP_SCORE_THRESHOLD}', process.env.AUTO_CLIP_SCORE_THRESHOLD || '1.8')
            .replace('${AUTO_CLIP_BASELINE_WINDOW_MIN}', process.env.AUTO_CLIP_BASELINE_WINDOW_MIN || '30')
            .replace('${AUTO_CLIP_RATE_WINDOW_MIN}', process.env.AUTO_CLIP_RATE_WINDOW_MIN || '0.5')
            .replace('${AUTO_CLIP_FLOOR_VIEWERS}', process.env.AUTO_CLIP_FLOOR_VIEWERS || '2')
            .replace('${AUTO_CLIP_FLOOR_MSG_PER_MIN}', process.env.AUTO_CLIP_FLOOR_MSG_PER_MIN || '2')
            .replace('${AUTO_CLIP_COOLDOWN_MIN}', process.env.AUTO_CLIP_COOLDOWN_MIN || '15')
            .replace('${AUTO_CLIP_SUSTAIN_MIN}', process.env.AUTO_CLIP_SUSTAIN_MIN || '0.167')
            .replace('${AUTO_CLIP_INSTANT_MULTIPLIER}', process.env.AUTO_CLIP_INSTANT_MULTIPLIER || '2')
            .replace('${AUTO_CLIP_DEDUP_SEC}', process.env.AUTO_CLIP_DEDUP_SEC || '10')
            .replace('${AUTO_CLIP_TITLE_PREFIX}', process.env.AUTO_CLIP_TITLE_PREFIX || '')
            .replace('${AUTO_STOP_ENABLED}', process.env.AUTO_STOP_ENABLED || '0')
            .replace('${AUTO_STOP_GRACE_SEC}', process.env.AUTO_STOP_GRACE_SEC || '60');

            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
            res.end(filledHtml);
        });

        
    }

    // POST /config → 接收表單
    else if (req.url === '/config' && req.method === 'POST') {
        let body = '';
        req.on('data', chunk => { body += chunk.toString(); });
        req.on('end', async () => {
            const params = new URLSearchParams(body);
            const newBark = params.get('BARK_API') || '';
            const newNtfy = params.get('NTFY_API') || '';
            const newSocket = params.get('SOCKET_API') || '';
            // 多端點以換行輸入；寫入 .env 時轉成分號（單行），子程序兩種都支援。
            const newSocketApis = (params.get('SOCKET_APIS') || '').replace(/\r?\n+/g, ';').trim();
            const newBingKey = params.get('BING_TRANSLATE_API_KEY') || '';
            const newKickClientId = params.get('KICK_CLIENT_ID') || '';
            const newKickClientSecret = params.get('KICK_CLIENT_SECRET') || '';
            const newKickUserName = params.get('KICK_USER_NAME') || '';
            const requestedTiktokSource = params.get('TIKTOK_CHAT_SOURCE');
            const newTiktokChatSource = ['auto', 'native', 'browser', 'manual'].includes(requestedTiktokSource) ? requestedTiktokSource : 'auto';
            const requestedYoutubeSource = params.get('YOUTUBE_CHAT_SOURCE');
            const newYoutubeChatSource = ['auto', 'native', 'browser', 'manual'].includes(requestedYoutubeSource) ? requestedYoutubeSource : 'auto';
            const newAutoClipMode = params.get('AUTO_CLIP_MODE') === 'live' ? 'live' : 'shadow';
            const newAutoClipEnabled = params.get('AUTO_CLIP_ENABLED') || '0';
            const newAutoClipWViewers = params.get('AUTO_CLIP_W_VIEWERS') || '0.2';
            const newAutoClipWMsg = params.get('AUTO_CLIP_W_MSG') || '0.8';
            const newAutoClipScoreThreshold = params.get('AUTO_CLIP_SCORE_THRESHOLD') || '1.8';
            const newAutoClipBaselineWindowMin = params.get('AUTO_CLIP_BASELINE_WINDOW_MIN') || '30';
            const newAutoClipRateWindowMin = params.get('AUTO_CLIP_RATE_WINDOW_MIN') || '0.5';
            const newAutoClipFloorViewers = params.get('AUTO_CLIP_FLOOR_VIEWERS') || '2';
            const newAutoClipFloorMsgPerMin = params.get('AUTO_CLIP_FLOOR_MSG_PER_MIN') || '2';
            const newAutoClipCooldownMin = params.get('AUTO_CLIP_COOLDOWN_MIN') || '15';
            const newAutoClipSustainMin = params.get('AUTO_CLIP_SUSTAIN_MIN') || '0.167';
            const newAutoClipInstantMultiplier = params.get('AUTO_CLIP_INSTANT_MULTIPLIER') || '2';
            const newAutoClipDedupSec = params.get('AUTO_CLIP_DEDUP_SEC') || '10';
            const newAutoClipTitlePrefix = params.get('AUTO_CLIP_TITLE_PREFIX') || '';
            const newAutoStopEnabled = params.get('AUTO_STOP_ENABLED') === '1' ? '1' : '0';
            const rawAutoStopGrace = params.get('AUTO_STOP_GRACE_SEC');
            const parsedAutoStopGrace = Number(rawAutoStopGrace);
            const newAutoStopGraceSec = String(rawAutoStopGrace !== '' && Number.isFinite(parsedAutoStopGrace)
                ? Math.min(Math.max(Math.round(parsedAutoStopGrace), 10), 600) : 60);

            // 更新 process.env
            process.env.BARK_API = newBark;
            process.env.NTFY_API = newNtfy;
            process.env.SOCKET_API = newSocket;
            process.env.SOCKET_APIS = newSocketApis;
            process.env.BING_TRANSLATE_API_KEY = newBingKey;
            process.env.KICK_CLIENT_ID = newKickClientId;
            process.env.KICK_CLIENT_SECRET = newKickClientSecret;
            process.env.KICK_USER_NAME = newKickUserName;
            process.env.TIKTOK_CHAT_SOURCE = newTiktokChatSource;
            process.env.YOUTUBE_CHAT_SOURCE = newYoutubeChatSource;
            process.env.AUTO_CLIP_MODE = newAutoClipMode;
            process.env.AUTO_CLIP_ENABLED = newAutoClipEnabled;
            process.env.AUTO_CLIP_W_VIEWERS = newAutoClipWViewers;
            process.env.AUTO_CLIP_W_MSG = newAutoClipWMsg;
            process.env.AUTO_CLIP_SCORE_THRESHOLD = newAutoClipScoreThreshold;
            process.env.AUTO_CLIP_BASELINE_WINDOW_MIN = newAutoClipBaselineWindowMin;
            process.env.AUTO_CLIP_RATE_WINDOW_MIN = newAutoClipRateWindowMin;
            process.env.AUTO_CLIP_FLOOR_VIEWERS = newAutoClipFloorViewers;
            process.env.AUTO_CLIP_FLOOR_MSG_PER_MIN = newAutoClipFloorMsgPerMin;
            process.env.AUTO_CLIP_COOLDOWN_MIN = newAutoClipCooldownMin;
            process.env.AUTO_CLIP_SUSTAIN_MIN = newAutoClipSustainMin;
            process.env.AUTO_CLIP_INSTANT_MULTIPLIER = newAutoClipInstantMultiplier;
            process.env.AUTO_CLIP_DEDUP_SEC = newAutoClipDedupSec;
            process.env.AUTO_CLIP_TITLE_PREFIX = newAutoClipTitlePrefix;
            process.env.AUTO_STOP_ENABLED = newAutoStopEnabled;
            process.env.AUTO_STOP_GRACE_SEC = newAutoStopGraceSec;

            // 更新 .env 檔案
            const envPath = path.resolve('.env');
            let envContent = '';
            try {
                if (fs.existsSync(envPath)) {
                    envContent = fs.readFileSync(envPath, 'utf-8');
                }
            } catch (err) { console.error(err); }

            const updateEnv = (key, value) => {
                const regex = new RegExp(`^${key}=.*$`, 'm');
                if (regex.test(envContent)) {
                    envContent = envContent.replace(regex, `${key}=${value}`);
                } else {
                    envContent += `\n${key}=${value}`;
                }
            }

            updateEnv('BARK_API', newBark);
            updateEnv('NTFY_API', newNtfy);
            updateEnv('SOCKET_API', newSocket);
            updateEnv('SOCKET_APIS', newSocketApis);
            updateEnv('BING_TRANSLATE_API_KEY', newBingKey);
            updateEnv('KICK_CLIENT_ID', newKickClientId);
            updateEnv('KICK_CLIENT_SECRET', newKickClientSecret);
            updateEnv('KICK_USER_NAME', newKickUserName);
            updateEnv('TIKTOK_CHAT_SOURCE', newTiktokChatSource);
            updateEnv('YOUTUBE_CHAT_SOURCE', newYoutubeChatSource);
            updateEnv('AUTO_CLIP_MODE', newAutoClipMode);
            updateEnv('AUTO_CLIP_ENABLED', newAutoClipEnabled);
            updateEnv('AUTO_CLIP_W_VIEWERS', newAutoClipWViewers);
            updateEnv('AUTO_CLIP_W_MSG', newAutoClipWMsg);
            updateEnv('AUTO_CLIP_SCORE_THRESHOLD', newAutoClipScoreThreshold);
            updateEnv('AUTO_CLIP_BASELINE_WINDOW_MIN', newAutoClipBaselineWindowMin);
            updateEnv('AUTO_CLIP_RATE_WINDOW_MIN', newAutoClipRateWindowMin);
            updateEnv('AUTO_CLIP_FLOOR_VIEWERS', newAutoClipFloorViewers);
            updateEnv('AUTO_CLIP_FLOOR_MSG_PER_MIN', newAutoClipFloorMsgPerMin);
            updateEnv('AUTO_CLIP_COOLDOWN_MIN', newAutoClipCooldownMin);
            updateEnv('AUTO_CLIP_SUSTAIN_MIN', newAutoClipSustainMin);
            updateEnv('AUTO_CLIP_INSTANT_MULTIPLIER', newAutoClipInstantMultiplier);
            updateEnv('AUTO_CLIP_DEDUP_SEC', newAutoClipDedupSec);
            updateEnv('AUTO_STOP_ENABLED', newAutoStopEnabled);
            updateEnv('AUTO_STOP_GRACE_SEC', newAutoStopGraceSec);
            updateEnv('AUTO_CLIP_TITLE_PREFIX', newAutoClipTitlePrefix);

            fs.writeFileSync(envPath, envContent, 'utf-8');

            
            pushLog(`[SYSTEM] Updated .env: SOCKET_API=${newSocket} , SOCKET_APIS=${newSocketApis} , BARK_API=${maskKey(newBark)} , NTFY_API=${maskKey(newNtfy)} , BING_TRANSLATE_API_KEY=${maskKey(newBingKey)}`);



            // 直接回傳 login.html，而不是 302
            const UpdatePath = path.join(__dirname, 'Update.html');
            fs.readFile(UpdatePath, 'utf8', (err, html) => {
            if (err) {
                res.writeHead(500, { 'Content-Type': 'text/plain' });
                res.end('Server Error');
                return;
            }
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
            res.end(html);
            });


        });
    }

    // =======================
    // Kick OAuth login
    // =======================
    else if (req.url === '/kick-login') {
        pkceVerifier = base64URLEncode(crypto.randomBytes(32));
        pkceChallenge = base64URLEncode(crypto.createHash('sha256').update(pkceVerifier).digest());
        const state = base64URLEncode(crypto.randomBytes(16));

        const params = new URLSearchParams({
            response_type: 'code',
            client_id: process.env.KICK_CLIENT_ID || '',
            redirect_uri: 'http://localhost:3332/get-kick-token',
            scope: 'user:read channel:read',
            state,
            code_challenge: pkceChallenge,
            code_challenge_method: 'S256',
        });

        res.writeHead(302, { 'Location': `https://id.kick.com/oauth/authorize?${params}` });
        res.end();
    }

    // =======================
    // Kick OAuth callback
    // =======================
    else if (req.url.startsWith('/get-kick-token')) {
        const url = new URL(req.url, `http://${req.headers.host}`);
        const code = url.searchParams.get('code');

        if (!code) {
            res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
            res.end('<h2>缺少授權碼 (code)</h2>');
            return;
        }

        (async () => {
            try {
                const tokens = await kickTokens.exchangeKickCode(code, pkceVerifier);
                tokens.obtainmentTimestamp = Date.now();
                kickTokens.saveKickTokens(tokens);
                pushLog('✅ Kick OAuth 成功，已儲存 token');

                res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
                res.end(`<h2>✅ Kick 授權成功！</h2><p>Token 已儲存。</p><a href="/config">回到設定頁</a>`);
            } catch (err) {
                console.error('❌ Kick token exchange 失敗:', err);
                pushLog('❌ Kick token exchange 失敗:', err.message);
                res.writeHead(500, { 'Content-Type': 'text/html; charset=utf-8' });
                res.end(`<h2>❌ 授權失敗</h2><p>${err.message}</p>`);
            }
        })();
    }

    // =======================
    // Youtube OAuth
    // =======================
    else if (req.url === '/youtube-auth') {
        const params = new URLSearchParams({
            client_id: process.env.YOUTUBE_CLIENT_ID || '',
            redirect_uri: 'http://localhost:3332/get-youtube-token',
            response_type: 'code',
            scope: 'https://www.googleapis.com/auth/youtube.force-ssl',
            access_type: 'offline',
            prompt: 'consent',
        });
        res.writeHead(302, { 'Location': `https://accounts.google.com/o/oauth2/v2/auth?${params}` });
        res.end();
    }

    // =======================
    // Youtube OAuth callback
    // =======================
    else if (req.url.startsWith('/get-youtube-token')) {
        const url = new URL(req.url, `http://${req.headers.host}`);
        const code = url.searchParams.get('code');
        const error = url.searchParams.get('error');

        if (error) {
            res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
            res.end(`<h2>❌ 授權失敗</h2><p>${error}</p>`);
            return;
        }

        if (!code) {
            res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
            res.end('<h2>缺少授權碼 (code)</h2>');
            return;
        }

        (async () => {
            try {
                const tokens = await youtubeTokens.exchangeYoutubeCode(code);
                youtubeTokens.saveYoutubeTokens(tokens);
                pushLog('✅ Youtube OAuth 成功，已儲存 token');

                res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
                res.end(`<h2>✅ Youtube 授權成功！</h2><p>Token 已儲存，可關閉此頁面。</p><a href="/config">回到設定頁</a>`);
            } catch (err) {
                console.error('❌ Youtube token exchange 失敗:', err);
                pushLog('❌ Youtube token exchange 失敗:', err.message);
                res.writeHead(500, { 'Content-Type': 'text/html; charset=utf-8' });
                res.end(`<h2>❌ 授權失敗</h2><p>${err.message}</p>`);
            }
        })();
    }

    else if (req.url === '/logout') {
    res.writeHead(200, {
        'Set-Cookie': 'authToken=; HttpOnly; Path=/; SameSite=Strict; Max-Age=0'
        // 本地測試時不要加 Secure，正式環境再加
    });
    res.end(JSON.stringify({ success: true }));
    }

    // =======================
    // 贊助廣告管理頁面
    // =======================
    else if (req.url === '/sponsor') {
        const cookies = parseCookies(req);
        if (!isValidToken(cookies.authToken)) {
            const loginPath = path.join(__dirname, 'login.html');
            fs.readFile(loginPath, 'utf8', (err, html) => {
                if (err) {
                    res.writeHead(500);
                    res.end('Error loading login');
                    return;
                }
                const redirectUrl = '/sponsor';
                html = html.replace('</head>', `<script>const REDIRECT_AFTER_LOGIN='${redirectUrl}';</script></head>`);
                res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
                res.end(html);
            });
            return;
        }
        fs.readFile('./sponsor.html', (err, data) => {
            if (err) {
                res.writeHead(500);
                res.end('Error loading sponsor.html');
                return;
            }
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
            res.end(data);
        });
        return;
    }

    // =======================
    // 贊助廣告 API
    // =======================
    else if (req.url === '/api/sponsor-ads' && req.method === 'GET') {
        const SPONSOR_FILE = path.join(__dirname, 'sponsor_ads.json');
        try {
            const data = fs.existsSync(SPONSOR_FILE)
                ? JSON.parse(fs.readFileSync(SPONSOR_FILE, 'utf-8'))
                : { settings: { reviewMode: 'none' }, users: {} };
            res.writeHead(200, {
                'Content-Type': 'application/json; charset=utf-8',
                'Cache-Control': 'no-cache, no-store, must-revalidate',
                'Pragma': 'no-cache',
                'Expires': '0'
            });
            res.end(JSON.stringify(data));
        } catch (err) {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: err.message }));
        }
        return;
    }

    else if (req.url === '/api/sponsor-ads/settings' && req.method === 'POST') {
        let body = '';
        req.on('data', chunk => body += chunk);
        req.on('end', () => {
            try {
                const { settings } = JSON.parse(body);
                const SPONSOR_FILE = path.join(__dirname, 'sponsor_ads.json');
                let data = fs.existsSync(SPONSOR_FILE)
                    ? JSON.parse(fs.readFileSync(SPONSOR_FILE, 'utf-8'))
                    : { settings: { reviewMode: 'none' }, users: {} };
                data.settings = { ...data.settings, ...settings };
                fs.writeFileSync(SPONSOR_FILE, JSON.stringify(data, null, 2));
                sendToTikTok({ type: 'SPONSOR_SETTINGS', settings: data.settings });
                pushLog('⚙️ 贊助廣告設定已更新:', data.settings);
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ success: true }));
            } catch (err) {
                res.writeHead(400, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: err.message }));
            }
        });
        return;
    }

    else if (req.url === '/api/sponsor-ads/approve' && req.method === 'POST') {
        let body = '';
        req.on('data', chunk => body += chunk);
        req.on('end', () => {
            try {
                const { adId, approved } = JSON.parse(body);
                const SPONSOR_FILE = path.join(__dirname, 'sponsor_ads.json');
                let data = fs.existsSync(SPONSOR_FILE)
                    ? JSON.parse(fs.readFileSync(SPONSOR_FILE, 'utf-8'))
                    : { settings: { reviewMode: 'none' }, users: {} };
                for (const uid of Object.keys(data.users)) {
                    const ad = data.users[uid].ads.find(a => a.id === adId);
                    if (ad) {
                        ad.approved = approved;
                        ad.updatedAt = new Date().toISOString();
                        if (approved) ad.enabled = ad.intervalMinutes >= 15;
                        else ad.enabled = false;
                        break;
                    }
                }
                fs.writeFileSync(SPONSOR_FILE, JSON.stringify(data, null, 2));
                sendToTikTok({ type: 'SPONSOR_APPROVE', adId, approved });
                pushLog(`✅ 贊助廣告審核: ${adId} -> ${approved ? '通過' : '拒絕'}`);
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ success: true }));
            } catch (err) {
                res.writeHead(400, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: err.message }));
            }
        });
        return;
    }

    else if (req.url === '/api/sponsor-ads/toggle' && req.method === 'POST') {
        let body = '';
        req.on('data', chunk => body += chunk);
        req.on('end', () => {
            try {
                const { adId, enabled } = JSON.parse(body);
                const SPONSOR_FILE = path.join(__dirname, 'sponsor_ads.json');
                let data = fs.existsSync(SPONSOR_FILE)
                    ? JSON.parse(fs.readFileSync(SPONSOR_FILE, 'utf-8'))
                    : { settings: { reviewMode: 'none' }, users: {} };
                for (const uid of Object.keys(data.users)) {
                    const ad = data.users[uid].ads.find(a => a.id === adId);
                    if (ad) {
                        ad.enabled = enabled;
                        ad.updatedAt = new Date().toISOString();
                        break;
                    }
                }
                fs.writeFileSync(SPONSOR_FILE, JSON.stringify(data, null, 2));
                sendToTikTok({ type: 'SPONSOR_TOGGLE', adId, enabled });
                pushLog(`🔁 贊助廣告 ${adId} -> ${enabled ? '啟用' : '停用'}`);
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ success: true }));
            } catch (err) {
                res.writeHead(400, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: err.message }));
            }
        });
        return;
    }

    else if (req.url === '/api/sponsor-ads/delete' && req.method === 'POST') {
        let body = '';
        req.on('data', chunk => body += chunk);
        req.on('end', () => {
            try {
                const { adId } = JSON.parse(body);
                const SPONSOR_FILE = path.join(__dirname, 'sponsor_ads.json');
                let data = fs.existsSync(SPONSOR_FILE)
                    ? JSON.parse(fs.readFileSync(SPONSOR_FILE, 'utf-8'))
                    : { settings: { reviewMode: 'none' }, users: {} };
                for (const uid of Object.keys(data.users)) {
                    const idx = data.users[uid].ads.findIndex(a => a.id === adId);
                    if (idx !== -1) {
                        data.users[uid].ads.splice(idx, 1);
                        if (data.users[uid].ads.length === 0) {
                            delete data.users[uid];
                        }
                        break;
                    }
                }
                fs.writeFileSync(SPONSOR_FILE, JSON.stringify(data, null, 2));
                sendToTikTok({ type: 'SPONSOR_DELETE', adId });
                pushLog(`🗑️ 贊助廣告已刪除: ${adId}`);
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ success: true }));
            } catch (err) {
                res.writeHead(400, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: err.message }));
            }
        });
        return;
    }

    else if (req.url === '/api/sponsor-ads/trigger' && req.method === 'POST') {
        let body = '';
        req.on('data', chunk => body += chunk);
        req.on('end', () => {
            try {
                const { adId } = JSON.parse(body);
                if (!adId) {
                    res.writeHead(400, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ error: '缺少必要欄位 adId' }));
                    return;
                }
                const SPONSOR_FILE = path.join(__dirname, 'sponsor_ads.json');
                let data = fs.existsSync(SPONSOR_FILE)
                    ? JSON.parse(fs.readFileSync(SPONSOR_FILE, 'utf-8'))
                    : { settings: { reviewMode: 'none' }, users: {} };
                let foundAd = null;
                let foundUserId = null;
                for (const uid of Object.keys(data.users || {})) {
                    const ad = (data.users[uid].ads || []).find(a => a.id === adId);
                    if (ad) {
                        foundAd = ad;
                        foundUserId = uid;
                        break;
                    }
                }
                if (!foundAd) {
                    res.writeHead(404, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ error: '找不到該贊助廣告' }));
                    return;
                }
                if (foundAd.approved === false) {
                    res.writeHead(400, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ error: '此廣告已被拒絕，請先編輯或審核通過後再發送' }));
                    return;
                }
                const now = new Date().toISOString();
                foundAd.lastSentAt = now;
                foundAd.updatedAt = now;
                fs.writeFileSync(SPONSOR_FILE, JSON.stringify(data, null, 2));
                sendToTikTok({ type: 'SPONSOR_TRIGGER', adId, userId: foundUserId, sentAt: now });
                pushLog(`📢 手動觸發贊助廣告: ${foundAd.overlayUser || foundUserId} - ${foundAd.message}`);
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ success: true, adId, sentAt: now }));
            } catch (err) {
                res.writeHead(400, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: err.message }));
            }
        });
        return;
    }

    else if (req.url === '/api/sponsor-ads/create' && req.method === 'POST') {
        let body = '';
        req.on('data', chunk => body += chunk);
        req.on('end', () => {
            try {
                const data = JSON.parse(body);
                if (!data.userId || !data.message) {
                    res.writeHead(400, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ error: '缺少必要欄位 userId 或 message' }));
                    return;
                }
                // 直接在 Server 端寫入 JSON（與 settings/approve/toggle/delete 一致），
                // 讓新增/編輯即使 TikTok.js 未運行也能持久化
                const SPONSOR_FILE = path.join(__dirname, 'sponsor_ads.json');
                let db = fs.existsSync(SPONSOR_FILE)
                    ? JSON.parse(fs.readFileSync(SPONSOR_FILE, 'utf-8'))
                    : { settings: { reviewMode: 'none' }, users: {} };
                if (!db.settings) db.settings = { reviewMode: 'none' };
                if (!db.users) db.users = {};
                const userId = data.userId;
                if (!db.users[userId]) {
                    db.users[userId] = { userId, displayName: data.displayName || userId, ads: [] };
                } else if (data.displayName) {
                    db.users[userId].displayName = data.displayName;
                }
                const user = db.users[userId];
                const now = new Date().toISOString();
                let adId;
                // 指定 targetId 且存在 → 原地更新（web 編輯）；否則新增（上限 5）
                if (typeof data.targetId === 'number' && data.targetId >= 0 && data.targetId < user.ads.length) {
                    const ad = user.ads[data.targetId];
                    ad.message = data.message;
                    ad.iconURL = data.iconURL || null;
                    ad.useTTS = !!data.useTTS;
                    ad.overlayUser = data.overlayUser || data.displayName || userId;
                    ad.intervalMinutes = data.intervalMinutes || 0;
                    ad.enabled = true;
                    ad.updatedAt = now;
                    ad.lastSentAt = now;
                    adId = ad.id;
                } else {
                    if (user.ads.length >= 5) {
                        res.writeHead(400, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ error: '該使用者已達 5 則廣告上限' }));
                        return;
                    }
                    adId = `ad_${userId}_${Date.now()}`;
                    user.ads.push({
                        id: adId, message: data.message, iconURL: data.iconURL || null, useTTS: !!data.useTTS,
                        overlayUser: data.overlayUser || data.displayName || userId,
                        intervalMinutes: data.intervalMinutes || 0,
                        approved: true, enabled: true,
                        createdAt: now, updatedAt: now, lastSentAt: now
                    });
                }
                fs.writeFileSync(SPONSOR_FILE, JSON.stringify(db, null, 2));
                sendToTikTok({ type: 'SPONSOR_CREATE', alreadyPersisted: true, adId, ...data });
                pushLog(`📢 手動建立/更新贊助廣告: ${data.overlayUser || data.userId} - ${data.message}`);
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ success: true, adId }));
            } catch (err) {
                res.writeHead(400, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: err.message }));
            }
        });
        return;
    }

    else if (req.url === '/help') {
        res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end(`Available endpoints:
/open?user=xxx&twitchUser=yyy&kickUser=zzz&platforms=tiktok,twitch,kick&isBark=1&isSocket=1
...
/relay   POST  relaying WS protobuf messages from WS-Relay userscript to TikTok.js
/help
/
`);

    }

    else if (req.method === 'POST' && req.url === '/relay') {
        let body = '';
        req.on('data', chunk => body += chunk);
        req.on('end', () => {
            try {
                const data = JSON.parse(body);
                pushLog('[Relay] WS msg:', data.type, data.byteLength + 'B');
                if (tiktokProcess && !tiktokProcess.killed) {
                    tiktokProcess.stdin.write(JSON.stringify({ type: 'RelayMessage', ...data }) + '\n');
                }
                res.writeHead(200);
                res.end('OK');
            } catch (err) {
                pushLog('[Relay] error:', err.message);
                res.writeHead(400);
                res.end('Invalid');
            }
        });
    }


    else if (req.url === '/') {
        const filePath = path.join(__dirname, 'log.html');

        fs.readFile(filePath, 'utf8', (err, html) => {
            if (err) {
                res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
                res.end('Failed to load log.html');
                return;
            }

            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
            res.end(html);
        });
    }
    else if (req.url === '/logs') {
        const cookies = parseCookies(req);
        if (!isValidToken(cookies.authToken)) {
            const loginPath = path.join(__dirname, 'login.html');
            fs.readFile(loginPath, 'utf8', (err, html) => {
                if (err) { res.writeHead(500, { 'Content-Type': 'text/plain' }); res.end('Server Error'); return; }
                res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
                res.end(html.replace('</head>', '<script>const REDIRECT_AFTER_LOGIN = "/logs";</script>\n</head>'));
            });
            return;
        }
        const filePath = path.join(__dirname, 'log-explorer.html');
        fs.readFile(filePath, 'utf8', (err, html) => {
            if (err) {
                res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
                res.end('Failed to load log-explorer.html');
                return;
            }
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
            res.end(html);
        });
    }
    else if (req.url === '/logViewer') {
        const filePath = path.join(__dirname, 'logFile.html');

        fs.readFile(filePath, 'utf8', (err, html) => {
            if (err) {
                res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
                res.end('Failed to load logFile.html');
                return;
            }

            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
            res.end(html);
        });

    }

    else if (req.url.startsWith('/Clear_LOG') && req.method == "POST") {

         let body = '';
        req.on('data', chunk => body += chunk);
        req.on('end', () => {

            const { file } = JSON.parse(body);
            console.log("收到清理請求:", file);

            try {
            // 這裡執行清空檔案的邏輯
            fs.writeFileSync(file, "");


            res.writeHead(200, {
                'Content-Type': 'application/json'
            });
            res.end(JSON.stringify({ status: "ok", cleared: file }));

            } catch (err) {
                console.log("清理錯誤",err)

                res.writeHead(500, {
                'Content-Type': 'application/json'
                });
                res.end(JSON.stringify({ status: "error", cleared: file }));


            }

        })


            
    }
    else if (req.url.startsWith('/Get_LOG') && req.method == "GET") {


            // ✅ 新增：解析 query
        const url = new URL(req.url, `http://${req.headers.host}`)
    
        
        const log_File = url.searchParams.get('file') ?? 'Main_Log.log'

        pushLog("讀取文件",url,"File",log_File)

        const filePath = path.join(__dirname, log_File);

        fs.readFile(filePath, 'utf8', (err, html_text) => {
            if (err) {
                res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
                res.end(`加載失敗日誌文件 Load Error : ${log_File}`);
                return;
            }

            res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
            res.end(html_text);
        });
    }


    // =======================
    // Twitch OAuth (config page)
    // =======================
    else if (req.url === '/twitch-auth') {
        const scopes = [
            'bits:read', 'channel:read:goals', 'channel:read:redemptions',
            'channel:read:subscriptions', 'chat:read', 'clips:edit',
            'moderator:read:followers', 'user:read:chat', 'user:read:subscriptions'
        ].join(' ');
        const params = new URLSearchParams({
            client_id: process.env.CLIENT_ID || '',
            redirect_uri: 'http://localhost:3332/twitch-oauth-callback',
            response_type: 'code',
            scope: scopes,
        });
        res.writeHead(302, { 'Location': `https://id.twitch.tv/oauth2/authorize?${params}` });
        res.end();
    }

    // =======================
    // Twitch OAuth callback
    // =======================
    else if (req.url.startsWith('/twitch-oauth-callback')) {
        const url = new URL(req.url, `http://${req.headers.host}`);
        const code = url.searchParams.get('code');
        if (code) {
            pushLog(`ℹ️ [TwitchAuth] 收到授權碼: ${code.slice(0, 8)}...`);
            _twitchOAuthCode = code;
            // 在背景交換 token
            (async () => {
                try {
                    pushLog(`🔄 [TwitchAuth] 正在交換 token...`);
                    const tokenRes = await fetch('https://id.twitch.tv/oauth2/token', {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
                        body: new URLSearchParams({
                            client_id: process.env.CLIENT_ID || '',
                            client_secret: process.env.CLIENT_SECRET || '',
                            code,
                            grant_type: 'authorization_code',
                            redirect_uri: 'http://localhost:3332/twitch-oauth-callback',
                        })
                    });
                    if (tokenRes.ok) {
                        const raw = await tokenRes.json();
                        pushLog(`📦 [TwitchAuth] Token 回應: expires_in=${raw.expires_in}s, scope=${(raw.scope||[]).join(', ')}, has_refresh=${!!raw.refresh_token}`);
                        const tokenPath = path.resolve('./tokens.json');
                        const normalized = {
                            accessToken: raw.access_token,
                            refreshToken: raw.refresh_token,
                            expiresIn: raw.expires_in,
                            scope: raw.scope || [],
                            obtainmentTimestamp: Date.now()
                        };
                        await fs.promises.writeFile(tokenPath, JSON.stringify(normalized, null, 4), 'utf-8');
                        pushLog(`✅ [TwitchAuth] tokens.json 已更新`);
                    } else {
                        const errText = await tokenRes.text().catch(() => '');
                        pushLog(`❌ [TwitchAuth] Token 交換失敗: ${tokenRes.status} ${errText}`);
                    }
                } catch (err) {
                    pushLog(`❌ [TwitchAuth] 交換異常: ${err.message}`);
                }
            })();
        } else {
            pushLog('⚠️ [TwitchAuth] 回調缺少 code 參數');
        }
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<html><body><h2>✅ Twitch 授權成功！</h2><p>Token 已儲存。</p><a href="/config">回到設定頁</a></body></html>`);
    }

    else if (req.url === '/twitch-oauth-poll') {
        const code = _twitchOAuthCode;
        _twitchOAuthCode = null; // one-time read
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ code }));
    }

    else {
        res.statusCode = 404;
        res.end('Not found\n');
    }
});

server.listen(3332, '0.0.0.0', () => {
    pushLog('HTTP control server listening on port 3332');
});

process.on("SIGINT", async () => {
    await handleExit()
});

process.on("SIGTERM", async () => {
    await handleExit()
});




async function handleExit() {

    pushLog("Exiting...");
    pressureRoutes.dispose();

    if (!tiktokProcess) {
        pushLog('TikTok.js not running');
    }
    if (tiktokProcess) {
        const proc = tiktokProcess;
        tiktokProcess = null;

        // 透過 stdin 發送退出命令
        proc.stdin.write('EXIT\n');

        await new Promise(resolve => {
            proc.once('exit', () => resolve());
            // 超時保險
            setTimeout(() => {
                if (!proc.killed) proc.kill('SIGKILL');
                resolve();
            }, 5000);
        });
        pushLog("✅ TikTok.js process exited");

    }

    // 最終合併寫入一次，確保子進程最後回傳的快照也已納入
    SaveCacheKeywordDataAll();

    pushLog("TikTok.js exited, exiting main process");

    process.exit(0);


}
