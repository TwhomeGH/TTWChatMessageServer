/**
 * ReplyKit Socket 壓力測試發送器。
 *
 * 只透過 TTW 的 `/chat` 或 `/api/socket/test` 送合成訊息；不直接連 ReplyKit，
 * 因此壓力會經過正式 SocketHub 與 MediaCache。資料一律 `isTest: true`，
 * 不進入正式熱度、AutoClip 或 monitor 歷史。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pressureProfiles from '../ScriptLib/pressure/profiles.cjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const DATASET_DIR = path.join(ROOT, 'TestData', 'ReplyKitPressure');
const DEFAULT_TARGET = 'http://127.0.0.1:3332';

/** 固定 profile；數字可被 CLI 參數覆寫，但保留可比較的基線。 */
export const PROFILES = pressureProfiles.PROFILES;

const sleep = ms => new Promise(resolve => setTimeout(resolve, Math.max(0, ms)));

/** 只保留一個結尾斜線；其他 path 交由呼叫端組合。 */
function trimBase(value) {
    return String(value || '').replace(/\/+$/, '');
}

/** 找出本機可被其他裝置連到的私有 IPv4；找不到才退回 loopback。 */
function detectMediaBase(port = 3332) {
    const candidates = [];
    for (const entries of Object.values(os.networkInterfaces())) {
        for (const entry of entries || []) {
            if (entry?.family !== 'IPv4' || entry.internal) continue;
            if (/^(192\.168\.|10\.|172\.(1[6-9]|2\d|3[01])\.)/.test(entry.address)) {
                candidates.push(entry.address);
            }
        }
    }
    const rank = address => address.startsWith('192.168.') ? 0
        : address.startsWith('10.') ? 1 : 2;
    candidates.sort((a, b) => rank(a) - rank(b));
    return `http://${candidates[0] || '127.0.0.1'}:${port}`;
}

function hashUrl(value) {
    return crypto.createHash('sha256').update(String(value)).digest('hex');
}

function extensionOf(url) {
    try {
        const match = /\.(png|jpe?g|gif|webp|avif|bmp)$/i.exec(new URL(url).pathname);
        if (match) return match[0].toLowerCase().replace(/\.jpeg$/i, '.jpg');
    } catch { /* fall through */ }
    return '.png';
}

/** 讀取 manifest 並把 `${MEDIA_BASE_URL}` 換成目前可連線的位址。 */
export function resolveManifest(manifest, mediaBaseUrl) {
    const base = trimBase(mediaBaseUrl || detectMediaBase());
    const assets = new Map();
    for (const asset of manifest.assets || []) {
        if (!asset?.name || !asset?.sourceUrl) continue;
        const hash = hashUrl(asset.sourceUrl);
        assets.set(asset.name, {
            ...asset,
            mediaUrl: `${base}/media/${hash}${extensionOf(asset.sourceUrl)}`,
            mediaUrlNoExt: `${base}/media/${hash}`
        });
    }
    return {
        base,
        assets,
        special: {
            invalidUrl: manifest.specialCases?.invalidUrl || 'https://example.invalid/replykit-missing.png',
            nonImageUrl: manifest.specialCases?.nonImageUrl || 'https://example.com/',
            dataUriPng: manifest.specialCases?.dataUriPng || ''
        }
    };
}

export function loadManifest(file = path.join(DATASET_DIR, 'manifest.json')) {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
}

export function loadDataset(file) {
    const text = fs.readFileSync(file, 'utf8');
    const rows = text.split(/\r?\n/).filter(line => line.trim());
    return rows.map((line, index) => {
        let row;
        try {
            row = JSON.parse(line);
        } catch (error) {
            throw new Error(`${file}:${index + 1} JSON 解析失敗：${error.message}`, { cause: error });
        }
        if (!row || typeof row !== 'object' || Array.isArray(row)) {
            throw new Error(`${file}:${index + 1} 必須是物件`);
        }
        if (!['chat', 'join', 'ad'].includes(row.kind || 'chat')) {
            throw new Error(`${file}:${index + 1} 不支援 kind=${row.kind}`);
        }
        if ((row.kind || 'chat') !== 'ad' && !String(row.message || '').trim()) {
            throw new Error(`${file}:${index + 1} message 不可為空`);
        }
        return row;
    });
}

