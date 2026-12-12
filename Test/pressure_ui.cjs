/** /pressure 頁：profile 選擇、需登入 API、開始／停止與 high profile 確認。 */
/* global document -- 僅在瀏覽器回呼中使用。 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { browserPath } = require('./browser_path.cjs');

const ROOT = path.resolve(__dirname, '..');
const PROFILES = [
    { id: 'baseline', label: '一般基線', description: '基線', mode: 'chat', dataset: 'messages-normal.jsonl', rate: 1 },
    { id: 'high', label: 'Socket 高頻', description: '高頻', mode: 'raw', dataset: 'messages-normal.jsonl', rate: 1, duration: 120 }
];

async function main() {
    let job = null;
    const requests = [];
    const server = http.createServer((req, res) => {
        const url = new URL(req.url, 'http://127.0.0.1');
        if (url.pathname === '/pressure') {
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
            res.end(fs.readFileSync(path.join(ROOT, 'pressure.html')));
            return;
        }
        if (url.pathname.startsWith('/assets/')) {
            const file = path.join(ROOT, url.pathname.replace(/^\//, ''));
            if (fs.existsSync(file)) {
                res.writeHead(200, { 'Content-Type': file.endsWith('.css') ? 'text/css' : 'text/javascript' });
                res.end(fs.readFileSync(file));
                return;
            }
        }
        if (url.pathname === '/api/pressure/options') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({
                ok: true, profiles: PROFILES, datasets: [], limits: { maxRate: 200 },
                prerequisites: {
                    tiktok: true,
                    pressureSocket: { configured: true, target: '192.168.0.159:9323', reason: '' },
                    productionSocket: { enabled: true, configured: true, targets: ['192.168.0.159:9322'] }
                },
                job
            }));
            return;
        }
        if (url.pathname === '/api/pressure/preview') {
            const profile = url.searchParams.get('profile') || 'baseline';
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({
                ok: true,
                preview: {
                    profile, mode: profile === 'high' ? 'raw' : 'chat',
                    dataset: 'messages-normal.jsonl', messageCount: 20,
                    assets: [{ name: 'avatar-neuro2', path: 'Emoji/Neuro2.png', mediaUrl: 'http://192.168.0.102:3332/media/hash.png' }],
                    samples: [{ kind: 'chat', user: `樣本 ${profile}`, message: `訊息 ${profile}` }]
                }
            }));
            return;
        }
        if (url.pathname === '/api/pressure/status') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: true, job }));
            return;
        }
        if (url.pathname === '/api/pressure/start' && req.method === 'POST') {
            let body = '';
            req.on('data', chunk => { body += chunk; });
            req.on('end', () => {
                requests.push({ path: url.pathname, body: JSON.parse(body) });
                job = {
                    id: 'job-1', profile: 'high', mode: 'raw', dataset: 'messages-normal.jsonl',
                    status: 'running', startedAt: Date.now(), elapsedMs: 1200,
                    logs: Array.from({ length: 60 }, (_, index) => `[Progress] sent=${index + 1}`),
                    summary: null, stopping: false
                };
                res.writeHead(202, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ ok: true, job }));
            });
            return;
        }
        if (url.pathname === '/api/pressure/stop' && req.method === 'POST') {
            job = { ...job, status: 'stopped', stopping: false, endedAt: Date.now() };
            res.writeHead(202, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: true, job }));
            return;
        }
        res.writeHead(404);
        res.end();
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));

    let browser;
    try {
        const { default: puppeteer } = await import('puppeteer-core');
        browser = await puppeteer.launch({ executablePath: browserPath(), headless: true });
        const page = await browser.newPage();
        const errors = [];
        const dialogs = [];
        page.on('pageerror', error => errors.push(error.message));
        page.on('dialog', async dialog => {
            dialogs.push(dialog.message());
            await dialog.accept();
        });
        await page.setViewport({ width: 1280, height: 900 });
        await page.goto(`http://127.0.0.1:${server.address().port}/pressure`, { waitUntil: 'domcontentloaded' });
        await page.waitForFunction(() => document.querySelectorAll('.pressure-profile').length === 2);

        assert.equal(await page.$eval('#start', node => node.disabled), true);
        assert.equal(await page.$eval('#stop', node => node.disabled), true);
        assert.match(await page.$eval('#prereq', node => node.textContent), /TikTok 子程序/);
        assert.match(await page.$eval('#previewSummary', node => node.textContent), /依序循環/);
        assert.match(await page.$eval('#previewAssets', node => node.textContent), /avatar-neuro2/);
        await page.$eval('#previewSamples .pressure-sample', node => node.setAttribute('data-probe', '1'));
        await page.$eval('#prereq .pressure-prereq-item', node => node.setAttribute('data-probe', '1'));
        await new Promise(resolve => setTimeout(resolve, 2500));
        assert.equal(await page.$eval('#previewSamples .pressure-sample', node => node.dataset.probe), '1');
        assert.equal(await page.$eval('#prereq .pressure-prereq-item', node => node.dataset.probe), '1');

        await page.click('.pressure-target input[type="checkbox"]');
        assert.equal(await page.$eval('#start', node => node.disabled), false);
        await page.click('.pressure-profile[data-profile="high"]');
        await page.waitForFunction(() => document.querySelector('#previewSummary').textContent.includes('raw'));
        await page.click('.pressure-custom summary');
        await page.click('.pressure-custom > label input[type="checkbox"]');
        await page.$$eval('.pressure-custom-row input[type="number"]', (inputs) => {
            inputs[0].value = '2';
            inputs[0].dispatchEvent(new Event('input', { bubbles: true }));
            inputs[1].value = '120';
            inputs[1].dispatchEvent(new Event('input', { bubbles: true }));
        });
        assert.match(await page.$eval('.pressure-custom-estimate', node => node.textContent), /120 秒共 240 則/);
        await page.click('#start');
        await page.waitForFunction(() => document.querySelector('#stateTitle').textContent.includes('執行中'));
        assert.equal(requests.length, 1);
        assert.deepEqual(requests[0].body, {
            profile: 'high', targetMode: 'capacity',
            endpoint: '192.168.0.159:9322', capacityConfirmed: true,
            rate: 2, duration: 120
        });
        assert.equal(dialogs.length, 1, 'high profile 應跳確認');
        assert.equal(await page.$eval('#start', node => node.disabled), true);
        assert.equal(await page.$eval('#stop', node => node.disabled), false);
        await page.$eval('#logs', node => { node.scrollTop = 0; });
        await new Promise(resolve => setTimeout(resolve, 2200));
        assert.equal(await page.$eval('#logs', node => node.scrollTop), 0);

        await page.click('#stop');
        await page.waitForFunction(() => document.querySelector('#stateTitle').textContent.includes('已停止'));
        assert.equal(await page.$eval('#start', node => node.disabled), false);
        assert.equal(await page.$eval('#stop', node => node.disabled), true);
        assert.deepEqual(errors, []);

        console.log('Pressure UI passed: prerequisites, profile selection, high confirm, start/stop state.');
    } finally {
        await browser?.close();
        await new Promise(resolve => server.close(resolve));
    }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
