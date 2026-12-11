// ScriptLib/tiktok/events.mjs 的單元測試：以假 connection 捕捉處理器並以記錄型 deps 驗證。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ControlAction, WebcastEvent } from 'tiktok-live-connector';
import { registerTikTokEvents, getTikTokProfilePic } from '../ScriptLib/tiktok/events.mjs';

/**
 * 建立假的 connection（捕捉 event → handler）與記錄型 deps。
 * @param {object} [overrides] 覆寫特定 deps。
 * @returns {{conn: object, deps: object, calls: Array}}
 */
function makeHarness(overrides = {}) {
    const calls = [];
    const conn = { handlers: {}, state: { roomInfo: { data: { user_count: 42 } } }, on(evt, fn) { this.handlers[evt] = fn; } };
    const deps = {
        tiktokName: 'coffeelatte0709', isTK: false,
        notify: (...a) => calls.push(['notify', ...a]),
        sendSocketMessage: (...a) => calls.push(['socket', ...a]),
        logRawEvent: () => {},
        writeLog: (...a) => calls.push(['log', ...a]),
        writeFileSync: () => {},
        dedup: { isDuplicate: () => false, add: () => {} },
        sentCache: { alreadySent: () => false },
        processFilter: () => ({ blocked: false }),
        reportFiltered: () => {},
        reportTraffic: () => {},
        replaceEmojis: (x) => x,
        recordChatHeat: () => true,
        chatMetadata: (d) => ({ id: d.msgId, time: d.createTime || 0 }),
        translate: async (x) => x,
        tikTokChatGuard: { check: () => ({ accepted: true }) },
        giftNames: { ensureGiftNameTranslation: async (n) => n },
        getGiftMapReady: () => Promise.resolve(),
        likeFlushMs: 0,
        giftProgressDelayMs: 0,
        getCacheUserNum: () => 0, getCacheUserList: () => [],
        setTikTokViewerCount: (n, force) => { calls.push(['viewer', n, force]); return n; },
        updateCombinedViewerCount: (...a) => calls.push(['combined', ...a]),
        setCacheUserList: () => {},
        getAutoClip: () => null,
        isEnd: () => false, getStreamEnded: () => false,
        setStreamEnded: () => calls.push(['streamEnded']),
        cancelReconnect: () => calls.push(['cancelReconnect']),
        logger: { log: () => {}, error: () => {} },
        ...overrides,
    };
    registerTikTokEvents(conn, deps);
    return { conn, deps, calls };
}

const user = (nickname, sessions = {}) => ({ nickname, id: 'id-' + nickname, displayId: 'disp-' + nickname, ...sessions });

test('getTikTokProfilePic：優先挑 100x100 的 webp', () => {
    const u = { avatarLarge: { urlList: ['https://x/b.jpeg', 'https://x/a_100x100.webp'] } };
    assert.equal(getTikTokProfilePic(u), 'https://x/a_100x100.webp');
    assert.equal(getTikTokProfilePic(null), '');
});

test('CHAT：觸發 notify 與 sendSocketMessage', async () => {
    const { conn, calls } = makeHarness();
    conn.handlers.chat({ user: user('Bob'), content: 'hello', msgId: 'm1', common: {}, createTime: 1 });
    await new Promise(r => setTimeout(r, 0));
    assert.ok(calls.some(c => c[0] === 'notify' && c[1] === 'Bob' && c[2] === 'hello'));
    assert.ok(calls.some(c => c[0] === 'socket' && c[1] === 'Bob'));
});

test('CHAT：收到與送出會計入聊天診斷', async () => {
    const records = [];
    const chatStats = {
        received: (...args) => records.push(['received', ...args]),
        sent: (...args) => records.push(['sent', ...args]),
        dropped: (...args) => records.push(['dropped', ...args])
    };
    const { conn } = makeHarness({ chatStats });
    conn.handlers.chat({ user: user('Bob'), content: 'hello', msgId: 'm1', common: {}, createTime: 1 });
    await new Promise(r => setTimeout(r, 0));
    assert.ok(records.some(row => row[0] === 'received' && row[1] === 'tiktok'));
    assert.ok(records.some(row => row[0] === 'sent' && row[1] === 'tiktok'));
});