function datasetPath(name) {
    return path.isAbsolute(name) ? name : path.join(DATASET_DIR, name);
}

/** 把 `{{media:name}}`／`{{mediaNoExt:name}}` 換成預期 TTW URL。 */
function renderText(value, assets) {
    return String(value || '').replace(/\{\{(media|mediaNoExt):([^}]+)\}\}/g, (whole, kind, name) => {
        const asset = assets.get(String(name).trim());
        if (!asset) throw new Error(`未知的 media asset: ${name}`);
        return kind === 'mediaNoExt' ? asset.mediaUrlNoExt : asset.mediaUrl;
    });
}

/**
 * 建立單筆 payload；chat 的 `img` 用公開來源，讓 TTW MediaCache 改寫；
 * raw AdOverlay 的文字 URL 也交給 TTW 的 normalize 改寫。
 */
const PRESSURE_PREFIX = '[壓力測試] ';

export function buildPayload(record, index, { assets, special, runId }) {
    const id = `${runId}-${String(index + 1).padStart(6, '0')}`;
    const kind = record.kind || 'chat';
    const user = record.user || '壓力測試';
    const message = PRESSURE_PREFIX + renderText(record.message, assets) + (record.padding ? 'x'.repeat(Number(record.padding) || 0) : '');

    if (kind === 'ad') {
        const icon = record.iconAsset ? assets.get(record.iconAsset) : null;
        return {
            type: 'AdOverlay', isTest: true, testId: id, user,
            text: PRESSURE_PREFIX + (record.iconAsset && record.text?.includes('{{media:')
                ? renderText(record.text, assets)
                : renderText(record.text || record.message, assets)),
            iconURL: icon ? icon.sourceUrl : '',
            useTTS: false
        };
    }

    const payload = {
        type: 'StreamMessage',
        platform: record.platform || 'Unknown',
        transport: 'userscript',
        isTest: true,
        testId: id,
        msgId: id,
        user,
        message,
        img: '',
        giftImg: '',
        isMain: record.isMain !== false && kind !== 'join',
        useTTS: record.useTTS === true && kind !== 'join',
        testDispatch: { socket: true, notify: false },
        sentAt: null
    };
    if (record.entrySource) payload.entrySource = String(record.entrySource);

    if (record.asset) payload.img = assets.get(record.asset)?.sourceUrl || '';
    if (record.assetNoExt) payload.img = assets.get(record.assetNoExt)?.mediaUrlNoExt || '';
    if (record.giftAsset) payload.giftImg = assets.get(record.giftAsset)?.sourceUrl || '';
    if (record.invalidAsset) payload.img = special.invalidUrl;
    if (record.nonImageAsset) payload.img = special.nonImageUrl;
    if (record.dataUri) payload.img = special.dataUriPng;
    if (record.noAvatar) payload.img = '';
    return payload;
}

