const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { PROFILES, DATASETS, LIMITS } = require('./ScriptLib/pressure/profiles.cjs');

const ROOT = __dirname;
const SCRIPT = path.join(ROOT, 'scripts', 'replykit-pressure.mjs');
const PRESSURE_DATA = path.join(ROOT, 'TestData', 'ReplyKitPressure');
const LOG_LIMIT = 200;
const STOP_GRACE_MS = 15000;

function trimBase(value) {
    return String(value || '').replace(/\/+$/, '');
}

function targetKey(value) {
    return String(value || '').trim().replace(/^[a-z]+:\/\//i, '').split(/[/?#]/, 1)[0].toLowerCase();
}

function extensionOf(url) {
    try {
        const match = /\.(png|jpe?g|gif|webp|avif|bmp)$/i.exec(new URL(url).pathname);
        if (match) return match[0].toLowerCase().replace(/\.jpeg$/i, '.jpg');
    } catch { /* fall through */ }
    return '.png';
}

/** 與 runner 相同的 manifest 解析，供頁面預覽實際會用的圖片。 */
function loadPreview(profileName, mediaBaseUrl) {
    const profile = PROFILES[profileName];
    if (!profile) return null;
    const base = trimBase(mediaBaseUrl);
    const manifest = JSON.parse(fs.readFileSync(path.join(PRESSURE_DATA, 'manifest.json'), 'utf8'));
    const assets = new Map();
    for (const asset of manifest.assets || []) {
        const hash = crypto.createHash('sha256').update(asset.sourceUrl).digest('hex');
        assets.set(asset.name, {
            ...asset,
            mediaUrl: `${base}/media/${hash}${extensionOf(asset.sourceUrl)}`,
            mediaUrlNoExt: `${base}/media/${hash}`
        });
    }
    const rows = fs.readFileSync(path.join(PRESSURE_DATA, profile.dataset), 'utf8')
        .split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line));
    const used = new Set();
    const samples = rows.slice(0, 200).map(row => {
        const refs = ['asset', 'assetNoExt', 'giftAsset', 'inlineAsset', 'inlineNoExt', 'iconAsset']
            .map(key => row[key]).filter(Boolean);
        for (const ref of refs) used.add(ref);
        const message = '[壓力測試] ' + String(row.message || row.text || '')
            .replace(/\{\{(media|mediaNoExt):([^}]+)\}\}/g, (whole, kind, name) => {
                const asset = assets.get(String(name).trim());
                if (!asset) return whole;
                return kind === 'mediaNoExt' ? asset.mediaUrlNoExt : asset.mediaUrl;
            });
        const preview = message.length > 160 ? `${message.slice(0, 160)}…` : message;
        return {
            kind: row.kind || 'chat',
            user: row.user || '',
            message: preview,
            asset: refs[0] || '',
            assets: [...new Set(refs)],
            padding: Number(row.padding) || 0
        };
    });
    return {
        profile: profileName,
        mode: profile.mode,
        dataset: profile.dataset,
        messageCount: rows.length,
        samples,
        assets: [...used].map(name => {
            const asset = assets.get(name);
            return asset ? {
                name, path: asset.path, sourceUrl: asset.sourceUrl,
                mediaUrl: asset.mediaUrl, bytes: asset.bytes
            } : { name, missing: true };
        }),
        specialCases: manifest.specialCases || {}
    };
}

/**
 * ReplyKit 壓力測試頁與 API。
 * 只有登入者可啟動；同時只允許一個 job，關閉頁面不會停止 job。
 * @param {Object} deps
 * @param {() => boolean} deps.hasChild TikTok 子程序是否在執行。
 * @param {() => {configured: boolean, target: string, reason: string}} deps.pressureSocket 專用測試 Socket 狀態。
 * @param {() => {enabled: boolean, configured: boolean, targets: string[]}} deps.productionSocket 正式 Socket 狀態。
 * @returns {{serve: Function, dispose: () => void}}
 */
