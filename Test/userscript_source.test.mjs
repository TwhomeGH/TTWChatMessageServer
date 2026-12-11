import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

/** 擷取兩個函數邊界間的程式；可注入不同換行來源來驗證跨平台行為。 */
function contextFor(file, start, end, source = fs.readFileSync(new URL('../UserScript/' + file, import.meta.url), 'utf8')) {
    const sent = [];
    const ctx = vm.createContext({ HTTP_HOST: 'localhost', HTTP_PORT: 3332, FailCount: 0, MaxFail: 5,
        sentIds: new Set(), sentNodes: new WeakSet(), console: { log() {}, error() {} },
        // 目標直播間鎖定與轉送提示是 sendSocketMessage 的外掛依賴，這裡 stub 掉以驗證 payload 本身。
        canSend: () => true, logBlocked() {}, flashSent() {}, sentKind: () => '聊天', log() {},
        // YouTube send() 會先檢查目標聊天室；payload 測試只驗證內容，因此注入通過的鎖定。
        isTargetChat: () => true,
        // 主播歸屬：TikTokChat 由頁面 handle 取得，liveCenter／YouTube 由使用者設定取得。
        currentHandle: () => 'target_handle', broadcasterId: () => 'anchor_id',
        state: { enabled: true, broadcaster: 'yt_channel' }, SERVER_URL: 'http://localhost',
        ttwEndpoint: () => 'http://localhost',
        GM_xmlhttpRequest: request => sent.push(JSON.parse(request.data)) });
    const a = source.indexOf(start), b = source.indexOf(end, a);
    assert.ok(a >= 0, file + ': 找不到起始標記 ' + start);
    assert.ok(b > a, file + ': 找不到結束標記 ' + end);
    vm.runInContext(source.slice(a, b), ctx);
    return { ctx, sent };
}
test('TikTok and Live Center bridges preserve real metadata and identify their pipe', () => {
    for (const [file, end] of [['TikTokChat.user.js', '// 監控 DOM 新增元素'], ['liveCenter.user.js', 'function handleChatMessage(']]) {
        const { ctx, sent } = contextFor(file, 'function sendSocketMessage(', end);
        ctx.sendSocketMessage('user', 'hello', '', '', true, 10, [], { msgId: '123', sentAt: null });
        assert.equal(sent[0].platform, 'TikTok'); assert.equal(sent[0].transport, 'userscript');
        assert.equal(sent[0].msgId, '123'); assert.equal(sent[0].sentAt, null);
        assert.equal(sent[0].useTTS, true);

        ctx.sendSocketMessage('joined-user', '來了', '', '', false, 10, [], { msgId: '124', sentAt: null });
        assert.equal(sent[1].isMain, false);
        assert.equal(sent[1].useTTS, false);
        if (file === 'TikTokChat.user.js') assert.equal(sent[0].broadcasterId, 'target_handle');
        if (file === 'liveCenter.user.js') {
            assert.equal(sent[0].audienceKind, 'top-fans');
            assert.equal(sent[0].broadcasterId, 'anchor_id');
        }
    }
});
test('所有轉接腳本都提供主服務位址設定入口', () => {
    for (const file of ['TikTokChat.user.js', 'liveCenter.user.js', 'restream-monitor.user.js',
        'ws-relay.user.js', 'youtube-chat-userscript.user.js', 'TestCenter.user.js']) {
        const source = fs.readFileSync(new URL('../UserScript/' + file, import.meta.url), 'utf8');
        assert.match(source, /ttw-main-endpoint/, file);
        assert.match(source, /GM_registerMenuCommand/, file);
        assert.match(source, /@connect\s+\*/, file);
    }
});