/** 解析 CLI；回傳已套用 profile 的完整選項。 */
export function parseArgs(argv) {
    const profileName = argv.includes('--profile')
        ? argv[argv.indexOf('--profile') + 1] : 'baseline';
    const profile = PROFILES[profileName];
    if (!profile) throw new Error(`未知 profile: ${profileName}`);
    const options = {
        profile: profileName,
        mode: profile.mode,
        dataset: profile.dataset,
        rate: profile.rate,
        duration: profile.duration ?? null,
        messages: profile.messages ?? null,
        target: DEFAULT_TARGET,
        targetMode: 'verify',
        endpoint: '',
        token: process.env.TTW_AUTH_TOKEN || '',
        concurrency: 16,
        settleMs: 3000,
        warmup: null,
        replykitLog: '',
        json: false,
        quiet: false,
        help: false
    };
    const valueOf = name => {
        const index = argv.indexOf(name);
        return index >= 0 ? argv[index + 1] : undefined;
    };
    if (argv.includes('--help') || argv.includes('-h')) options.help = true;
    if (valueOf('--mode') !== undefined) options.mode = valueOf('--mode');
    if (valueOf('--dataset') !== undefined) options.dataset = valueOf('--dataset');
    if (valueOf('--rate') !== undefined) options.rate = Number(valueOf('--rate'));
    if (valueOf('--duration') !== undefined) {
        options.duration = Number(valueOf('--duration'));
        options.messages = null;
    }
    if (valueOf('--messages') !== undefined) {
        options.messages = Number(valueOf('--messages'));
        options.duration = null;
    }
    if (valueOf('--target') !== undefined) options.target = trimBase(valueOf('--target'));
    if (valueOf('--target-mode') !== undefined) options.targetMode = valueOf('--target-mode');
    if (valueOf('--endpoint') !== undefined) options.endpoint = String(valueOf('--endpoint') || '').trim();
    if (valueOf('--token') !== undefined) options.token = valueOf('--token');
    if (valueOf('--concurrency') !== undefined) options.concurrency = Number(valueOf('--concurrency'));
    if (valueOf('--settle-ms') !== undefined) options.settleMs = Number(valueOf('--settle-ms'));
    if (valueOf('--replykit-log') !== undefined) options.replykitLog = valueOf('--replykit-log');
    if (argv.includes('--json')) options.json = true;
    if (argv.includes('--quiet')) options.quiet = true;
    if (argv.includes('--warmup')) options.warmup = true;
    if (argv.includes('--no-warmup')) options.warmup = false;

    if (options.mode !== 'raw') throw new Error('壓力測試只支援 raw；流程測試請用 /monitor');
    if (!['capacity', 'verify'].includes(options.targetMode)) {
        throw new Error('--target-mode 必須是 capacity 或 verify');
    }
    if (options.targetMode === 'verify' && options.endpoint) {
        throw new Error('verify 模式不可指定 --endpoint');
    }
    if (options.targetMode === 'capacity' && !options.endpoint) {
        throw new Error('capacity 模式需要 --endpoint（host:port 或 *）');
    }
    if (!Number.isFinite(options.rate) || options.rate < 0) throw new Error('--rate 必須是 >= 0');
    if (options.duration !== null && (!Number.isFinite(options.duration) || options.duration <= 0)) {
        throw new Error('--duration 必須 > 0');
    }
    if (options.messages !== null && (!Number.isFinite(options.messages) || options.messages <= 0)) {
        throw new Error('--messages 必須 > 0');
    }
    if (options.duration && options.messages) throw new Error('--duration 與 --messages 只能擇一');
    if (!options.duration && !options.messages) options.messages = 100;
    options.concurrency = Math.max(1, Math.min(256, Number(options.concurrency) || 16));
    options.settleMs = Math.max(0, Math.min(60000, Number(options.settleMs) || 3000));
    options.target = trimBase(options.target || DEFAULT_TARGET);
    return options;
}

async function postJson(url, body, { token = '', origin = '', timeoutMs = 15000 } = {}) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
        const headers = { 'Content-Type': 'application/json' };
        if (token) headers.Cookie = `authToken=${token}`;
        if (origin) headers.Origin = origin;
        const response = await fetch(url, {
            method: 'POST', headers, body: JSON.stringify(body), signal: controller.signal
        });
        const text = await response.text();
        let json = null;
        try { json = JSON.parse(text); } catch { /* text response */ }
        return { ok: response.ok, status: response.status, text, json };
    } finally {
        clearTimeout(timer);
    }
}

