const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { RuntimeState } = require('../ScriptLib/runtime/state.cjs');
const { serveRuntime, sendRuntimePage } = require('../RuntimeRoutes.cjs');

/** 假程序只記錄 stdin，不啟動直播或發送通知。 */
function child() {
    const proc = new EventEmitter();
    proc.pid = 123;
    proc.writes = [];
    proc.stdin = { write(data, callback) { proc.writes.push(data); callback(); } };
    return proc;
}

test('啟動、運行與優雅停止依實際程序事件更新', () => {
    let now = 1000;
    const state = new RuntimeState(() => now);
    assert.equal(state.snapshot().state, 'stopped');
    const proc = child();
    state.attach(proc, ['twitch']);
    assert.equal(state.snapshot().state, 'starting');
    proc.emit('spawn');
    now += 3000;
    assert.equal(state.snapshot().state, 'running');
    assert.equal(state.snapshot().uptimeMs, 3000);
    state.stop(proc);
    state.stop(proc);
    assert.deepEqual(proc.writes, ['EXIT\n']);
    now += 15000;
    assert.equal(state.snapshot().stopDelayed, true);
    proc.emit('exit', 0, null);
    assert.equal(state.snapshot().state, 'stopped');
    assert.equal(state.snapshot().pid, null);
});

test('執行中收發設定會更新狀態與 features', () => {
    const state = new RuntimeState();
    const proc = child();
    state.attach(proc, ['twitch']);
    proc.emit('spawn');
    state.data.features = { isSocket: false, isBark: true, isNtfy: false };
    state.setTransports({ socket: true, bark: false, ntfy: true, socketConnected: false });
    assert.equal(state.snapshot().transports.socket, true);
    assert.equal(state.snapshot().features.isSocket, true);
    assert.equal(state.snapshot().features.isBark, false);
    assert.equal(state.snapshot().transports.ntfy, true);
});

test('執行中加開平台會更新平台清單與個別狀態', () => {
    const state = new RuntimeState();
    const proc = child();
    state.attach(proc, ['twitch']);
    proc.emit('spawn');
    assert.deepEqual(state.snapshot().platforms, ['twitch']);
    state.addPlatform('tiktok');
    assert.deepEqual(state.snapshot().platforms, ['twitch', 'tiktok']);
    assert.equal(state.snapshot().platformStates.tiktok, 'starting');
    state.setPlatformState('tiktok', 'running');
    assert.equal(state.snapshot().platformStates.tiktok, 'running');
    state.setPlatformState('tiktok', 'failed', 'no credentials');
    assert.equal(state.snapshot().platformErrors.tiktok, 'no credentials');
    state.removePlatform('tiktok');
    assert.deepEqual(state.snapshot().platforms, ['twitch']);
    assert.equal(state.snapshot().platformStates.tiktok, undefined);
});

test('啟動失敗、异常退出及舊程序遲到事件不混淆', () => {
    const state = new RuntimeState();
    const first = child();
    state.attach(first);
    first.emit('error', { code: 'ENOENT' });
    assert.equal(state.snapshot().state, 'failed');
    const next = child();
    state.attach(next);
    next.emit('spawn');
    first.emit('exit', 1, null);
    assert.equal(state.snapshot().state, 'running');
    next.emit('exit', 1, null);
    assert.equal(state.snapshot().state, 'failed');
    assert.equal(state.snapshot().exitCode, 1);
});

test('停止寫入失敗不永久停在停止中；重複 close 已停止程序安全', () => {
    const state = new RuntimeState();
    state.stop(null);
    assert.equal(state.snapshot().state, 'stopped');
    const proc = child();
    proc.stdin.write = (data, callback) => callback({ code: 'EPIPE' });
    state.attach(proc);
    proc.emit('spawn');
    state.stop(proc);
    assert.equal(state.snapshot().state, 'running');
    assert.equal(state.snapshot().error, 'EPIPE');
});

test('共用頁不含倒數跳轉，API 回傳程序狀態且不接管舊 status 路由', async () => {
    const state = new RuntimeState();
    let status, body;
    const res = { writeHead(code) { status = code; }, end(data) { body = data; } };
    assert.equal(serveRuntime({ url: '/status', method: 'GET' }, res, state), false);
    assert.equal(serveRuntime({ url: '/api/runtime', method: 'GET' }, res, state), true);
    assert.equal(status, 200);
    assert.equal(JSON.parse(body).state, 'stopped');
    await new Promise(resolve => sendRuntimePage({
        writeHead(code) { status = code; }, end(html) { body = String(html); resolve(); }
    }));
    assert.equal(status, 200);
    assert.ok(body.includes("history.replaceState(null, '', '/runtime')"));
    assert.equal(body.includes('countdown'), false);
});