test('userscript 主服務位址正規化與拒絕不安全格式', () => {
    const source = fs.readFileSync(new URL('../UserScript/liveCenter.user.js', import.meta.url), 'utf8');
    const start = source.indexOf('function normalizeEndpoint');
    const end = source.indexOf('\n    }', start) + '\n    }'.length;
    assert.ok(start >= 0 && end > start);
    const ctx = vm.createContext({ URL });
    vm.runInContext(source.slice(start, end), ctx);
    assert.equal(ctx.normalizeEndpoint('127.0.0.1:3332'), 'http://127.0.0.1:3332');
    assert.equal(ctx.normalizeEndpoint(' http://192.168.0.102:3332/ '), 'http://192.168.0.102:3332');
    assert.equal(ctx.normalizeEndpoint('https://example.test/ttw/'), 'https://example.test/ttw');
    for (const value of ['', 'ftp://127.0.0.1', 'http://user:pass@127.0.0.1:3332', 'http://127.0.0.1:3332/?x=1', 'http://127.0.0.1:3332/#x', 'not a url']) {
        assert.equal(ctx.normalizeEndpoint(value), null, value);
    }
});

test('liveCenter 主播帳號有無 @ 或前後空白都能正規化', () => {
    const source = fs.readFileSync(new URL('../UserScript/liveCenter.user.js', import.meta.url), 'utf8');
    const start = source.indexOf('function normalizeBroadcaster');
    const end = source.indexOf('\n    }', start) + '\n    }'.length;
    assert.ok(start >= 0 && end > start);
    const ctx = vm.createContext({});
    vm.runInContext(source.slice(start, end), ctx);
    assert.equal(ctx.normalizeBroadcaster('@Handle'), 'handle');
    assert.equal(ctx.normalizeBroadcaster('  @Handle  '), 'handle');
    assert.equal(ctx.normalizeBroadcaster('Handle'), 'handle');
    assert.equal(ctx.normalizeBroadcaster(''), '');
});

test('YouTube userscript 保留 UC 頻道 ID 大小寫，handle 才轉小寫', () => {
    const source = fs.readFileSync(new URL('../UserScript/youtube-chat-userscript.user.js', import.meta.url), 'utf8');
    const start = source.indexOf('function normalizeBroadcaster');
    const end = source.indexOf('\n    }', start) + '\n    }'.length;
    assert.ok(start >= 0 && end > start);
    const ctx = vm.createContext({});
    vm.runInContext(source.slice(start, end), ctx);
    assert.equal(ctx.normalizeBroadcaster('UCAbCdEfGhIjKlMnOpQrStUv'), 'UCAbCdEfGhIjKlMnOpQrStUv');
    assert.equal(ctx.normalizeBroadcaster('@Handle'), 'handle');
    assert.equal(ctx.normalizeBroadcaster('  UCAbCdEfGhIjKlMnOpQrStUv  '), 'UCAbCdEfGhIjKlMnOpQrStUv');
    assert.equal(ctx.normalizeBroadcaster(''), '');
});

test('YouTube userscript 能從 popout 與 Studio 路徑讀出影片 ID', () => {
    const source = fs.readFileSync(new URL('../UserScript/youtube-chat-userscript.user.js', import.meta.url), 'utf8');
    const start = source.indexOf('function videoIdFromUrl');
    const end = source.indexOf('\n    }', start) + '\n    }'.length;
    assert.ok(start >= 0 && end > start);
    const ctx = vm.createContext({ location: { href: 'https://studio.youtube.com/' }, URL });
    vm.runInContext(source.slice(start, end), ctx);
    assert.equal(ctx.videoIdFromUrl('https://studio.youtube.com/live_chat?is_popout=1&v=o2rjGLKx-ec'), 'o2rjGLKx-ec');
    assert.equal(ctx.videoIdFromUrl('https://studio.youtube.com/video/o2rjGLKx-ec/livestreaming'), 'o2rjGLKx-ec');
    assert.equal(ctx.videoIdFromUrl('https://www.youtube.com/live/o2rjGLKx-ec'), 'o2rjGLKx-ec');
    assert.equal(ctx.videoIdFromUrl('https://studio.youtube.com/'), '');
});

