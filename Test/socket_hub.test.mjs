import test from 'node:test';
import assert from 'node:assert/strict';
import { MessageDedup } from '../ScriptLib/socket/dedup.mjs';
import { SocketEndpoint, parseSocketUrl } from '../ScriptLib/socket/endpoint.mjs';
import { SocketHub, createHub, parseEndpointSpec, splitApis } from '../ScriptLib/socket/hub.mjs';

test('MessageDedup 只比對第一行原始文字，並受 TTL 與上限約束', () => {
    const dedup = new MessageDedup({ ttlMs: 60000, max: 2 });
    assert.equal(dedup.isDuplicate('a', 'hi'), false);
    dedup.add('a', 'hi');
    assert.equal(dedup.isDuplicate('a', 'hi'), true);
    assert.equal(dedup.isDuplicate('a', 'hi\n另一段翻譯'), true);   // 只比對第一行
    assert.equal(dedup.isDuplicate('b', 'hi'), false);
    dedup.add('b', 'x');
    dedup.add('c', 'y');            // 超過 max=2 丟最舊
    assert.equal(dedup.size, 2);
    assert.equal(dedup.isDuplicate('a', 'hi'), false);

    // variant 讓同文不同頭貼的測試訊息可以通過，但同 variant 仍去重。
    const variant = new MessageDedup();
    variant.add('u', 'hi', 'test:a');
    assert.equal(variant.isDuplicate('u', 'hi', 'test:b'), false);
    assert.equal(variant.isDuplicate('u', 'hi', 'test:a'), true);
    const remaining = variant.remaining('u', 'hi', 'test:a');
    assert.ok(remaining > 0 && remaining <= 60000);
    assert.equal(variant.remaining('u', 'hi', 'test:b'), 0);

    const expired = new MessageDedup({ ttlMs: 1 });
    expired.add('a', 'hi');
    return new Promise(resolve => setTimeout(() => {
        expired.add('b', 'x');        // 清理在 add 時觸發
        assert.equal(expired.isDuplicate('a', 'hi'), false);
        resolve();
    }, 5));
});

test('parseSocketUrl 解析 host/port 與預設埠', () => {
    assert.deepEqual(parseSocketUrl('tcp://192.168.0.5:9322'), { host: '192.168.0.5', port: 9322 });
    assert.deepEqual(parseSocketUrl('http://localhost:9000'), { host: 'localhost', port: 9000 });
    assert.deepEqual(parseSocketUrl('tcp://host'), { host: 'host', port: 9322 });
    assert.deepEqual(parseSocketUrl('tcp://[::1]:9322'), { host: '::1', port: 9322 });
});

test('SocketEndpoint 依 filter 決定接受的 category（空 = 全部）', () => {
    const all = new SocketEndpoint({ url: 'tcp://localhost:9322', enabled: true });
    assert.equal(all.accepts('chat'), true);
    assert.equal(all.accepts('system'), true);
    assert.equal(all.accepts(undefined), true);

    const filtered = new SocketEndpoint({ url: 'tcp://localhost:9322', enabled: true, filter: 'chat, gift' });
    assert.equal(filtered.accepts('chat'), true);
    assert.equal(filtered.accepts('gift'), true);
    assert.equal(filtered.accepts('system'), false);
    assert.equal(filtered.accepts(undefined), false);
});

function fakeEndpoint(name, accepts = () => true) {
    const sent = [];
    return { name, enabled: true, accepts, send: payload => sent.push(payload), sent };
}

test('SocketHub 依 category 扇出到接受該類別的端點', () => {
    const all = fakeEndpoint('all');
    const chatOnly = fakeEndpoint('chat', category => category === 'chat');
    const hub = new SocketHub({ endpoints: [all, chatOnly] });

    hub.send({ type: 'StreamMessage', category: 'chat', message: 'hi' });
    hub.send({ type: 'StreamMessage', category: 'system', message: 'bye' });
    assert.equal(all.sent.length, 2);
    assert.equal(chatOnly.sent.length, 1);
    assert.equal(chatOnly.sent[0].message, 'hi');
});

test('SocketHub.sendTo 只送指定 target，不會 fallback 到全部', () => {
    const a = fakeEndpoint('a');
    const b = fakeEndpoint('b');
    a.target = '10.0.0.1:9322';
    b.target = '10.0.0.2:9322';
    const hub = new SocketHub({ endpoints: [a, b] });
    assert.equal(hub.sendTo('10.0.0.2:9322', { type: 'StreamMessage' }), 1);
    assert.equal(a.sent.length, 0);
    assert.equal(b.sent.length, 1);
    assert.equal(hub.sendTo('10.0.0.3:9322', { type: 'StreamMessage' }), 0);
    assert.equal(a.sent.length, 0);
    assert.equal(b.sent.length, 1);
});

test('SocketHub onSend 回報實際接受 payload 的端點數', () => {
    const calls = [];
    const all = fakeEndpoint('all');
    const chatOnly = fakeEndpoint('chat', category => category === 'chat');
    const hub = new SocketHub({ endpoints: [all, chatOnly], onSend: (payload, info) => calls.push(info) });

    hub.send({ type: 'StreamMessage', category: 'chat' });
    hub.send({ type: 'StreamMessage', category: 'system' });
    assert.equal(calls[0].endpoints, 2);
    assert.equal(calls[1].endpoints, 1);
});

