/** ReplyKit 壓力測試頁：只有開始／停止，狀態由 /api/pressure/status 取得。 */
(function () {
    'use strict';

    const el = id => document.getElementById(id);
    const state = {
        options: null,
        selected: 'baseline',
        targetMode: 'capacity',
        endpoint: '',
        capacityConfirmed: false,
        customEnabled: false,
        customRate: 1,
        customDuration: 60,
        customMessages: 100,
        customLimitMode: 'duration',
        modesRendered: undefined,
        targetRendered: undefined,
        preview: null,
        previewRendered: undefined,
        prereqRendered: undefined,
        profilesRendered: undefined,
        metricsRendered: undefined,
        logsJobId: undefined,
        job: null,
        busy: false,
        lastOptionsAt: 0
    };
    const HIGH_IMPACT = new Set(['high', 'burst', 'boundary']);

    function text(value, fallback = '—') {
        return value === undefined || value === null || value === '' ? fallback : String(value);
    }

    function elapsed(ms) {
        const seconds = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
        const minutes = Math.floor(seconds / 60);
        return minutes ? `${minutes} 分 ${seconds % 60} 秒` : `${seconds} 秒`;
    }

    async function api(path, body) {
        const response = await fetch(path, {
            method: body ? 'POST' : 'GET',
            headers: body ? { 'Content-Type': 'application/json' } : undefined,
            body: body ? JSON.stringify(body) : undefined,
            cache: 'no-store'
        });
        let data = null;
        try { data = await response.json(); } catch { /* text/empty */ }
        if (!response.ok || !data?.ok) {
            const error = new Error(data?.error || `HTTP ${response.status}`);
            error.status = response.status;
            error.code = data?.code || '';
            throw error;
        }
        return data;
    }

    function setError(message = '') {
        el('error').textContent = message;
    }

    function productionTargets() {
        return state.options?.prerequisites?.productionSocket?.targets || [];
    }

    function renderModes() {
        const prereq = state.options?.prerequisites || {};
        const capacity = prereq.productionSocket?.enabled === true;
        const verify = prereq.pressureSocket?.configured === true;
        const running = state.job?.status === 'running';
        const rendered = JSON.stringify({ capacity, verify, running, selected: state.targetMode });
        if (state.modesRendered === rendered) return;
        state.modesRendered = rendered;
        const modes = [
            { id: 'capacity', label: '正式容量測試', available: capacity },
            { id: 'verify', label: '測試安全驗證', available: verify }
        ];
        el('modeTabs').replaceChildren(...modes.map(mode => {
            const button = document.createElement('button');
            button.type = 'button';
            button.className = `pressure-mode${mode.id === state.targetMode ? ' selected' : ''}`;
            button.textContent = mode.label;
            button.disabled = running || !mode.available;
            button.setAttribute('role', 'tab');
            button.setAttribute('aria-selected', String(mode.id === state.targetMode));
            button.addEventListener('click', () => {
                if (button.disabled || mode.id === state.targetMode) return;
                state.targetMode = mode.id;
                state.capacityConfirmed = false;
                state.endpoint = mode.id === 'capacity' ? (productionTargets()[0] || '') : '';
                state.modesRendered = undefined;
                state.targetRendered = undefined;
                state.prereqRendered = undefined;
                render();
            });
            return button;
        }));
    }

    function selectedProfile() {
        return state.options?.profiles?.find(item => item.id === state.selected) || null;
    }

    function customLoadReady() {
        if (!state.customEnabled) return true;
        const rate = Number(state.customRate);
        const limit = Number(state.customLimitMode === 'duration' ? state.customDuration : state.customMessages);
        return Number.isFinite(rate) && rate >= 0 && Number.isFinite(limit) && limit > 0;
    }

    function enableCustomLoad() {
        const profile = selectedProfile();
        state.customEnabled = true;
        state.customRate = Number(profile?.rate) || 1;
        if (profile?.messages != null) {
            state.customLimitMode = 'messages';
            state.customMessages = profile.messages;
            state.customDuration = 60;
        } else {
            state.customLimitMode = 'duration';
            state.customDuration = profile?.duration ?? 60;
            state.customMessages = 100;
        }
    }

    function formatCount(value) {
        const number = Number(value);
        if (!Number.isFinite(number)) return '—';
        return Number.isInteger(number) ? String(number) : number.toFixed(1);
    }

    function customEstimateText() {
        const rate = Number(state.customRate);
        const per15 = rate > 0 ? rate * 15 : 0;
        if (state.customLimitMode === 'duration') {
            const seconds = Number(state.customDuration);
            if (!(rate > 0)) return `不限速，持續 ${formatCount(seconds)} 秒；總量依實際傳送速度而定`;
            return `預估 ${formatCount(seconds)} 秒共 ${formatCount(rate * seconds)} 則；每 15 秒約 ${formatCount(per15)} 則`;
        }
        const messages = Number(state.customMessages);
        if (!(rate > 0)) return `共 ${formatCount(messages)} 則；不限速，實際時間依傳送速度而定`;
        return `共 ${formatCount(messages)} 則；以 ${formatCount(rate)}/s 約需 ${formatCount(messages / rate)} 秒（每 15 秒約 ${formatCount(per15)} 則）`;
    }

    function renderCustomLoad(running) {
        const details = document.createElement('details');
        details.className = 'pressure-custom';
        details.open = state.customEnabled;
        const summary = document.createElement('summary');
        summary.textContent = '進階自訂負載';
        details.appendChild(summary);

        const enable = document.createElement('label');
        const enabled = document.createElement('input');
        enabled.type = 'checkbox';
        enabled.checked = state.customEnabled;
        enabled.disabled = running;
        enabled.addEventListener('change', () => {
            if (enabled.checked) enableCustomLoad();
            else state.customEnabled = false;
            state.targetRendered = undefined;
            render();
        });
        enable.append(enabled, document.createTextNode('啟用自訂（不使用 profile 的固定速率）'));
        details.appendChild(enable);

        const row = document.createElement('div');
        row.className = 'pressure-custom-row';
        const rateLabel = document.createElement('label');
        rateLabel.textContent = '速率（則/秒）';
        const rate = document.createElement('input');
        rate.type = 'number';
        rate.min = '0';
        rate.step = '0.1';
        rate.value = String(state.customRate);
        rate.disabled = running || !state.customEnabled;
        const estimate = document.createElement('div');
        estimate.className = 'pressure-custom-estimate';
        const updateEstimate = () => { estimate.textContent = customEstimateText(); };
        rate.addEventListener('input', () => {
            state.customRate = rate.value;
            updateEstimate();
            updateStartButton();
        });
        rateLabel.appendChild(rate);

        const mode = document.createElement('select');
        mode.disabled = running || !state.customEnabled;
        for (const [value, label] of [['duration', '持續秒數'], ['messages', '總筆數']]) {
            const option = document.createElement('option');
            option.value = value;
            option.textContent = label;
            option.selected = state.customLimitMode === value;
            mode.appendChild(option);
        }
        const limit = document.createElement('input');
        limit.type = 'number';
        limit.min = '1';
        limit.step = '1';
        limit.value = String(state.customLimitMode === 'duration' ? state.customDuration : state.customMessages);
        limit.disabled = running || !state.customEnabled;
        mode.addEventListener('change', () => {
            state.customLimitMode = mode.value;
            limit.value = String(state.customLimitMode === 'duration' ? state.customDuration : state.customMessages);
            updateEstimate();
            updateStartButton();
        });
        limit.addEventListener('input', () => {
            if (state.customLimitMode === 'duration') state.customDuration = limit.value;
            else state.customMessages = limit.value;
            updateEstimate();
            updateStartButton();
        });
        row.append(rateLabel, mode, limit);
        details.append(row, estimate);
        updateEstimate();
        return details;
    }

    function renderTarget() {
        const isCapacity = state.targetMode === 'capacity';
        const targets = productionTargets();
        const running = state.job?.status === 'running';
        const rendered = JSON.stringify({
            mode: state.targetMode, targets, running,
            customEnabled: state.customEnabled
        });
        if (state.targetRendered === rendered) return;
        state.targetRendered = rendered;
        if (!isCapacity) {
            const text = document.createElement('span');
            text.textContent = '目標：PRESSURE_SOCKET_API（由設定宣告）';
            el('targetConfig').replaceChildren(text);
            return;
        }
        const label = document.createElement('label');
        label.textContent = '正式目標';
        const select = document.createElement('select');
        select.disabled = running;
        for (const target of targets) {
            const option = document.createElement('option');
            option.value = target;
            option.textContent = target;
            option.selected = target === state.endpoint;
            select.appendChild(option);
        }
        const all = document.createElement('option');
        all.value = '*';
        all.textContent = '全部正式 Socket（進階）';
        all.selected = state.endpoint === '*';
        select.appendChild(all);
        select.addEventListener('change', () => { state.endpoint = select.value; updateStartButton(); });
        label.appendChild(select);

        const confirm = document.createElement('label');
        const checkbox = document.createElement('input');
        checkbox.type = 'checkbox';
        checkbox.checked = state.capacityConfirmed;
        checkbox.disabled = running;
        checkbox.addEventListener('change', () => { state.capacityConfirmed = checkbox.checked; updateStartButton(); });
        confirm.append(checkbox, document.createTextNode('我確認目前沒有要保護的正式流量'));
        el('targetConfig').replaceChildren(label, confirm, renderCustomLoad(running));
    }

    function renderPrerequisites() {
        const prereq = state.options?.prerequisites || {};
        const pressureSocket = prereq.pressureSocket || {};
        const production = prereq.productionSocket || {};
        // 狀態輪詢每 2 秒會呼叫 render()；前置條件沒變時不要重建 DOM。
        const rendered = JSON.stringify({
            mode: state.targetMode,
            tiktok: prereq.tiktok === true,
            configured: pressureSocket.configured === true,
            target: pressureSocket.target || '',
            reason: pressureSocket.reason || '',
            productionEnabled: production.enabled === true,
            productionTargets: production.targets || []
        });
        if (state.prereqRendered === rendered) return;
        state.prereqRendered = rendered;
        const isCapacity = state.targetMode === 'capacity';
        const socketLabel = isCapacity
            ? (production.enabled ? `正式 Socket（${production.targets?.length || 0} 個目標）` : '正式 Socket 未啟用')
            : (pressureSocket.configured
                ? `測試 Socket：${pressureSocket.target || '已設定'}`
                : (pressureSocket.reason === 'same-as-production'
                    ? '測試 Socket 與正式相同（已拒絕）'
                    : '未設定測試 Socket（不會使用正式 Socket）'));
        const items = [
            ['TikTok 子程序', prereq.tiktok === true],
            [socketLabel, isCapacity ? production.enabled === true : pressureSocket.configured === true]
        ];
        el('prereq').replaceChildren(...items.map(([label, ok]) => {
            const item = document.createElement('span');
            item.className = `pressure-prereq-item ${ok ? 'ok' : 'bad'}`;
            item.textContent = `${ok ? '✓' : '✕'} ${label}`;
            return item;
        }));
    }

    function renderProfiles() {
        const profiles = state.options?.profiles || [];
        if (!profiles.length) {
            el('profiles').replaceChildren();
            return;
        }
        const rendered = JSON.stringify({ selected: state.selected, profiles: profiles.map(profile => profile.id) });
        if (state.profilesRendered === rendered) return;
        state.profilesRendered = rendered;
        const fragment = document.createDocumentFragment();
        for (const profile of profiles) {
            const button = document.createElement('button');
            button.type = 'button';
            button.className = `pressure-profile${profile.id === state.selected ? ' selected' : ''}`;
            button.dataset.profile = profile.id;
            button.setAttribute('role', 'listitem');
            const title = document.createElement('strong');
            title.textContent = profile.label || profile.id;
            const description = document.createElement('span');
            description.textContent = profile.description || '';
            const detail = document.createElement('code');
            detail.textContent = `${profile.mode} · ${profile.dataset} · ${profile.rate === 0 ? '不限速' : `${profile.rate}/s`}`;
            button.append(title, description, detail);
            button.addEventListener('click', () => {
                if (state.job?.status === 'running') return;
                state.selected = profile.id;
                renderProfiles();
                loadPreview(profile.id).catch(error => setError(error.message));
            });
            fragment.append(button);
        }
        el('profiles').replaceChildren(fragment);
    }

    function renderPreview() {
        const preview = state.preview;
        // 狀態輪詢會呼叫 render()，但預覽內容沒變時不可重建 DOM，
        // 否則 `/pressure` 每 2 秒會閃動一次，使用者的捲動位置也會被重設。
        if (state.previewRendered === preview) return;
        state.previewRendered = preview;
        if (!preview) {
            el('previewSummary').textContent = '選擇 profile 後顯示固定素材與訊息樣本。';
            el('previewAssets').replaceChildren();
            el('previewSamples').replaceChildren();
            return;
        }
        el('previewSummary').textContent =
            `${preview.dataset} · ${preview.messageCount} 筆模板（依序循環，不是隨機挑選） · ${preview.mode}`;
        el('previewAssets').replaceChildren(...(preview.assets || []).map(asset => {
            const box = document.createElement('div');
            box.className = 'pressure-asset';
            const name = document.createElement('strong');
            name.textContent = asset.name;
            const path = document.createElement('small');
            path.textContent = asset.path || '';
            const url = document.createElement('small');
            url.textContent = asset.mediaUrl || '缺少素材';
            box.append(name, path, url);
            return box;
        }));
        el('previewSamples').replaceChildren(...(preview.samples || []).map(sample => {
            const row = document.createElement('div');
            row.className = 'pressure-sample';
            const meta = document.createElement('span');
            const refs = (sample.assets?.length ? sample.assets : [sample.asset]).filter(Boolean);
            meta.textContent = `[${sample.kind}] ${sample.user || '—'}${refs.length ? ` · ${refs.join(', ')}` : ''}${sample.padding ? ` · +${sample.padding} 字` : ''}`;
            const message = document.createElement('div');
            message.textContent = sample.message || '（無文字）';
            row.append(meta, message);
            return row;
        }));
    }

    function renderState() {
        const job = state.job;
        const dot = el('stateDot');
        dot.className = 'pressure-dot';
        if (!job) {
            el('stateTitle').textContent = '目前沒有壓力測試';
            el('stateDesc').textContent = '選擇 profile 後按開始。';
            dot.classList.add('ok');
            return;
        }
        const running = job.status === 'running';
        const failed = job.status === 'error';
        dot.classList.add(running ? 'running' : failed ? 'error' : 'ok');
        const target = job.targetMode === 'capacity'
            ? `容量 ${job.endpoint || '全部'}`
            : '安全驗證';
        if (running) {
            el('stateTitle').textContent = '壓力測試執行中';
            el('stateDesc').textContent = `${job.profile} · ${target} · ${elapsed(job.elapsedMs)}${job.stopping ? ' · 正在停止' : ''}`;
        } else if (failed) {
            el('stateTitle').textContent = '壓力測試失敗';
            el('stateDesc').textContent = job.error || `exit=${text(job.exitCode)}`;
        } else if (job.status === 'stopped') {
            el('stateTitle').textContent = '壓力測試已停止';
            el('stateDesc').textContent = `${job.profile} · ${job.mode} · ${elapsed(job.elapsedMs)}`;
        } else {
            el('stateTitle').textContent = '壓力測試完成';
            el('stateDesc').textContent = `${job.profile} · ${job.mode} · ${elapsed(job.elapsedMs)}`;
        }
    }

    function metric(label, value) {
        const box = document.createElement('div');
        box.className = 'pressure-metric';
        const name = document.createElement('span');
        name.textContent = label;
        const content = document.createElement('strong');
        content.textContent = text(value);
        box.append(name, content);
        return box;
    }

    function renderResult() {
        const job = state.job;
        const summary = job?.summary;
        const metrics = [];
        const add = (label, value) => metrics.push([label, value]);
        if (job) {
            add('Profile', job.profile);
            add('模式', job.targetMode === 'capacity' ? `容量：${job.endpoint || '全部'}` : '安全驗證');
            add('狀態', job.status);
            add('耗時', elapsed(job.elapsedMs));
        }
        if (summary) {
            add('送出筆數', summary.attempted);
            add('HTTP 成功', summary.httpOk);
            add('HTTP 錯誤', summary.httpErrors);
            add('實際速率', `${summary.actualRate || 0}/s`);
            const results = Object.entries(summary.results || {})
                .map(([key, value]) => `${key}:${value}`).join(', ');
            add('test-results', results || '—');
            add('無結果', summary.noResult);
            if (summary.warmup) {
                const failed = (summary.warmup.items || []).filter(item => item.ok === false).map(item => item.name);
                add('圖片暖機', `${summary.warmup.ready || 0}/${summary.warmup.attempted || 0}${failed.length ? ` · 失敗：${failed.join(', ')}` : ''}`);
            }
            if (summary.ttwSocket) {
                const socket = summary.ttwSocket;
                add('TTW Socket sent', socket.sent || 0);
                add('TTW queued / dropped', `${socket.queued || 0} / ${socket.dropped || 0}`);
                add('TTW 重連', socket.reconnects || 0);
            }
        }
        const metricsKey = JSON.stringify(metrics);
        if (state.metricsRendered !== metricsKey) {
            state.metricsRendered = metricsKey;
            el('metrics').replaceChildren(...metrics.map(([label, value]) => metric(label, value)));
        }

        const logs = job?.logs || [];
        const logText = logs.length ? logs.join('\n') : '尚無日誌。';
        const logEl = el('logs');
        const newJob = state.logsJobId !== job?.id;
        state.logsJobId = job?.id;
        if (logEl.textContent !== logText) {
            // 只有新 job 或使用者原本貼底時才自動捲動；往上查看時不要每 2 秒被拉回底部。
            const previousScroll = logEl.scrollTop;
            const atBottom = previousScroll + logEl.clientHeight >= logEl.scrollHeight - 8;
            logEl.textContent = logText;
            if (newJob || atBottom) logEl.scrollTop = logEl.scrollHeight;
            else logEl.scrollTop = previousScroll;
        }
        const hint = job
            ? (job.status === 'running' ? '執行中；停止會先停止送新訊息，再等待收尾。' : '結果保留在目前頁面；重新整理後仍可從狀態 API 讀取。')
            : '尚未執行壓力測試。';
        if (el('resultHint').textContent !== hint) el('resultHint').textContent = hint;
    }

    function updateStartButton() {
        const running = state.job?.status === 'running';
        const prereq = state.options?.prerequisites || {};
        const capacityReady = prereq.productionSocket?.enabled === true
            && (prereq.productionSocket?.targets || []).length > 0
            && state.capacityConfirmed === true
            && customLoadReady();
        const verifyReady = prereq.pressureSocket?.configured === true;
        const ready = prereq.tiktok === true
            && (state.targetMode === 'capacity' ? capacityReady : verifyReady);
        el('start').disabled = state.busy || running || !ready;
        el('start').textContent = state.targetMode === 'capacity' ? '開始容量測試' : '開始安全驗證';
        el('stop').disabled = state.busy || !running;
    }

    function render() {
        renderModes();
        renderTarget();
        renderPrerequisites();
        renderProfiles();
        renderPreview();
        renderState();
        renderResult();
        updateStartButton();
    }

    async function loadOptions() {
        const data = await api('/api/pressure/options');
        state.options = data;
        state.job = data.job || null;
        if (state.job?.profile) state.selected = state.job.profile;
        if (state.job?.targetMode) state.targetMode = state.job.targetMode;
        if (state.job?.endpoint) state.endpoint = state.job.endpoint;
        const production = data.prerequisites?.productionSocket;
        if (!state.endpoint && production?.targets?.length) state.endpoint = production.targets[0];
        if (state.targetMode === 'capacity' && production?.enabled !== true
            && data.prerequisites?.pressureSocket?.configured === true) {
            state.targetMode = 'verify';
        }
        state.lastOptionsAt = Date.now();
        render();
        if (state.preview?.profile !== state.selected) {
            await loadPreview(state.selected);
        }
    }

    async function loadPreview(profile) {
        const data = await api(`/api/pressure/preview?profile=${encodeURIComponent(profile)}`);
        state.preview = data.preview || null;
        renderPreview();
    }

    async function loadStatus() {
        const data = await api('/api/pressure/status');
        state.job = data.job || null;
        render();
        if (!state.job || state.job.status !== 'running') {
            // 子程序可能在頁面停留期間啟動或停止；定期刷新前置條件。
            if (Date.now() - state.lastOptionsAt > 5000) await loadOptions();
        }
    }

    async function start() {
        if (state.busy || state.job?.status === 'running') return;
        const profile = state.options?.profiles?.find(item => item.id === state.selected);
        if (!profile) return;
        if (HIGH_IMPACT.has(profile.id)) {
            const confirmed = window.confirm(
                `${profile.label} 會產生明顯負載，且可能先丟棄 TTW 佇列。\n\n確定開始 ${profile.label}？`
            );
            if (!confirmed) return;
        }
        state.busy = true;
        setError('');
        render();
        try {
            const body = {
                profile: state.selected,
                targetMode: state.targetMode,
                ...(state.targetMode === 'capacity'
                    ? { endpoint: state.endpoint || productionTargets()[0] || '', capacityConfirmed: state.capacityConfirmed }
                    : {}),
                ...(state.targetMode === 'capacity' && state.customEnabled
                    ? {
                        rate: Number(state.customRate),
                        ...(state.customLimitMode === 'duration'
                            ? { duration: Number(state.customDuration) }
                            : { messages: Number(state.customMessages) })
                    }
                    : {})
            };
            const data = await api('/api/pressure/start', body);
            state.job = data.job;
        } catch (error) {
            setError(error.status === 401 ? '需要主服務登入；請重新整理並登入。' : error.message);
        } finally {
            state.busy = false;
            render();
        }
    }

    async function stop() {
        if (state.busy || state.job?.status !== 'running') return;
        state.busy = true;
        setError('');
        render();
        try {
            const data = await api('/api/pressure/stop', {});
            state.job = data.job;
        } catch (error) {
            setError(error.message);
        } finally {
            state.busy = false;
            render();
        }
    }

    el('start').addEventListener('click', start);
    el('stop').addEventListener('click', stop);

    loadOptions().catch(error => setError(error.message));
    setInterval(() => {
        loadStatus().catch(error => setError(error.message));
    }, 1500);
})();
