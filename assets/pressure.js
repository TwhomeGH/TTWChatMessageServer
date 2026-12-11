/** ReplyKit 壓力測試頁：只有開始／停止，狀態由 /api/pressure/status 取得。 */
(function () {
    'use strict';

    const el = id => document.getElementById(id);
    const state = {
        options: null,
        selected: 'baseline',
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

    function renderPrerequisites() {
        const prereq = state.options?.prerequisites || {};
        const items = [
            ['TikTok 子程序', prereq.tiktok === true],
            ['Socket 已設定', prereq.socketConfigured === true],
            ['MediaCache', Boolean(prereq.mediaBaseUrl)]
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
            });
            fragment.append(button);
        }
        el('profiles').replaceChildren(fragment);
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
        if (running) {
            el('stateTitle').textContent = '壓力測試執行中';
            el('stateDesc').textContent = `${job.profile} · ${job.mode} · ${elapsed(job.elapsedMs)}${job.stopping ? ' · 正在停止' : ''}`;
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
        if (job) {
            metrics.push(metric('Profile', job.profile));
            metrics.push(metric('模式', job.mode));
            metrics.push(metric('狀態', job.status));
            metrics.push(metric('耗時', elapsed(job.elapsedMs)));
        }
        if (summary) {
            metrics.push(metric('送出筆數', summary.attempted));
            metrics.push(metric('HTTP 成功', summary.httpOk));
            metrics.push(metric('HTTP 錯誤', summary.httpErrors));
            metrics.push(metric('實際速率', `${summary.actualRate || 0}/s`));
            const results = Object.entries(summary.results || {})
                .map(([key, value]) => `${key}:${value}`).join(', ');
            metrics.push(metric('test-results', results || '—'));
            metrics.push(metric('無結果', summary.noResult));
            if (summary.ttwSocket) {
                const socket = summary.ttwSocket;
                metrics.push(metric('TTW Socket sent', socket.sent || 0));
                metrics.push(metric('TTW queued / dropped', `${socket.queued || 0} / ${socket.dropped || 0}`));
                metrics.push(metric('TTW 重連', socket.reconnects || 0));
            }
        }
        el('metrics').replaceChildren(...metrics);
        const logs = job?.logs || [];
        el('logs').textContent = logs.length ? logs.join('\n') : '尚無日誌。';
        el('logs').scrollTop = el('logs').scrollHeight;
        el('resultHint').textContent = job
            ? (job.status === 'running' ? '執行中；停止會先停止送新訊息，再等待收尾。' : '結果保留在目前頁面；重新整理後仍可從狀態 API 讀取。')
            : '尚未執行壓力測試。';
    }

    function render() {
        renderPrerequisites();
        renderProfiles();
        renderState();
        renderResult();
        const running = state.job?.status === 'running';
        const ready = state.options?.prerequisites?.tiktok === true;
        el('start').disabled = state.busy || running || !ready;
        el('stop').disabled = state.busy || !running;
    }

    async function loadOptions() {
        const data = await api('/api/pressure/options');
        state.options = data;
        state.job = data.job || null;
        if (state.job?.profile) state.selected = state.job.profile;
        state.lastOptionsAt = Date.now();
        render();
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
            const data = await api('/api/pressure/start', { profile: state.selected });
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