test('SocketHub.sendMessage 去重、套用 replaceEmojis 並帶上 category', () => {
    const endpoint = fakeEndpoint('all');
    const dedup = new MessageDedup();
    const hub = new SocketHub({ endpoints: [endpoint], dedup, replaceEmojis: text => text.replace(':)', '🙂') });

    assert.equal(hub.sendMessage('user', 'hello :)', { category: 'chat' }), true);
    assert.deepEqual(endpoint.sent[0], {
        type: 'StreamMessage', category: 'chat', user: 'user', message: 'hello 🙂',
        img: '', giftImg: '', isMain: true, useTTS: true, userNum: 0, userList: []
    });

    // 已記錄的訊息（去重緩衝）會被擋下
    dedup.add('user', 'hello :)');
    assert.equal(hub.sendMessage('user', 'hello :)', { category: 'chat' }), false);
    assert.equal(endpoint.sent.length, 1);

    // dedupUser/dedupMessage 可覆寫比對依據，且無 category 時不帶該欄位
    assert.equal(hub.sendMessage('顯示名', '原文', { dedupUser: 'orig', dedupMessage: '原文' }), true);
    assert.equal('category' in endpoint.sent[1], false);

    // 本場累計隨 payload 帶出。
    const session = { joins: 1, likes: 9, chats: 3 };
    assert.equal(hub.sendMessage('session-user', 'session-msg', { session }), true);
    assert.deepEqual(endpoint.sent[endpoint.sent.length - 1].session, session);

    // 測試訊息用頭貼作為 variant：換圖可送，同圖仍被擋。
    dedup.add('測試使用者', '哈拉', 'test:avatar-a');
    assert.equal(hub.sendMessage('測試使用者', '哈拉', { dedupVariant: 'test:avatar-b' }), true);
    assert.equal(hub.sendMessage('測試使用者', '哈拉', { dedupVariant: 'test:avatar-a' }), false);

    // 非主要訊息預設不朗讀；需要時仍可明確覆寫。
    assert.equal(hub.sendMessage('join-user', '來了', { category: 'member', isMain: false }), true);
    assert.equal(endpoint.sent[endpoint.sent.length - 1].useTTS, false);
    assert.equal(hub.sendMessage('notice-user', '公告', { category: 'system', isMain: false, useTTS: true }), true);
    assert.equal(endpoint.sent[endpoint.sent.length - 1].useTTS, true);

    // 進場來源保留原始字串；空值不產生欄位。
    assert.equal(hub.sendMessage('source-user', '來了', {
        category: 'member', isMain: false, entrySource: ' homepage_hot-live_cell '
    }), true);
    assert.equal(endpoint.sent[endpoint.sent.length - 1].entrySource, 'homepage_hot-live_cell');
    assert.equal('entrySource' in endpoint.sent[0], false);
});

test('createHub：停用時無端點；啟用時建立單一端點', () => {
    assert.equal(createHub({ enabled: false }).enabled, false);
    const hub = createHub({ socketApi: 'tcp://localhost:9322', enabled: true });
    assert.equal(hub.enabled, true);
    assert.equal(hub.primary.enabled, true);
    assert.equal(hub.primary.accepts('chat'), true);
});

test('SocketHub 保留停用端點並可執行中開關', () => {
    const calls = [];
    const endpoint = {
        enabled: false,
        accepts: () => true,
        send: payload => calls.push(payload),
        connect: () => calls.push('connect'),
        setEnabled(enabled) { this.enabled = enabled; calls.push(['enabled', enabled]); }
    };
    const hub = new SocketHub({ endpoints: [endpoint] });
    assert.equal(hub.enabled, false);
    assert.equal(hub.endpoints.length, 1);
    hub.send({ type: 'chat' });
    assert.deepEqual(calls, []);
    hub.setEnabled(true);
    assert.equal(hub.enabled, true);
    hub.send({ type: 'chat' });
    assert.deepEqual(calls, [['enabled', true], 'connect', { type: 'chat' }]);
});

test('parseEndpointSpec：拆出 ?filter= 與網址', () => {
    assert.deepEqual(parseEndpointSpec('tcp://localhost:9322'), { url: 'tcp://localhost:9322', filter: undefined });
    assert.deepEqual(parseEndpointSpec('tcp://localhost:9322?filter=chat,gift'), { url: 'tcp://localhost:9322', filter: 'chat,gift' });
    assert.deepEqual(parseEndpointSpec('  '), { url: '', filter: undefined });
});

test('splitApis：換行/分號分隔；逗號只在無 ? 時分隔', () => {
    assert.deepEqual(splitApis('a;b\nc'), ['a', 'b', 'c']);
    assert.deepEqual(splitApis('tcp://a:1,tcp://b:2'), ['tcp://a:1', 'tcp://b:2']);
    assert.deepEqual(splitApis('tcp://a:1?filter=chat,gift'), ['tcp://a:1?filter=chat,gift']);
    assert.deepEqual(splitApis(['x', ' y ']), ['x', 'y']);
});

test('createHub：SOCKET_API + SOCKET_APIS 多端點與過濾', () => {
    const hub = createHub({
        socketApi: 'tcp://localhost:9322',
        apis: 'tcp://192.168.0.5:9322?filter=chat,gift;tcp://10.0.0.9:9322',
        enabled: true
    });
    assert.equal(hub.endpoints.length, 3);
    const filtered = hub.endpoints.find(e => !e.accepts('system'));
    assert.ok(filtered);
    assert.equal(filtered.accepts('chat'), true);
    assert.equal(filtered.accepts('gift'), true);
    assert.equal(filtered.accepts('system'), false);
});

test('createHub：相同網址合併、未帶 filter 者為全收', () => {
    const hub = createHub({ socketApi: 'tcp://localhost:9322?filter=chat', apis: 'tcp://localhost:9322', enabled: true });
    assert.equal(hub.endpoints.length, 1);
    assert.equal(hub.endpoints[0].accepts('system'), true);
});

