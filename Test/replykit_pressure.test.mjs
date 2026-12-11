// ReplyKit 壓力測試資料與 payload 產生器；不實際送出網路請求。
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
    buildPayload, loadDataset, loadManifest, parseArgs, resolveManifest
} from '../scripts/replykit-pressure.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const DATA = path.join(ROOT, 'TestData', 'ReplyKitPressure');
const manifest = loadManifest(path.join(DATA, 'manifest.json'));
const resolved = resolveManifest(manifest, 'http://192.168.0.102:3332');

function dataset(name) {
    return loadDataset(path.join(DATA, name));
}

test('manifest 素材存在、URL hash 與預期 media URL 一致', () => {
    for (const asset of manifest.assets) {
        assert.ok(fs.existsSync(path.join(ROOT, asset.path)), asset.path);
        const expected = crypto.createHash('sha256').update(asset.sourceUrl).digest('hex');
        assert.equal(asset.mediaUrl, `\${MEDIA_BASE_URL}/media/${expected}${path.extname(asset.mediaUrl)}`);
        assert.ok(asset.bytes > 0);
    }
    assert.equal(resolved.assets.get('avatar-neuro2').mediaUrl,
        'http://192.168.0.102:3332/media/9d9d8d594d22b23a1a107925844105de117f0438f2809d95215452c766c0b547.png');
});

test('所有 JSONL 都有非空訊息與有效 asset 參照', () => {
    for (const name of ['messages-normal.jsonl', 'messages-media.jsonl', 'messages-ad.jsonl', 'messages-burst.jsonl', 'messages-boundary.jsonl']) {
        const rows = dataset(name);
        assert.ok(rows.length > 0, name);
        for (const row of rows) {
            if ((row.kind || 'chat') !== 'ad') assert.ok(String(row.message || '').trim(), `${name} message`);
            for (const key of ['asset', 'assetNoExt', 'giftAsset', 'inlineAsset', 'inlineNoExt', 'iconAsset']) {
                if (row[key]) assert.ok(resolved.assets.has(row[key]), `${name} ${key}=${row[key]}`);
            }
        }
    }
});

test('一般聊天與加入事件帶 isTest、關閉通知並使用正確 isMain／useTTS', () => {
    const rows = dataset('messages-normal.jsonl');
    const chat = buildPayload(rows[0], 0, { assets: resolved.assets, special: resolved.special, runId: 'run' });
    assert.equal(chat.type, 'StreamMessage');
    assert.equal(chat.isTest, true);
    assert.match(chat.message, /^\[壓力測試\] /);
    assert.deepEqual(chat.testDispatch, { socket: true, notify: false });
    assert.equal(chat.isMain, true);
    assert.equal(chat.useTTS, false);

    const join = buildPayload(rows.find(row => row.kind === 'join'), 1,
        { assets: resolved.assets, special: resolved.special, runId: 'run' });
    assert.equal(join.isMain, false);
    assert.equal(join.useTTS, false);
    assert.equal(join.entrySource, 'replykit-pressure');
});

