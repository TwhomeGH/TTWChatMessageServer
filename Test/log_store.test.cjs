const test = require('node:test');
const assert = require('node:assert/strict');
const { LogStore } = require('../ScriptLib/logs/store.cjs');
const { classifyCategory, classifyLevel, classifySource } = require('../ScriptLib/logs/classify.cjs');
const { createChildOutputAccumulator } = require('../ScriptLib/logs/child-output.cjs');

test('日誌分類：主題與等級分開，[OUT] 內含 AutoClip 仍歸 AutoClip', () => {
    assert.equal(classifyCategory('[OUT] [AutoClip] 剪輯建立成功'), 'autoclip');
    assert.equal(classifyCategory('[ERR] Socket reconnect failed'), 'socket');
    assert.equal(classifyLevel('[ERR] Socket reconnect failed'), 'error');
    assert.equal(classifyLevel('⚠️ TikTok 尚未確認'), 'warn');
    assert.equal(classifySource('[OUT] [AutoClip] 剪輯建立成功'), 'child');
    assert.equal(classifySource('[SYSTEM] Starting TikTok.js'), 'main');
});

test('子程序多行 JSON 合併成一筆，不把每個欄位拆成 out', () => {
    const accumulator = createChildOutputAccumulator();
    assert.equal(accumulator.push('📥 收到 JSON 訊息: {'), null);
    assert.equal(accumulator.push('  "type": "StreamMessage",'), null);
    assert.equal(accumulator.push('  "nested": {'), null);
    assert.equal(accumulator.push('    "userNum": 12'), null);
    assert.equal(accumulator.push('  }'), null);
    const result = accumulator.push('}');
    assert.ok(result);
    assert.equal(result.multiline, true);
    assert.match(result.text, /"type": "StreamMessage"/);
    assert.equal(classifyCategory(`[OUT] ${result.text}`), 'chat');
    assert.equal(accumulator.flush(), null);
});

test('子程序單行輸出維持原樣，不會被 JSON 合併器吃掉', () => {
    const accumulator = createChildOutputAccumulator();
    const result = accumulator.push('[OUT] ✅ 載入 3 筆歷史訊息');
    assert.equal(result.multiline, false);
    assert.equal(result.text, '[OUT] ✅ 載入 3 筆歷史訊息');
});

test('常見子程序訊息有主題分類，不再全部落在 out', () => {
    assert.equal(classifyCategory('[OUT] 📊 CacheUserNum: 2'), 'viewers');
    assert.equal(classifyCategory('[OUT] Viewer Count: 1'), 'viewers');
    assert.equal(classifyCategory('[OUT] ⏹️ 程式結束，開始收尾...'), 'runtime');
    assert.equal(classifyCategory('[OUT] ✅ 已儲存 5 筆 send_messages'), 'runtime');
    assert.equal(classifyCategory('[OUT] 送出了 LD : 玫瑰 5 個'), 'gift');
    assert.equal(classifyCategory('[OUT] LD 喜歡你 5 次'), 'like');
    assert.equal(classifyCategory('[OUT] ✅ 載入 3 筆歷史訊息'), 'monitor');
    assert.equal(classifyCategory('[OUT] Connected to roomId 123'), 'tiktok');
    assert.equal(classifyCategory('[OUT] nuo_bai_ 加入了'), 'member');
    assert.equal(classifyCategory('[OUT] 關鍵字統計已同步 (完整快照，3 種留言)'), 'keyword');
});

test('過濾器、頻率與壓力測試有獨立分類與警告等級', () => {
    assert.equal(classifyCategory('🚫 過濾器阻擋(/chat): user msg (規則: 廣告, 欄位: message)'), 'filter');
    assert.equal(classifyLevel('🚫 過濾器阻擋(/chat): user msg'), 'warn');
    assert.equal(classifyCategory('🚫 頻率規則阻擋(Twitch): user msg (規則: 洗頻, 欄位: throttle)'), 'throttle');
    assert.equal(classifyCategory('🗒️ 頻率摘要: user msg'), 'throttle');
    assert.equal(classifyCategory('[Pressure] 開始 profile=baseline mode=raw'), 'pressure');
});

test('RAW 與 MEMBER socket payload 各自分類，不再混進 [OUT]', () => {
    assert.equal(classifyCategory('[RAW] {"event":"MEMBER"}'), 'raw');
    assert.equal(classifySource('[RAW] {"event":"MEMBER"}'), 'child');
    assert.equal(classifyLevel('[RAW] {"event":"MEMBER"}'), 'debug');
    assert.equal(classifyCategory('[OUT] [MEMBER] socket payload endpoints=1 {}'), 'member');
    assert.equal(classifySource('[OUT] [MEMBER] socket payload endpoints=1 {}'), 'child');
});

test('LogStore 寫入、摘要、篩選與 keyset 分頁', () => {
    const store = new LogStore({ file: ':memory:' });
    store.append({ t: 1000, text: '[SYSTEM] 啟動', session: 's1' });
    store.append({ t: 2000, text: '[OUT] [AutoClip] 觸發', session: 's1' });
    store.append({ t: 3000, text: '[ERR] [Socket] 連線失敗', session: 's2' });
    store.append({ t: 4000, text: '[OUT] 普通輸出', session: 's2' });

    const summary = store.summary();
    assert.equal(summary.total, 4);
    assert.deepEqual(summary.categories.map(item => item.name).sort(), ['autoclip', 'out', 'socket', 'system']);
    assert.equal(summary.levels.find(item => item.name === 'error').count, 1);
    assert.deepEqual(summary.sessions.sort(), ['s1', 's2']);

    const filtered = store.list({ category: 'autoclip' });
    assert.equal(filtered.total, 1);
    assert.equal(filtered.rows[0].category, 'autoclip');
    assert.equal(filtered.rows[0].session, 's1');

    const first = store.list({ limit: 2 });
    assert.equal(first.rows.length, 2);
    assert.equal(first.hasMore, true);
    const second = store.list({ limit: 2, beforeId: first.nextBeforeId });
    assert.equal(second.rows.length, 2);
    assert.equal(second.hasMore, false);
    assert.ok(second.rows[0].id < first.rows[1].id);
});

test('LogStore 可用關鍵字搜尋訊息與來源', () => {
    const store = new LogStore({ file: ':memory:' });
    store.append({ t: 1000, text: '[OUT] [TikTok] 測試訊息' });
    store.append({ t: 2000, text: '[ERR] Socket failed' });
    assert.equal(store.list({ q: 'TikTok' }).total, 1);
    assert.equal(store.list({ q: 'child' }).total, 2);
    assert.equal(store.list({ level: 'error' }).total, 1);
});
