import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeTestDispatch } from '../ScriptLib/tiktok/testDispatch.mjs';

test('測試訊息漏帶 testDispatch 時預設不發通知', () => {
    assert.deepEqual(normalizeTestDispatch(undefined), { socket: true, notify: false });
    assert.deepEqual(normalizeTestDispatch(null), { socket: true, notify: false });
    assert.deepEqual(normalizeTestDispatch({}), { socket: true, notify: false });
    assert.deepEqual(normalizeTestDispatch({ socket: false }), { socket: false, notify: false });
});

test('通知必須明確 opt-in，Socket 可獨立關閉', () => {
    assert.deepEqual(normalizeTestDispatch({ notify: true }), { socket: true, notify: true });
    assert.deepEqual(normalizeTestDispatch({ socket: false, notify: true }), { socket: false, notify: true });
    assert.deepEqual(normalizeTestDispatch({ socket: true, notify: 'yes' }), { socket: true, notify: false });
});