function createPressureRoutes({
    hasChild = () => false,
    pressureSocket = () => ({ configured: false, target: '', reason: 'missing' }),
    productionSocket = () => ({ enabled: false, configured: false, targets: [] }),
    mediaBaseUrl = () => process.env.MEDIA_BASE_URL || '',
    log = () => {},
    spawnProcess = spawn
} = {}) {
    let job = null;
    let stopTimer = null;

    const json = (res, status, value) => {
        res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify(value));
    };

    function tokenFrom(req) {
        const cookies = String(req.headers.cookie || '').split(';').map(value => value.trim());
        return cookies.find(value => value.startsWith('authToken='))?.slice('authToken='.length) || '';
    }

    function originOf(req) {
        return (req.socket?.encrypted ? 'https://' : 'http://') + req.headers.host;
    }

    function readJson(req, limit = 8192) {
        return new Promise((resolve, reject) => {
            let body = '';
            req.on('data', chunk => {
                body += chunk;
                if (Buffer.byteLength(body) > limit) reject(Object.assign(new Error('請求內容過大'), { status: 413 }));
            });
            req.on('end', () => {
                try {
                    resolve(body ? JSON.parse(body) : {});
                } catch (error) {
                    reject(Object.assign(new Error('JSON 解析失敗'), { status: 400, cause: error }));
                }
            });
            req.on('error', reject);
        });
    }

    function sendLogin(res) {
        fs.readFile(path.join(ROOT, 'login.html'), 'utf8', (error, html) => {
            if (error) {
                res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
                res.end('Error loading login.html');
                return;
            }
            const withRedirect = html.replace(
                '</head>',
                '<script>const REDIRECT_AFTER_LOGIN = "/pressure";</script>\n</head>'
            );
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
            res.end(withRedirect);
        });
    }

    function publicJob() {
        if (!job) return null;
        return {
            id: job.id,
            profile: job.profile,
            mode: job.mode,
            targetMode: job.targetMode,
            endpoint: job.endpoint,
            dataset: job.dataset,
            rate: job.rate,
            duration: job.duration,
            messages: job.messages,
            status: job.status,
            startedAt: job.startedAt,
            endedAt: job.endedAt || null,
            elapsedMs: (job.endedAt || Date.now()) - job.startedAt,
            stopping: job.stopping === true,
            exitCode: job.exitCode,
            error: job.error,
            summary: job.summary,
            logs: job.logs.slice(-LOG_LIMIT)
        };
    }

    function addLog(line) {
        if (!job || !line) return;
        job.logs.push(String(line).slice(0, 2000));
        if (job.logs.length > LOG_LIMIT) job.logs.splice(0, job.logs.length - LOG_LIMIT);
    }

    function finishJob(code, signal) {
        if (!job) return;
        clearTimeout(stopTimer);
        stopTimer = null;
        job.exitCode = code;
        job.endedAt = Date.now();
        job.status = job.stopping ? 'stopped' : (code === 0 ? 'done' : 'error');
        if (job.stdout.trim()) {
            try {
                job.summary = JSON.parse(job.stdout.trim());
            } catch {
                job.error = '壓力測試摘要無法解析';
            }
        }
        const closeInfo = `壓力測試結束：exit=${code}${signal ? ` signal=${signal}` : ''}`;
        addLog(closeInfo);
        log(`[Pressure] 結束 profile=${job.profile} status=${job.status} exit=${code}`);
    }

    function startJob(options, token) {
        const args = [
            SCRIPT,
            '--profile', options.profile,
            '--mode', options.mode,
            '--target-mode', options.targetMode,
            '--dataset', options.dataset,
            '--rate', String(options.rate),
            '--target', 'http://127.0.0.1:3332',
            '--json'
        ];
        if (options.targetMode === 'capacity') args.push('--endpoint', options.endpoint);
        if (options.duration !== null) args.push('--duration', String(options.duration));
        if (options.messages !== null) args.push('--messages', String(options.messages));

        const child = spawnProcess(process.execPath, args, {
            cwd: ROOT,
            windowsHide: true,
            stdio: ['pipe', 'pipe', 'pipe'],
            env: { ...process.env, TTW_AUTH_TOKEN: token || '' }
        });
        job = {
            id: `pressure-job-${Date.now().toString(36)}`,
            profile: options.profile,
            mode: options.mode,
            targetMode: options.targetMode,
            endpoint: options.endpoint,
            dataset: options.dataset,
            rate: options.rate,
            duration: options.duration,
            messages: options.messages,
            status: 'running',
            startedAt: Date.now(),
            endedAt: null,
            stopping: false,
            exitCode: null,
            error: null,
            summary: null,
            logs: [],
            stdout: '',
            child
        };
        child.stdout.on('data', chunk => { job.stdout += chunk.toString(); });
        child.stderr.on('data', chunk => {
            for (const line of chunk.toString().split('\n')) if (line.trim()) addLog(line.trim());
        });
        child.on('error', error => {
            if (!job) return;
            job.error = error.message;
            job.status = 'error';
            job.endedAt = Date.now();
            addLog(`啟動失敗：${error.message}`);
        });
        child.on('close', finishJob);
        addLog(`壓力測試開始：${options.profile} / ${options.mode} / ${options.dataset}`);
        log(`[Pressure] 開始 profile=${options.profile} mode=${options.mode} target=${options.targetMode}${options.endpoint ? ` endpoint=${options.endpoint}` : ''} dataset=${options.dataset} rate=${options.rate}`);
    }

    function validateOptions(body) {
        const profileName = String(body.profile || 'baseline');
        const profile = PROFILES[profileName];
        if (!profile) throw Object.assign(new Error('未知的壓力測試 profile'), { status: 400 });
        const mode = 'raw';
        const dataset = String(body.dataset || profile.dataset);
        if (!DATASETS.some(item => item.id === dataset) || dataset.includes('/') || dataset.includes('\\')) {
            throw Object.assign(new Error('不支援的資料集'), { status: 400 });
        }
        const rate = body.rate === undefined ? profile.rate : Number(body.rate);
        if (!Number.isFinite(rate) || rate < 0 || rate > LIMITS.maxRate) {
            throw Object.assign(new Error(`rate 必須是 0–${LIMITS.maxRate}`), { status: 400 });
        }
        const duration = body.duration !== undefined
            ? Number(body.duration)
            : (body.messages !== undefined ? null : profile.duration ?? null);
        const messages = body.messages !== undefined
            ? Number(body.messages)
            : (body.duration !== undefined ? null : profile.messages ?? null);
        if (duration !== null && (!Number.isFinite(duration) || duration <= 0 || duration > LIMITS.maxDuration)) {
            throw Object.assign(new Error(`duration 必須是 1–${LIMITS.maxDuration}`), { status: 400 });
        }
        if (messages !== null && (!Number.isFinite(messages) || messages <= 0 || messages > LIMITS.maxMessages)) {
            throw Object.assign(new Error(`messages 必須是 1–${LIMITS.maxMessages}`), { status: 400 });
        }
        if (duration !== null && messages !== null) {
            throw Object.assign(new Error('duration 與 messages 只能擇一'), { status: 400 });
        }

        const targetMode = String(body.targetMode || 'verify');
        if (!['capacity', 'verify'].includes(targetMode)) {
            throw Object.assign(new Error('targetMode 必須是 capacity 或 verify'), { status: 400 });
        }
        let endpoint = '';
        if (targetMode === 'capacity') {
            const production = productionSocket();
            if (!production.enabled) {
                throw Object.assign(new Error('正式 Socket 未啟用，無法容量測試'), { status: 409, code: 'PRODUCTION_SOCKET_DISABLED' });
            }
            const targets = production.targets || [];
            endpoint = String(body.endpoint || targets[0] || '').trim();
            if (!endpoint || (endpoint !== '*' && !targets.includes(targetKey(endpoint)))) {
                throw Object.assign(new Error('容量測試目標不在正式 Socket 清單'), { status: 400, code: 'CAPACITY_ENDPOINT_INVALID' });
            }
            endpoint = endpoint === '*' ? '*' : targetKey(endpoint);
            if (body.capacityConfirmed !== true) {
                throw Object.assign(new Error('容量測試需要確認目前沒有要保護的正式流量'), { status: 400, code: 'CAPACITY_CONFIRM_REQUIRED' });
            }
        } else {
            if (!pressureSocket().configured) {
                throw Object.assign(new Error('未設定可用的 PRESSURE_SOCKET_API'), { status: 409, code: 'PRESSURE_SOCKET_REQUIRED' });
            }
        }
        return { profile: profileName, mode, targetMode, endpoint, dataset, rate, duration, messages };
    }

    function serve(req, res, authorized = false) {
        const pathname = req.url.split('?')[0];
        if (!['/pressure', '/api/pressure/options', '/api/pressure/preview', '/api/pressure/start', '/api/pressure/stop', '/api/pressure/status'].includes(pathname)) {
            return false;
        }
        if (pathname === '/pressure') {
            if (!authorized) {
                sendLogin(res);
                return true;
            }
            fs.readFile(path.join(ROOT, 'pressure.html'), 'utf8', (error, html) => {
                if (error) {
                    res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
                    res.end('Error loading pressure.html');
                    return;
                }
                res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
                res.end(html);
            });
            return true;
        }
        if (!authorized) {
            json(res, 401, { ok: false, code: 'AUTH_REQUIRED', error: '請先登入' });
            return true;
        }
        if (req.method === 'GET' && pathname === '/api/pressure/options') {
            json(res, 200, {
                ok: true,
                profiles: Object.entries(PROFILES).map(([id, profile]) => ({ id, ...profile })),
                datasets: DATASETS,
                limits: LIMITS,
                prerequisites: {
                    tiktok: Boolean(hasChild()),
                    pressureSocket: pressureSocket(),
                    productionSocket: productionSocket()
                },
                job: publicJob()
            });
            return true;
        }
        if (req.method === 'GET' && pathname === '/api/pressure/preview') {
            const profile = String(new URL(req.url, 'http://localhost').searchParams.get('profile') || 'baseline');
            try {
                const preview = loadPreview(profile, mediaBaseUrl());
                if (!preview) {
                    json(res, 404, { ok: false, error: '未知的壓力測試 profile' });
                    return true;
                }
                json(res, 200, { ok: true, preview });
            } catch (error) {
                json(res, 500, { ok: false, error: error.message });
            }
            return true;
        }
        if (req.method === 'GET' && pathname === '/api/pressure/status') {
            json(res, 200, { ok: true, job: publicJob() });
            return true;
        }
        if (req.method !== 'POST') {
            json(res, 405, { ok: false, error: '只支援 GET 或 POST' });
            return true;
        }
        if (req.headers.origin !== originOf(req)) {
            json(res, 403, { ok: false, code: 'ORIGIN_DENIED', error: '請由主服務管理頁操作' });
            return true;
        }
        if (pathname === '/api/pressure/stop') {
            if (!job || job.status !== 'running') {
                json(res, 409, { ok: false, code: 'NOT_RUNNING', error: '目前沒有執行中的壓力測試' });
                return true;
            }
            job.stopping = true;
            addLog('已要求停止壓力測試，等待現有請求收尾…');
            log(`[Pressure] 停止 profile=${job.profile}`);
            try { job.child.stdin.write('stop\n'); } catch { /* ignore */ }
            if (process.platform !== 'win32') {
                try { job.child.kill('SIGINT'); } catch { /* ignore */ }
            }
            clearTimeout(stopTimer);
            stopTimer = setTimeout(() => {
                if (job?.status === 'running') {
                    addLog('停止逾時，強制終止壓力測試程序。');
                    try { job.child.kill('SIGKILL'); } catch { /* ignore */ }
                }
            }, STOP_GRACE_MS);
            json(res, 202, { ok: true, job: publicJob() });
            return true;
        }
        if (pathname === '/api/pressure/start') {
            if (job && job.status === 'running') {
                json(res, 409, { ok: false, code: 'ALREADY_RUNNING', error: '已有壓力測試在執行' });
                return true;
            }
            if (!hasChild()) {
                json(res, 409, { ok: false, code: 'RUNTIME_STOPPED', error: 'TikTok 子程序未運行，無法壓力測試' });
                return true;
            }
            void readJson(req).then(body => {
                try {
                    const options = validateOptions(body);
                    startJob(options, tokenFrom(req));
                    json(res, 202, { ok: true, job: publicJob() });
                } catch (error) {
                    json(res, error.status || 400, { ok: false, code: error.code || 'INVALID_PRESSURE_OPTIONS', error: error.message });
                }
            }).catch(error => {
                json(res, error.status || 400, { ok: false, code: 'INVALID_REQUEST', error: error.message });
            });
            return true;
        }
        return false;
    }

    function dispose() {
        clearTimeout(stopTimer);
        if (job?.status === 'running') {
            try { job.child.stdin.write('stop\n'); } catch { /* ignore */ }
            try { job.child.kill(); } catch { /* ignore */ }
        }
    }

    return { serve, dispose };
}

module.exports = { createPressureRoutes };