test('媒體訊息解析 asset、內嵌圖片、data URI 與失效 URL', () => {
    const rows = dataset('messages-media.jsonl');
    const byUser = user => rows.find(row => row.user === user);
    const asset = buildPayload(byUser('媒體測試 0001'), 0,
        { assets: resolved.assets, special: resolved.special, runId: 'run' });
    assert.match(asset.img, /^https:\/\/cdn\.jsdelivr\.net\//);

    const noExt = buildPayload(byUser('媒體測試 0013'), 1,
        { assets: resolved.assets, special: resolved.special, runId: 'run' });
    assert.match(noExt.img, /\/media\/[a-f0-9]{64}$/);

    const inline = buildPayload(byUser('媒體測試 0011'), 2,
        { assets: resolved.assets, special: resolved.special, runId: 'run' });
    assert.match(inline.message, /http:\/\/192\.168\.0\.102:3332\/media\/[a-f0-9]{64}\.png/);
    assert.doesNotMatch(inline.message, /\{\{media:/);

    const dataUri = buildPayload(byUser('媒體測試 0016'), 3,
        { assets: resolved.assets, special: resolved.special, runId: 'run' });
    assert.match(dataUri.img, /^data:image\/png;base64,/);

    const invalid = buildPayload(byUser('媒體測試 0014'), 4,
        { assets: resolved.assets, special: resolved.special, runId: 'run' });
    assert.equal(invalid.img, resolved.special.invalidUrl);

    const adRows = dataset('messages-ad.jsonl');
    const ad = buildPayload(adRows[0], 5,
        { assets: resolved.assets, special: resolved.special, runId: 'run' });
    assert.equal(ad.type, 'AdOverlay');
    assert.equal(ad.isTest, true);
    assert.match(ad.text, /^\[壓力測試\] /);
    assert.equal(ad.useTTS, false);
    assert.match(ad.iconURL, /^https:\/\/cdn\.jsdelivr\.net\//);
    assert.doesNotMatch(ad.text, /\{\{media:/);
    assert.equal(dataset('messages-burst.jsonl').some(row => row.kind === 'ad'), false);
});

test('邊界訊息不會超過單筆 256 KiB，且 ID 唯一', () => {
    const rows = dataset('messages-boundary.jsonl');
    const payload = buildPayload(rows.find(row => row.padding === 200000), 0,
        { assets: resolved.assets, special: resolved.special, runId: 'run' });
    assert.ok(Buffer.byteLength(JSON.stringify(payload), 'utf8') < 256 * 1024);

    const ids = new Set();
    for (let index = 0; index < 1000; index++) {
        const built = buildPayload(rows[index % rows.length], index,
            { assets: resolved.assets, special: resolved.special, runId: 'run' });
        assert.equal(ids.has(built.testId), false);
        ids.add(built.testId);
    }
});

test('CLI profile 與覆寫參數可重現固定基線', () => {
    assert.deepEqual(
        { mode: parseArgs(['--profile', 'baseline']).mode, rate: parseArgs(['--profile', 'baseline']).rate, duration: parseArgs(['--profile', 'baseline']).duration },
        { mode: 'raw', rate: 0.1, duration: 120 }
    );
    const burst = parseArgs(['--profile', 'burst']);
    assert.equal(burst.mode, 'raw');
    assert.equal(burst.rate, 4);
    assert.equal(burst.messages, 20);
    assert.equal(parseArgs(['--profile', 'high']).rate, 1);
    assert.equal(parseArgs(['--profile', 'sustained']).rate, 0.25);
    const ad = parseArgs(['--profile', 'ad']);
    assert.equal(ad.mode, 'raw');
    assert.equal(ad.messages, 4);
    assert.equal(ad.dataset, 'messages-ad.jsonl');
    assert.equal(parseArgs(['--profile', 'baseline']).targetMode, 'verify');
    const capacity = parseArgs(['--target-mode', 'capacity', '--endpoint', '192.168.0.159:9322']);
    assert.equal(capacity.targetMode, 'capacity');
    assert.equal(capacity.endpoint, '192.168.0.159:9322');
    assert.throws(() => parseArgs(['--target-mode', 'capacity']), /--endpoint/);
    assert.throws(() => parseArgs(['--target-mode', 'verify', '--endpoint', 'x:1']), /不可指定/);
    const overridden = parseArgs(['--profile', 'baseline', '--messages', '30']);
    assert.equal(overridden.messages, 30);
    assert.equal(overridden.duration, null);
    assert.throws(() => parseArgs(['--profile', 'unknown']), /未知 profile/);
    assert.throws(() => parseArgs(['--mode', 'chat']), /只支援 raw/);
    assert.throws(() => parseArgs(['--mode', 'wat']), /只支援 raw/);
});
