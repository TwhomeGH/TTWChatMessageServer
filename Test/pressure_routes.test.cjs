/** /pressure 頁與 API：登入、前置檢查、單一 job、開始／停止與摘要。 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { createPressureRoutes } = require('../PressureRoutes.cjs');

function request(serve, { url, method = 'GET', body = null, headers = {}, authorized = true, socket = {} } = {}) {
    return new Promise(resolve => {
        const req = new EventEmitter();
        req.url = url;
        req.method = method;
        req.headers = headers;
        req.socket = socket;
        const res = {
            status: 0,
            headers: {},
            body: '',
            writeHead(status, headers = {}) { this.status = status; this.headers = headers; },
            end(body = '') { this.body = String(body); resolve(this); }
        };
        serve(req, res, authorized);
        if (method === 'POST') {
            setImmediate(() => {
                if (body !== null) req.emit('data', Buffer.from(JSON.stringify(body)));
                req.emit('end');
            });
        }
    });
}

function fakeChild() {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.stdin = { written: [], write(value) { this.written.push(value); } };
    child.killed = false;
    child.kill = () => { child.killed = true; };
    return child;
}

function routes() {
    const spawns = [];
    const children = [];
    const pressure = createPressureRoutes({
        hasChild: () => true,
        pressureSocket: () => ({ configured: true, target: '192.168.0.159:9323', reason: '' }),
        productionSocket: () => ({ enabled: true, configured: true, targets: ['192.168.0.159:9322'] }),
        mediaBaseUrl: () => 'http://192.168.0.102:3332',
        spawnProcess: (command, args, options) => {
            const child = fakeChild();
            children.push(child);
            spawns.push({ command, args, options });
            return child;
        }
    });
    return { pressure, spawns, children };
}

test('/pressure 未登入顯示登入頁並帶回跳；API 未登入回 401', async () => {
    const { pressure } = routes();
    const page = await request(pressure.serve, { url: '/pressure', authorized: false });
    assert.equal(page.status, 200);
    assert.match(page.body, /REDIRECT_AFTER_LOGIN = "\/pressure"/);
    const api = await request(pressure.serve, { url: '/api/pressure/options', authorized: false });
    assert.equal(api.status, 401);
});

test('options 回傳 profiles、資料集、上限與前置條件', async () => {
    const { pressure } = routes();
    const response = await request(pressure.serve, { url: '/api/pressure/options' });
    assert.equal(response.status, 200);
    const data = JSON.parse(response.body);
    assert.equal(data.ok, true);
    assert.ok(data.profiles.some(profile => profile.id === 'baseline'));
    assert.equal(data.prerequisites.tiktok, true);
    assert.equal(data.prerequisites.pressureSocket.configured, true);
    assert.deepEqual(data.prerequisites.productionSocket.targets, ['192.168.0.159:9322']);
    assert.equal(data.limits.maxRate > 0, true);
});

test('沒有獨立 PRESSURE_SOCKET_API 時拒絕啟動', async () => {
    const pressure = createPressureRoutes({
        hasChild: () => true,
        pressureSocket: () => ({ configured: false, target: '', reason: 'missing' })
    });
    const response = await request(pressure.serve, {
        url: '/api/pressure/start', method: 'POST',
        headers: { origin: 'http://localhost', host: 'localhost' },
        body: { profile: 'baseline' }
    });
    assert.equal(response.status, 409);
    const data = JSON.parse(response.body);
    assert.equal(data.code, 'PRESSURE_SOCKET_REQUIRED');
});

test('容量模式需要確認與合法 endpoint；verify 需要測試 Socket', async () => {
    const { pressure, spawns } = routes();
    const headers = { origin: 'http://localhost', host: 'localhost' };
    const noConfirm = await request(pressure.serve, {
        url: '/api/pressure/start', method: 'POST', headers,
        body: { profile: 'baseline', targetMode: 'capacity', endpoint: '192.168.0.159:9322' }
    });
    assert.equal(noConfirm.status, 400);
    assert.equal(JSON.parse(noConfirm.body).code, 'CAPACITY_CONFIRM_REQUIRED');

    const badEndpoint = await request(pressure.serve, {
        url: '/api/pressure/start', method: 'POST', headers,
        body: { profile: 'baseline', targetMode: 'capacity', endpoint: '10.0.0.1:9322', capacityConfirmed: true }
    });
    assert.equal(badEndpoint.status, 400);

    const started = await request(pressure.serve, {
        url: '/api/pressure/start', method: 'POST', headers,
        body: {
            profile: 'baseline', targetMode: 'capacity', endpoint: '192.168.0.159:9322',
            capacityConfirmed: true, rate: 5, duration: 10
        }
    });
    assert.equal(started.status, 202);
    assert.equal(spawns[0].args.includes('--target-mode'), true);
    assert.equal(spawns[0].args.includes('capacity'), true);
    assert.equal(spawns[0].args.includes('--endpoint'), true);
    assert.equal(spawns[0].args[spawns[0].args.indexOf('--rate') + 1], '5');
    assert.equal(spawns[0].args[spawns[0].args.indexOf('--duration') + 1], '10');
});

test('preview 顯示固定素材與訊息樣本，不是隨機挑選', async () => {
    const { pressure } = routes();
    const response = await request(pressure.serve, { url: '/api/pressure/preview?profile=sustained' });
    assert.equal(response.status, 200);
    const { preview } = JSON.parse(response.body);
    assert.equal(preview.profile, 'sustained');
    assert.ok(preview.messageCount > 0);
    assert.ok(preview.samples.length > 0);
    assert.ok(preview.assets.length > 0);
    assert.ok(preview.assets.every(asset => asset.mediaUrl.startsWith('http://192.168.0.102:3332/media/')));

    const ad = JSON.parse((await request(pressure.serve, { url: '/api/pressure/preview?profile=ad' })).body).preview;
    assert.match(ad.samples[0].message, /贊助訊息/);
    assert.equal(ad.samples[0].kind, 'ad');

    const burst = JSON.parse((await request(pressure.serve, { url: '/api/pressure/preview?profile=burst' })).body).preview;
    assert.equal(burst.samples.some(sample => sample.kind === 'ad'), false);
});

test('啟動會 spawn CLI、帶入 profile 與登入 token，完成後回傳 JSON 摘要', async () => {
    const { pressure, spawns, children } = routes();
    const response = await request(pressure.serve, {
        url: '/api/pressure/start', method: 'POST', headers: {
            origin: 'http://localhost', host: 'localhost', cookie: 'authToken=abc'
        }, body: { profile: 'baseline' }
    });
    assert.equal(response.status, 202);
    assert.equal(spawns.length, 1);
    assert.ok(spawns[0].args.includes('--profile'));
    assert.ok(spawns[0].args.includes('baseline'));
    assert.ok(spawns[0].args.includes('--json'));
    assert.equal(spawns[0].options.env.TTW_AUTH_TOKEN, 'abc');

    const running = JSON.parse((await request(pressure.serve, { url: '/api/pressure/status' })).body);
    assert.equal(running.job.status, 'running');
    assert.equal(running.job.profile, 'baseline');

    const child = children[0];
    child.stdout.emit('data', Buffer.from(JSON.stringify({ attempted: 3, httpOk: 3, results: { sent: 3 } })));
    child.emit('close', 0, null);
    const done = JSON.parse((await request(pressure.serve, { url: '/api/pressure/status' })).body);
    assert.equal(done.job.status, 'done');
    assert.equal(done.job.summary.attempted, 3);
});

test('執行中拒絕第二個 job；停止會寫入 stop 並在 close 後標記 stopped', async () => {
    const { pressure, children } = routes();
    const headers = { origin: 'http://localhost', host: 'localhost' };
    assert.equal((await request(pressure.serve, {
        url: '/api/pressure/start', method: 'POST', headers, body: { profile: 'baseline' }
    })).status, 202);
    assert.equal((await request(pressure.serve, {
        url: '/api/pressure/start', method: 'POST', headers, body: { profile: 'baseline' }
    })).status, 409);

    const stopped = await request(pressure.serve, {
        url: '/api/pressure/stop', method: 'POST', headers
    });
    assert.equal(stopped.status, 202);
    assert.equal(children[0].stdin.written.includes('stop\n'), true);
    children[0].emit('close', 0, null);
    const status = JSON.parse((await request(pressure.serve, { url: '/api/pressure/status' })).body);
    assert.equal(status.job.status, 'stopped');
});

test('拒絕未知 profile、越界 rate、任意資料集與跨 Origin 請求', async () => {
    const { pressure } = routes();
    const headers = { origin: 'http://localhost', host: 'localhost' };
    const cases = [
        { profile: 'unknown' },
        { profile: 'baseline', rate: 9999 },
        { profile: 'baseline', dataset: '../secret.jsonl' }
    ];
    for (const body of cases) {
        const response = await request(pressure.serve, {
            url: '/api/pressure/start', method: 'POST', headers, body
        });
        assert.equal(response.status, 400, JSON.stringify(body));
    }
    const crossOrigin = await request(pressure.serve, {
        url: '/api/pressure/start', method: 'POST',
        headers: { origin: 'https://evil.test', host: 'localhost' }, body: { profile: 'baseline' }
    });
    assert.equal(crossOrigin.status, 403);
});