test('MEMBER：跨路徑重複時直接跳過', () => {
    const { conn, calls } = makeHarness({ dedup: { isDuplicate: () => true, add: () => {} } });
    conn.handlers.member({ user: user('Eve'), common: {} });
    assert.equal(calls.some(c => c[0] === 'socket'), false);
});

test('MEMBER：加入訊息同時標記 isMain=false、useTTS=false 並保留進場來源', () => {
    const { conn, calls } = makeHarness();
    conn.handlers.member({ user: user('Eve'), common: {}, clientEnterSource: 'homepage_hot-live_cell' });
    const sent = calls.find(c => c[0] === 'socket');
    assert.ok(sent, '應送出加入訊息');
    assert.equal(sent[3].isMain, false);
    assert.equal(sent[3].useTTS, false);
    assert.equal(sent[3].entrySource, 'homepage_hot-live_cell');
});

test('FOLLOW：送出關注訊息', () => {
    const { conn, calls } = makeHarness();
    conn.handlers.follow({ user: user('Alice') });
    assert.ok(calls.some(c => c[0] === 'notify' && c[2] === '關注了主播'));
});

test('LIKE：合併後送出累計點讚', async () => {
    const { conn, calls } = makeHarness();
    conn.handlers.like({ user: user('Cara'), count: 3 });
    conn.handlers.like({ user: user('Cara'), count: 2 });
    assert.equal(calls.some(c => c[0] === 'socket'), false, '合併視窗內不應逐筆送 socket');
    await new Promise(resolve => setTimeout(resolve, 20));
    const likes = calls.filter(c => c[0] === 'socket' && String(c[2]).includes('喜歡你'));
    assert.equal(likes.length, 1, '同一位使用者應合併成一則');
    assert.match(String(likes[0][2]), /喜歡你 5 次/);
    assert.ok(calls.some(c => c[0] === 'notify' && String(c[2]).includes('Cara 5 次')));
});

test('LIKE：高頻 100 筆仍只送一則合併結果', async () => {
    const { conn, calls } = makeHarness();
    for (let index = 0; index < 100; index++) {
        conn.handlers.like({ user: user('Cara'), count: 1 });
    }
    await new Promise(resolve => setTimeout(resolve, 20));
    const likes = calls.filter(c => c[0] === 'socket' && String(c[2]).includes('喜歡你'));
    assert.equal(likes.length, 1);
    assert.match(String(likes[0][2]), /喜歡你 100 次/);
});

test('malformed decoded events 不會讓 handler 丟出例外', () => {
    const { conn } = makeHarness();
    assert.doesNotThrow(() => conn.handlers[WebcastEvent.CAPTION_MESSAGE]({}));
    assert.doesNotThrow(() => conn.handlers[WebcastEvent.ROOM_USER]({ ranks: [{}] }));
    assert.doesNotThrow(() => conn.handlers[WebcastEvent.MEMBER]({}));
    assert.doesNotThrow(() => conn.handlers[WebcastEvent.LIKE]({}));
    assert.doesNotThrow(() => conn.handlers[WebcastEvent.SHARE]({}));
});

test('decoded data 錯誤只記錄，不當成連線失敗', () => {
    const errors = [];
    const { conn, calls } = makeHarness({
        logger: { log() {}, error: (...args) => errors.push(args) }
    });
    conn.handlers.error({ info: 'Failed to process decoded data', exception: new Error('boom') });
    assert.equal(calls.some(c => c[0] === 'socket'), false);
    assert.equal(calls.some(c => c[0] === 'notify'), false);
    assert.ok(errors.some(args => String(args[0]).includes('訊息處理錯誤')));
    assert.ok(errors.some(args => String(args[0]).includes('boom')));
});