test('YouTube userscript 只對已鎖定的影片目標送出', () => {
    const source = fs.readFileSync(new URL('../UserScript/youtube-chat-userscript.user.js', import.meta.url), 'utf8');
    const start = source.indexOf('function isTargetChat');
    const end = source.indexOf('\n    }', start) + '\n    }'.length;
    assert.ok(start >= 0 && end > start);
    const ctx = vm.createContext({});
    vm.runInContext(source.slice(start, end), ctx);
    assert.equal(ctx.isTargetChat('v1', 'v1'), true);
    assert.equal(ctx.isTargetChat('v1', 'v2'), false);
    assert.equal(ctx.isTargetChat('', 'v1'), false);
    assert.equal(ctx.isTargetChat('v1', ''), false);
});

test('YouTube bridge attaches the configured broadcaster to the payload', () => {
    const { ctx, sent } = contextFor('youtube-chat-userscript.user.js', 'function send(data)', '// ─────');
    ctx.send({ type: 'StreamMessage', platform: 'Youtube', transport: 'userscript', user: 'u', message: 'm' });
    assert.equal(sent[0].broadcasterId, 'yt_channel');
});

test('YouTube bridge preserves DOM ID without fabricating a platform timestamp', () => {
    const { ctx } = contextFor('youtube-chat-userscript.user.js', 'function extractMsg(', 'function send(');
    const el = { getAttribute: name => name === 'id' ? 'youtube-id' : null,
        querySelector: selector => selector.startsWith('#message') ? { textContent: 'hello' } :
            selector.startsWith('#author') ? { textContent: 'user' } : null };
    const event = ctx.extractMsg(el);
    assert.equal(event.platform, 'Youtube'); assert.equal(event.transport, 'userscript');
    assert.equal(event.msgId, 'youtube-id'); assert.equal(event.sentAt, null);
    assert.equal(ctx.extractMsg(el), null);
});
test('manual test button explicitly marks synthetic traffic', () => {
    const { ctx, sent } = contextFor('TestCenter.user.js', 'function sendTestMessage()', 'function createTestButton()');
    ctx.sendTestMessage();
    assert.equal(sent[0].isTest, true); assert.equal(sent[0].transport, 'userscript');
    assert.deepEqual(sent[0].testDispatch, { socket: true, notify: false });
});

test('TikTok 轉接只在目標直播間發送（安全預設：沒填目標就不送）', () => {
    const source = fs.readFileSync(new URL('../UserScript/TikTokChat.user.js', import.meta.url), 'utf8');
    const a = source.indexOf('const TARGET_KEY');
    const b = source.indexOf('// 被擋下時只印一次');
    assert.ok(a >= 0 && b > a, '找不到目標直播間鎖定的程式區塊');

    /** 用指定的設定與網址跑一次鎖定邏輯（const 宣告不能重複，所以每次都要新 context）。 */
    const canSend = (saved, pathname) => {
        const ctx = vm.createContext({
            localStorage: { getItem: () => JSON.stringify(saved), setItem() {} },
            location: { pathname },
            console: { log() {}, error() {} }
        });
        vm.runInContext(source.slice(a, b), ctx);
        return ctx.canSend();
    };

    assert.equal(canSend({ enabled: true, handle: 'a0936931' }, '/@a0936931/live'), true);
    assert.equal(canSend({ enabled: true, handle: 'a0936931' }, '/@someoneelse/live'), false);
    assert.equal(canSend({ enabled: true, handle: 'a0936931' }, '/foryou'), false);
    assert.equal(canSend({ enabled: true, handle: '' }, '/@a0936931/live'), false);
    assert.equal(canSend({ enabled: false, handle: 'a0936931' }, '/@a0936931/live'), false);
    // 大小寫不敏感、且 @ 可省略
    assert.equal(canSend({ enabled: true, handle: '@A0936931' }, '/@a0936931/live'), true);
});