// 白名單驗證不能把任意 query、CLI 或錯誤型別傳入子程序。
test('視覺化啟動參數只接受白名單並忽略未啟用平台帳號', () => {
    const { startURL } = require('../ScriptLib/runtime/options.cjs');
    const url = startURL({ isTwitch: true, isSocket: true, twitchUser: ' tester ', user: 'unused' });
    assert.equal(url.searchParams.get('isTwitch'), '1');
    assert.equal(url.searchParams.get('twitchUser'), 'tester');
    assert.equal(url.searchParams.has('user'), false);
    for (const body of [null, [], {}, { isTK: '1' }, { isTK: true, user: '--socket' }, { isTK: true, token: 'secret' }]) {
        assert.throws(() => startURL(body), { code: 'INVALID_START_OPTIONS' });
    }
});

// 使用假啟動函數，不建立實際平台連線或通知。
test('JSON 啟動入口驗證方法、來源與重複啟動，回報即時狀態', async () => {
    const { Readable } = require('node:stream');
    const state = new RuntimeState();
    let calls = 0;
    const start = url => {
        if (calls) throw Object.assign(new Error('busy'), { status: 409, code: 'RUNTIME_BUSY' });
        calls++;
        assert.equal(url.searchParams.get('isSocket'), '1');
        state.attach(child(), ['twitch']); return state.snapshot();
    };
    function request(method, origin, body) {
        return new Promise(resolve => {
            const req = Readable.from([JSON.stringify(body)]);
            Object.assign(req, { url: '/api/runtime/start', method, headers: { host: 'localhost:3332', origin, 'content-type': 'application/json' } });
            serveRuntime(req, { writeHead(status) { this.status = status; }, end(data) { resolve({ status: this.status, data: data && JSON.parse(data) }); } }, state, start);
        });
    }
    assert.equal((await request('GET', 'http://localhost:3332', {})).status, 405);
    assert.equal((await request('POST', 'https://other.test', {})).status, 403);
    assert.equal((await request('POST', 'http://localhost:3332', {})).status, 400);
    const result = await request('POST', 'http://localhost:3332', { isTwitch: true, isSocket: true });
    assert.equal(result.status, 202); assert.equal(result.data.state, 'starting');
    assert.equal((await request('POST', 'http://localhost:3332', { isSocket: true })).status, 409);
    assert.equal(calls, 1);
});


test('執行中加開平台 API 驗證來源、方法與平台', async () => {
    const { Readable } = require('node:stream');
    const state = new RuntimeState();
    const added = [];
    const addPlatform = platform => {
        if (platform === 'twitch') throw Object.assign(new Error('already'), { status: 409, code: 'PLATFORM_ALREADY_RUNNING' });
        added.push(platform);
        state.addPlatform(platform);
        return { ok: true, platform, state: state.snapshot() };
    };
    function request(method, origin, body) {
        return new Promise(resolve => {
            const req = Readable.from([JSON.stringify(body)]);
            Object.assign(req, { url: '/api/runtime/platforms', method, headers: { host: 'localhost:3332', origin, 'content-type': 'application/json' } });
            serveRuntime(req, { writeHead(status) { this.status = status; }, end(data) { resolve({ status: this.status, data: data && JSON.parse(data) }); } }, state, null, addPlatform);
        });
    }
    assert.equal((await request('GET', 'http://localhost:3332', {})).status, 405);
    assert.equal((await request('POST', 'https://other.test', { platform: 'tiktok' })).status, 403);
    const result = await request('POST', 'http://localhost:3332', { platform: 'tiktok' });
    assert.equal(result.status, 202);
    assert.deepEqual(added, ['tiktok']);
    assert.equal(result.data.platform, 'tiktok');
    assert.equal((await request('POST', 'http://localhost:3332', { platform: 'twitch' })).status, 409);
});

test('執行中診斷 API 驗證來源、命令與回傳結果', async () => {
    const { Readable } = require('node:stream');
    const state = new RuntimeState();
    const commands = [];
    const diagnose = async command => {
        commands.push(command);
        return { connected: true, command };
    };
    function request(method, origin, body) {
        return new Promise(resolve => {
            const req = Readable.from([JSON.stringify(body)]);
            Object.assign(req, { url: '/api/runtime/diagnostics', method, headers: { host: 'localhost:3332', origin, 'content-type': 'application/json' } });
            serveRuntime(req, { writeHead(status) { this.status = status; }, end(data) { resolve({ status: this.status, data: data && JSON.parse(data) }); } }, state, null, null, null, diagnose);
        });
    }
    assert.equal((await request('GET', 'http://localhost:3332', { command: 'snapshot' })).status, 405);
    assert.equal((await request('POST', 'https://other.test', { command: 'snapshot' })).status, 403);
    const result = await request('POST', 'http://localhost:3332', { command: 'snapshot' });
    assert.equal(result.status, 200);
    assert.deepEqual(result.data.result, { connected: true, command: 'snapshot' });
    assert.deepEqual(commands, ['snapshot']);
    assert.equal((await request('POST', 'http://localhost:3332', {})).status, 400);
});