test('GIFT：連擊進行中會延後送出進度', async () => {
    const { conn, calls } = makeHarness();
    conn.handlers.gift({ user: user('Dave'), gift: { name: 'Rose', type: 1 }, repeatEnd: false, repeatCount: 2 });
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.ok(calls.some(c => c[0] === 'notify' && String(c[2]).includes('連擊了 Rose 2 個')));
});

test('GIFT：短連擊只留最終結果，不重複送進度', async () => {
    const { conn, calls } = makeHarness({ giftProgressDelayMs: 50 });
    conn.handlers.gift({ user: user('Dave'), gift: { id: 7, name: 'Rose', type: 1 }, repeatEnd: false, repeatCount: 1 });
    conn.handlers.gift({ user: user('Dave'), gift: { id: 7, name: 'Rose', type: 1 }, repeatEnd: true, repeatCount: 3 });
    await new Promise(resolve => setTimeout(resolve, 90));
    const gifts = calls.filter(c => c[0] === 'socket' && String(c[2]).includes('Rose'));
    assert.equal(gifts.length, 1, '短連擊只應留下最終結果');
    assert.match(String(gifts[0][2]), /送出了 Rose 3 個/);
    assert.equal(calls.some(c => c[0] === 'notify' && String(c[2]).includes('連擊了')), false);
});

test('GIFT：final 之後才完成的 progress 不會補送', async () => {
    const { conn, calls } = makeHarness({ giftProgressDelayMs: 10 });
    conn.handlers.gift({ user: user('Dave'), gift: { id: 7, name: 'Rose', type: 1 }, repeatEnd: true, repeatCount: 2 });
    await new Promise(resolve => setTimeout(resolve, 20));
    conn.handlers.gift({ user: user('Dave'), gift: { id: 7, name: 'Rose', type: 1 }, repeatEnd: false, repeatCount: 1 });
    await new Promise(resolve => setTimeout(resolve, 40));
    assert.equal(calls.some(c => String(c[2]).includes('連擊了')), false);
});

test('GIFT：不再產生 5 次送禮的自動感謝訊息', async () => {
    const { conn, calls } = makeHarness({ giftProgressDelayMs: 50 });
    for (let index = 0; index < 5; index++) {
        conn.handlers.gift({ user: user('Dave'), gift: { id: 7, name: 'Rose', type: 1 }, repeatEnd: true, repeatCount: 1 });
    }
    await new Promise(resolve => setTimeout(resolve, 80));
    assert.equal(calls.some(c => String(c[2]).includes('謝謝支持')), false);
    assert.equal(calls.some(c => c[1] === '感謝大哥的餽贈'), false);
});

test('STREAM_END：設定 streamEnded、取消重連並強制歸零', () => {
    const { conn, calls } = makeHarness();
    conn.handlers[WebcastEvent.STREAM_END]({ action: ControlAction.CONTROL_ACTION_STREAM_ENDED });
    assert.ok(calls.some(c => c[0] === 'streamEnded'));
    assert.ok(calls.some(c => c[0] === 'cancelReconnect'));
    assert.ok(calls.some(c => c[0] === 'viewer' && c[1] === 0 && c[2] === true));
    assert.ok(calls.some(c => c[0] === 'combined' && c[1] === true));
});

test('ROOM_USER：有有效人數才更新，缺值不送 0', () => {
    const { conn, calls } = makeHarness();
    conn.handlers[WebcastEvent.ROOM_USER]({ total: '12', ranks: [] });
    assert.ok(calls.some(c => c[0] === 'viewer' && c[1] === 12));
    assert.ok(calls.some(c => c[0] === 'combined' && c[1] === true));

    calls.length = 0;
    conn.state.roomInfo.data = {};
    conn.handlers[WebcastEvent.ROOM_USER]({ ranks: [] });
    assert.equal(calls.some(c => c[0] === 'viewer'), false);
    assert.ok(calls.some(c => c[0] === 'combined' && c[1] === true));
});