/** 訂閱 /status/stream/test-results；只保留本次 run 的 testId。 */
async function subscribeTestResults(target, onResult, signal) {
    const response = await fetch(`${target}/status/stream/test-results`, { signal });
    if (!response.ok || !response.body) throw new Error(`test-results HTTP ${response.status}`);
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let boundary;
        while ((boundary = buffer.indexOf('\n\n')) >= 0) {
            const block = buffer.slice(0, boundary);
            buffer = buffer.slice(boundary + 2);
            for (const line of block.split('\n')) {
                if (!line.startsWith('data:')) continue;
                try { onResult(JSON.parse(line.slice(5).trim())); } catch { /* ignore malformed */ }
            }
        }
    }
}

async function warmupAssets({ target, token, assets, usedNames, signal, log, targetMode, endpoint }) {
    const selected = [...new Set(usedNames)]
        .map(name => assets.get(name))
        .filter(asset => asset?.sourceUrl);
    if (!selected.length) return { attempted: 0, ready: 0, failed: 0 };
    let ready = 0;
    const items = [];
    for (const [index, asset] of selected.entries()) {
        const testId = `warmup-${Date.now().toString(36)}-${index}`;
        // 暖機也走測試 Socket，不經 /chat；payload 經 cachedMediaUrl 觸發 MediaCache。
        await postJson(`${target}/api/socket/test`, {
            testId, normalize: true,
            pressure: targetMode !== 'capacity',
            endpoint: targetMode === 'capacity' ? endpoint : '',
            payload: {
                type: 'StreamMessage', platform: 'Unknown', transport: 'userscript',
                isTest: true, testId, msgId: testId, user: '壓力測試暖機',
                message: `[壓力測試] 暖機 ${asset.name}`, img: asset.sourceUrl,
                isMain: false, useTTS: false
            }
        }, { token }).catch(() => null);
    }
    const deadline = Date.now() + 20000;
    for (const asset of selected) {
        let ok = false;
        while (Date.now() < deadline && !signal.aborted) {
            const controller = new AbortController();
            const timer = setTimeout(() => controller.abort(), 3000);
            try {
                const response = await fetch(asset.mediaUrl, { method: 'HEAD', signal: controller.signal });
                if (response.ok) { ok = true; break; }
            } catch { /* retry */ }
            finally { clearTimeout(timer); }
            await sleep(500);
        }
        items.push({ name: asset.name, mediaUrl: asset.mediaUrl, ok });
        if (ok) ready++;
        else log?.(`暖機失敗：${asset.name} ${asset.mediaUrl}`);
    }
    return { attempted: selected.length, ready, failed: selected.length - ready, items };
}

function makeSidecar(file) {
    if (!file) return null;
    fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
    const stream = fs.createWriteStream(file, { flags: 'a' });
    return {
        write(value) { stream.write(JSON.stringify(value) + '\n'); },
        close() { return new Promise(resolve => stream.end(resolve)); }
    };
}

function printHelp() {
    console.log(`用法：node scripts/replykit-pressure.mjs [選項]

  --profile baseline|sustained|high|ad|burst|boundary|reconnect
  --mode raw                 壓力測試固定走 /api/socket/test
  --dataset <file.jsonl>
  --rate <每秒訊息數；0=不限速>
  --duration <秒> | --messages <筆數>
  --target <TTW 位址>        預設 ${DEFAULT_TARGET}
  --target-mode capacity|verify  預設 verify
  --endpoint <host:port|*>   capacity 目標；* 代表全部正式 endpoint
  --token <登入 cookie>      壓力測試需要
  --concurrency <並行數>      預設 16
  --settle-ms <毫秒>          結束後等待 test-results
  --warmup / --no-warmup
  --replykit-log <file.jsonl> 寫入發送時間 sidecar
  --json                      只輸出機器可讀摘要
  --quiet                     關閉進度輸出
`);
}

/**
 * 執行一次壓力測試。
 * @param {ReturnType<typeof parseArgs>} options
 * @returns {Promise<Object>}
 */