test('執行中收發 API 驗證來源、方法與布林值', async () => {
    const { Readable } = require('node:stream');
    const state = new RuntimeState();
    const updated = [];
    const setTransports = body => {
        if (!Object.keys(body).length) throw Object.assign(new Error('empty'), { status: 400, code: 'INVALID_TRANSPORTS' });
        updated.push(body);
        state.setTransports(body);
        return { ok: true, transports: state.snapshot().transports };
    };
    function request(method, origin, body) {
        return new Promise(resolve => {
            const req = Readable.from([JSON.stringify(body)]);
            Object.assign(req, { url: '/api/runtime/transports', method, headers: { host: 'localhost:3332', origin, 'content-type': 'application/json' } });
            serveRuntime(req, { writeHead(status) { this.status = status; }, end(data) { resolve({ status: this.status, data: data && JSON.parse(data) }); } }, state, null, null, setTransports);
        });
    }
    assert.equal((await request('GET', 'http://localhost:3332', {})).status, 405);
    assert.equal((await request('POST', 'https://other.test', { socket: true })).status, 403);
    const result = await request('POST', 'http://localhost:3332', { ntfy: true });
    assert.equal(result.status, 202);
    assert.deepEqual(updated, [{ ntfy: true }]);
    assert.equal((await request('POST', 'http://localhost:3332', {})).status, 400);
});

test('子程序統計以摘要記錄，完整快照仍更新快取且分段輸出不遺失', () => {
    const fs = require('node:fs');
    const vm = require('node:vm');
    const source = fs.readFileSync(require.resolve('../Server.js'), 'utf8');
    const start = source.indexOf("        tiktokProcess.stdout.on('data'");
    const end = source.indexOf("        tiktokProcess.stderr.on('data'", start);
    assert.ok(start >= 0 && end > start);
    const logs = [], merged = [];
    const stdout = new EventEmitter();
    const context = {tiktokProcess:{stdout},stdoutBuffer:'',cacheKeywordDataTop:[],cacheKeywordDataAll:[],
        cacheAutoClipStats:{}, messageFilter:{mergeStats:data=>merged.push(data)}, pushLog:(...args)=>logs.push(args.join(' ')),
        childOutput: require('../ScriptLib/logs/child-output.cjs').createChildOutputAccumulator()};
    vm.runInNewContext(source.slice(start,end),context);
    const rows = Array.from({length:1000},(_,i)=>({message:'PRIVATE_MESSAGE_'+i,count:20,recent:[{user:'PRIVATE_USER'}]}));
    const payload = JSON.stringify({type:'all',data:rows})+'\n';
    stdout.emit('data',Buffer.from('⏹️ direct signer 已關閉\n'+payload.slice(0,700)));
    stdout.emit('data',Buffer.from(payload.slice(700)+'✅ 優雅退出完成\n'));
    assert.equal(context.cacheKeywordDataAll.length,1000);
    assert.equal(merged[0],context.cacheKeywordDataAll);
    assert.equal(logs.length,3);
    assert.ok(logs[1].includes('完整快照，1000 種留言'));
    assert.ok(logs.join('').length<200);
    assert.ok(!logs.join('').includes('PRIVATE_'));
    stdout.emit('data',Buffer.from(JSON.stringify({type:'top10',data:rows.slice(0,10)})+'\n'));
    assert.equal(context.cacheKeywordDataTop.length,10);
    assert.equal(merged.length,1);
    stdout.emit('data',Buffer.from('{"type":"all","data":null}\n'));
    assert.equal(context.cacheKeywordDataAll.length,1000);
    assert.ok(logs.at(-1).includes('格式錯誤'));
    stdout.emit('data',Buffer.from('{"type":"NOTICE","message":"diagnostic"}\n'));
    assert.ok(logs.at(-1).includes('diagnostic'));
});


test('/chat metrics 由主服務記錄，不進聊天過濾、轉送或關鍵字統計', () => {
    const fs=require('node:fs'), vm=require('node:vm');
    const source=fs.readFileSync(require.resolve('../Server.js'),'utf8');
    const start=source.indexOf("        let body = '';", source.indexOf("req.url === '/chat'"));
    const end=source.indexOf("    // /close",start);
    const code=source.slice(start,source.lastIndexOf('    }',end));
    for(const running of [false,true]) {
        const req=new EventEmitter(),logs=[],records=[];
        let status, response;
        const forbidden=()=>{throw Error('metrics entered chat path');};
        const context={req,res:{writeHead:n=>status=n,end:v=>response=v},pushLog:(...v)=>logs.push(v.join(' ')),
            console:{error:forbidden},messageFilter:{normalizeSource:()=>({platform:'TikTok',transport:'userscript'})},
            require:()=>({traffic:{record:data=>{records.push(data);return true;}}}),
            tiktokProcess:running?{}:null,sendToTikTok:forbidden,processFilter:forbidden,recordMessageStat:forbidden};
        vm.runInNewContext(code,context);
        req.emit('data',Buffer.from(JSON.stringify({type:'metrics',platform:'TikTok',diamonds:6})));
        req.emit('end');
        assert.equal(status,200);assert.equal(response,'OK');assert.equal(records.length,1);
        assert.equal(records[0].diamonds,6);assert.equal(logs.length,1);
        assert.ok(logs[0].includes('[METRICS]'));assert.ok(!logs[0].includes('undefined'));
    }
});