test('TikTokChat 排除 /coin 頁面，且面板可拖曳', () => {
    const source = fs.readFileSync(new URL('../UserScript/TikTokChat.user.js', import.meta.url), 'utf8');
    assert.match(source, /@exclude\s+\*:\/\/www\.tiktok\.com\/coin\*/);
    assert.match(source, /function isCoinPage\(/);
    assert.match(source, /function syncPanelVisibility\(/);
    assert.match(source, /PANEL_POS_KEY/);
    assert.match(source, /pointerdown/);
    assert.match(source, /pointermove/);
    assert.match(source, /pointerup/);
    assert.match(source, /panel\.hidden = isCoinPage\(\)/);

    const a = source.indexOf('function isCoinPage(');
    const b = source.indexOf('/** 目前頁面的直播間帳號', a);
    const ctx = vm.createContext({ location: { pathname: '/coin/' } });
    vm.runInContext(source.slice(a, b), ctx);
    assert.equal(ctx.isCoinPage(), true);
    ctx.location.pathname = '/coin/order';
    assert.equal(ctx.isCoinPage(), true);
    ctx.location.pathname = '/@someone/live';
    assert.equal(ctx.isCoinPage(), false);
    ctx.location.pathname = '/coin-foo';
    assert.equal(ctx.isCoinPage(), false);
});

test('TikTokChat 只在目標直播頁且可見時掛 observer，離開就拆除', () => {
    const source = fs.readFileSync(new URL('../UserScript/TikTokChat.user.js', import.meta.url), 'utf8');
    assert.match(source, /@version\s+2\.15/);
    assert.match(source, /function startMonitoring\(/);
    assert.match(source, /function stopMonitoring\(/);
    assert.match(source, /function syncMonitoring\(/);
    assert.match(source, /monitorObservers/);
    assert.match(source, /addEventListener\('visibilitychange'/);
    assert.doesNotMatch(source, /const viewers = getViewerCount\(\);\s*console\.log\('觀眾人數:'/);
});

test('liveCenter 回到前景時跳過背景補齊的舊訊息', () => {
    const source = fs.readFileSync(new URL('../UserScript/liveCenter.user.js', import.meta.url), 'utf8');
    assert.match(source, /@version\s+1\.21/);
    assert.match(source, /function markExistingChatMessages\(/);
    assert.match(source, /function beginHydration\(/);
    assert.match(source, /document\.visibilityState !== 'visible'/);
    assert.match(source, /Number\.POSITIVE_INFINITY/);
    assert.match(source, /addEventListener\('pageshow'/);
});

test('videoTK 使用事件驅動尺寸更新與可拖動劇院按鈕', () => {
    const source = fs.readFileSync(new URL('../UserScript/videoTK.user.js', import.meta.url), 'utf8');
    assert.match(source, /@version\s+2\.5/);
    assert.match(source, /ResizeObserver/);
    assert.match(source, /function applyTheater\(/);
    assert.match(source, /function restoreTheater\(/);
    assert.match(source, /pointerdown/);
    assert.match(source, /ttw-videotk-button-pos/);
    assert.doesNotMatch(source, /video\.muted\s*=\s*false/);
    assert.doesNotMatch(source, /function loop\(\)/);
    assert.doesNotMatch(source, /requestAnimationFrame\(loop\)/);
});

test('轉送種類判斷：有禮物圖＝送禮、isMain=false＝加入、其餘聊天', () => {
    const source = fs.readFileSync(new URL('../UserScript/TikTokChat.user.js', import.meta.url), 'utf8');
    const a = source.indexOf('function sentKind(');
    const b = source.indexOf('function flashSent(');
    assert.ok(a >= 0 && b > a, '找不到 sentKind');
    const ctx = vm.createContext({});
    vm.runInContext(source.slice(a, b), ctx);
    assert.equal(ctx.sentKind(true, null), '聊天');
    assert.equal(ctx.sentKind(false, null), '加入');
    assert.equal(ctx.sentKind(true, 'blob:gift'), '送禮');
});

test('YouTube 轉接預設關閉，只有明確 enabled:true 才開啟', () => {
    const source = fs.readFileSync(new URL('../UserScript/youtube-chat-userscript.user.js', import.meta.url), 'utf8');
    const a = source.indexOf('const STATE_KEY');
    const b = source.indexOf('let lastBlockedLog');
    assert.ok(a >= 0 && b > a, '找不到 YouTube 轉接開關區塊');

    const load = saved => {
        const ctx = vm.createContext({
            localStorage: { getItem: () => saved, setItem() {} },
            location: { search: '' },
            console: { log() {}, error() {} }
        });
        vm.runInContext(source.slice(a, b), ctx);
        return ctx.loadState();
    };

    assert.equal(load(null).enabled, false);                                    // 沒設定過 → 關閉
    assert.equal(load(JSON.stringify({ enabled: true })).enabled, true);
    assert.equal(load(JSON.stringify({ enabled: 'yes' })).enabled, false);      // 只認布林 true
    assert.equal(load('{壞掉的 JSON').enabled, false);                           // 壞資料也不炸
});

// Windows checkout 可能轉成 CRLF；定位函數不應依賴多行註解或換行格式。
for (const [label, newline] of [['LF', '\n'], ['CRLF', '\r\n']]) {
    test('Live Center 在 ' + label + ' 來源下仍能擷取並轉送訊息', () => {
        const file = 'liveCenter.user.js';
        const original = fs.readFileSync(new URL('../UserScript/' + file, import.meta.url), 'utf8');
        const source = original.replace(/\r?\n/g, newline);
        const { ctx, sent } = contextFor(
            file, 'function sendSocketMessage(', 'function handleChatMessage(', source
        );

        ctx.sendSocketMessage('user', 'hello', '', '', true, 10, [], {
            msgId: '123', sentAt: null
        });
        assert.equal(sent.length, 1);
        assert.equal(sent[0].platform, 'TikTok');
        assert.equal(sent[0].transport, 'userscript');
        assert.equal(sent[0].msgId, '123');
        assert.equal(sent[0].sentAt, null);
        assert.equal(sent[0].audienceKind, 'top-fans');
    });
}


test('Live Center 缺少統計欄位不回報零值，真實零值仍保留', () => {
    const {ctx}=contextFor('liveCenter.user.js','function readMetrics()', '/** 每 30 秒');
    ctx.document={querySelectorAll:()=>[]};
    assert.ok(Object.values(ctx.readMetrics()).every(value=>value===null));
    ctx.document={querySelectorAll:()=>['鑽石數量','觀眾總數','送禮者','新粉絲','獲讚'].map((label,i)=>({
        childElementCount:0,textContent:label,parentElement:{querySelector:()=>({textContent:['6','0','—','1,234','1.2K'][i]})}
    }))};
    const data=ctx.readMetrics();
    assert.equal(data.diamonds,6);assert.equal(data.uniqueViewers,0);
    assert.equal(data.gifters,null);assert.equal(data.newFollowers,1234);assert.equal(data.likes,null);
});

test('Live Center 只在 live_monitor 頁面自動啟動，手動偏好可覆寫', () => {
    const source = fs.readFileSync(new URL('../UserScript/liveCenter.user.js', import.meta.url), 'utf8');
    const a = source.indexOf('const MONITOR_PATH');
    const b = source.indexOf("const host = document.createElement('div')");
    assert.ok(a >= 0 && b > a, '找不到啟動條件區塊');

    /** 以指定的偏好與路徑跑一次啟動判定。 */
    const load = (saved, pathname) => {
        const ctx = vm.createContext({
            GM_getValue: () => saved,
            location: { pathname },
            console: { log() {}, error() {} }
        });
        vm.runInContext(source.slice(a, b), ctx);
        return ctx;
    };

    // 未指定偏好（'auto'）：只有官方監控頁會自動啟動。
    assert.equal(load('auto', '/live_monitor').shouldRun(), true);
    assert.equal(load('auto', '/live_monitor/sub').shouldRun(), true);
    assert.equal(load('auto', '/replay/123').shouldRun(), false);
    assert.equal(load(undefined, '/dashboard').shouldRun(), false);
    // 手動指定可覆寫頁面判定。
    assert.equal(load(true, '/replay/123').shouldRun(), true);
    assert.equal(load(false, '/live_monitor').shouldRun(), false);
    // 非布林值一律視為自動。
    assert.equal(load('yes', '/replay/123').shouldRun(), false);
    assert.equal(load('yes', '/live_monitor').shouldRun(), true);
});