export async function runPressureTest(options) {
    const mediaBase = trimBase(process.env.MEDIA_BASE_URL || detectMediaBase());
    const manifest = loadManifest();
    const resolved = resolveManifest(manifest, mediaBase);
    const dataset = loadDataset(datasetPath(options.dataset));
    const runId = `pressure-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    const usedAssets = new Set();
    for (const record of dataset) {
        for (const key of ['asset', 'assetNoExt', 'giftAsset', 'inlineAsset', 'inlineNoExt', 'iconAsset']) {
            if (record[key]) usedAssets.add(record[key]);
        }
    }

    const stats = {
        attempted: 0, httpOk: 0, httpErrors: 0, skipped: 0,
        results: Object.create(null), noResult: 0, endpoints: 0
    };
    const pending = new Set();
    const sidecar = makeSidecar(options.replykitLog);
    const abort = new AbortController();
    let stop = false;
    const onSigint = () => { stop = true; abort.abort(); };
    const onStdin = chunk => {
        if (String(chunk).includes('stop')) stop = true;
    };
    process.once('SIGINT', onSigint);
    // Phase 2 由主服務透過 stdin 要求優雅停止；Windows 對 SIGINT 支援不一致。
    if (!process.stdin.isTTY) {
        process.stdin.on('data', onStdin);
        process.stdin.resume();
    }
    const log = message => { if (!options.quiet) process.stderr.write(`${message}\n`); };

    const subscription = subscribeTestResults(options.target, result => {
        if (!result?.testId || !pending.has(result.testId)) return;
        pending.delete(result.testId);
        const status = String(result.status || 'unknown');
        stats.results[status] = (stats.results[status] || 0) + 1;
        if (status === 'sent') stats.endpoints += Number(result.endpoints) || 0;
    }, abort.signal).catch(error => {
        if (!abort.signal.aborted) log(`test-results 訂閱失敗：${error.message}`);
    });

    const warmup = (options.warmup ?? usedAssets.size > 0)
        ? await warmupAssets({ target: options.target, token: options.token, assets: resolved.assets, usedNames: usedAssets, signal: abort.signal, log, targetMode: options.targetMode, endpoint: options.endpoint })
        : { attempted: 0, ready: 0, failed: 0 };
    if (!options.json) log(`暖機：${warmup.ready}/${warmup.attempted} 張圖片已進 MediaCache`);

    const total = options.messages ?? null;
    const deadline = options.duration ? Date.now() + options.duration * 1000 : null;
    const interval = options.rate > 0 ? 1000 / options.rate : 0;
    let nextAt = Date.now();
    let index = 0;
    let inFlight = new Set();
    const startedAt = Date.now();
    let sendEndedAt;
    let lastTestId = '';
    const progressTimer = setInterval(() => {
        if (stop) return;
        const results = Object.entries(stats.results)
            .map(([key, value]) => `${key}:${value}`).join(',') || '—';
        const elapsed = ((Date.now() - startedAt) / 1000).toFixed(1);
        const actualRate = (stats.attempted / Math.max(0.1, Number(elapsed))).toFixed(2);
        log(`[Progress] sent=${stats.attempted}${total === null ? '' : `/${total}`} rate=${actualRate}/s httpOk=${stats.httpOk} errors=${stats.httpErrors} pending=${pending.size} results=${results} elapsed=${elapsed}s last=${lastTestId || '—'}`);
    }, 1000);
    progressTimer.unref?.();

    const sendOne = async recordIndex => {
        const record = dataset[recordIndex % dataset.length];
        const payload = buildPayload(record, recordIndex, { assets: resolved.assets, special: resolved.special, runId });
        const testId = payload.testId;
        lastTestId = testId;
        pending.add(testId);
        stats.attempted++;
        sidecar?.write({ at: Date.now(), testId, mode: options.mode, profile: options.profile, recordIndex });
        try {
            const response = await postJson(`${options.target}/api/socket/test`, {
                testId, normalize: true,
                pressure: options.targetMode !== 'capacity',
                endpoint: options.targetMode === 'capacity' ? options.endpoint : '',
                payload
            }, { token: options.token, timeoutMs: 20000 });
            if (response.ok) stats.httpOk++;
            else stats.httpErrors++;
        } catch {
            stats.httpErrors++;
        }
    };

    while (!stop) {
        if (total !== null && index >= total) break;
        if (deadline !== null && Date.now() >= deadline) break;
        if (interval > 0) {
            const wait = nextAt - Date.now();
            if (wait > 0) await sleep(wait);
            nextAt += interval;
        }
        if (inFlight.size >= options.concurrency) {
            await Promise.race(inFlight);
        }
        const work = sendOne(index++).finally(() => inFlight.delete(work));
        inFlight.add(work);
        if (index % 500 === 0) log(`已排入 ${index} 筆`);
    }

    await Promise.all(inFlight);
    clearInterval(progressTimer);
    sendEndedAt = Date.now();
    if (!stop && options.settleMs > 0) await sleep(options.settleMs);
    abort.abort();
    await subscription;
    stats.noResult = pending.size;
    log(`[Progress] 結束 sent=${stats.attempted} httpOk=${stats.httpOk} errors=${stats.httpErrors} noResult=${stats.noResult} results=${Object.entries(stats.results).map(([key, value]) => `${key}:${value}`).join(',') || '—'}`);
    await sidecar?.close();
    process.removeListener('SIGINT', onSigint);
    if (!process.stdin.isTTY) {
        process.removeListener('data', onStdin);
        process.stdin.pause();
    }

    let ttwSocket = null;
    try {
        const diagnostics = await postJson(`${options.target}/api/runtime/diagnostics`,
            { command: 'socket' },
            { token: options.token, origin: new URL(options.target).origin, timeoutMs: 5000 });
        if (diagnostics.ok) ttwSocket = diagnostics.json?.result?.socket || null;
    } catch { /* diagnostics optional */ }

    const durationMs = Date.now() - startedAt;
    const sendDurationMs = Math.max(1, sendEndedAt - startedAt);
    return {
        runId,
        profile: options.profile,
        mode: options.mode,
        dataset: options.dataset,
        target: options.target,
        mediaBase,
        rate: options.rate,
        targetMode: options.targetMode,
        endpoint: options.endpoint || null,
        durationMs,
        sendDurationMs,
        actualRate: Number((stats.attempted / (sendDurationMs / 1000)).toFixed(2)),
        warmup,
        ...stats,
        ttwSocket,
        interrupted: stop
    };
}

function printSummary(summary) {
    console.log(`profile=${summary.profile} mode=${summary.mode} target=${summary.targetMode}${summary.endpoint ? ` endpoint=${summary.endpoint}` : ''} run=${summary.runId}`);
    console.log(`attempted=${summary.attempted} httpOk=${summary.httpOk} httpErrors=${summary.httpErrors} skipped=${summary.skipped}`);
    const results = Object.entries(summary.results).map(([key, value]) => `${key}:${value}`).join(',') || '—';
    console.log(`results=${results} noResult=${summary.noResult} endpoints=${summary.endpoints}`);
    console.log(`actualRate=${summary.actualRate}/s sendDurationMs=${summary.sendDurationMs} totalMs=${summary.durationMs} interrupted=${summary.interrupted}`);
    console.log(`warmup=${summary.warmup.ready}/${summary.warmup.attempted}`);
    if (summary.ttwSocket) {
        const socket = summary.ttwSocket;
        console.log(`ttwSocket sent=${socket.sent || 0} queued=${socket.queued || 0} dropped=${socket.dropped || 0} reconnects=${socket.reconnects || 0}`);
    }
}

async function main() {
    const options = parseArgs(process.argv.slice(2));
    if (options.help) {
        printHelp();
        return;
    }
    if (options.mode === 'raw' && !options.token) {
        throw new Error('raw 模式需要 --token 或 TTW_AUTH_TOKEN（主服務登入 cookie）');
    }
    const summary = await runPressureTest(options);
    if (options.json) process.stdout.write(JSON.stringify(summary, null, 2) + '\n');
    else printSummary(summary);
    if (summary.httpErrors > 0 && summary.httpOk === 0) process.exitCode = 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    main().catch(error => {
        console.error(error.message || error);
        process.exitCode = 1;
    });
}
