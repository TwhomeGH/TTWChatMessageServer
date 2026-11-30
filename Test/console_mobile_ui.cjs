/** 主控台手機選單／工具列響應式冒煙測試：node Test/console_mobile_ui.cjs。 */
/* global document, getComputedStyle, innerWidth -- 僅在瀏覽器回呼中使用。 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { browserPath } = require('./browser_path.cjs');

const root = path.resolve(__dirname, '..');

async function main() {
    const pageHtml = fs.readFileSync(path.join(root, 'log.html'));
    const server = http.createServer((req, res) => {
        const url = new URL(req.url, 'http://127.0.0.1');
        if (url.pathname === '/' || url.pathname === '/log') {
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
            res.end(pageHtml);
            return;
        }
        const file = path.join(root, url.pathname.replace(/^\//, ''));
        if (file.startsWith(root) && fs.existsSync(file) && fs.statSync(file).isFile()) {
            const extension = path.extname(file);
            const type = extension === '.css' ? 'text/css' : extension === '.js' ? 'application/javascript' : 'text/plain';
            res.writeHead(200, { 'Content-Type': type });
            fs.createReadStream(file).pipe(res);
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
        page.on('pageerror', error => errors.push(error.message));

        await page.setViewport({ width: 360, height: 800, deviceScaleFactor: 2 });
        await page.goto(`http://127.0.0.1:${server.address().port}/log`, { waitUntil: 'domcontentloaded' });
        await new Promise(resolve => setTimeout(resolve, 250));

        const mobile = await page.evaluate(() => {
            const nav = document.querySelector('.console-nav');
            const links = [...nav.querySelectorAll('a')];
            const search = document.getElementById('logSearch');
            const filters = document.getElementById('logFilters');
            return {
                navDisplay: getComputedStyle(nav).display,
                navColumns: getComputedStyle(nav).gridTemplateColumns.split(' ').length,
                linkWidths: [...new Set(links.map(link => Math.round(link.getBoundingClientRect().width)))],
                linkHeights: [...new Set(links.map(link => Math.round(link.getBoundingClientRect().height)))],
                searchWidth: search.getBoundingClientRect().width,
                filtersWidth: filters.getBoundingClientRect().width,
                bodyOverflow: document.documentElement.scrollWidth - innerWidth
            };
        });
        assert.equal(mobile.navDisplay, 'grid', '手機選單應為整齊的 grid');
        assert.equal(mobile.navColumns, 2, '手機選單應為兩欄');
        assert.equal(mobile.linkWidths.length, 1, '手機選單連結寬度應一致');
        assert.ok(mobile.linkWidths[0] > 100, '手機選單連結不應被壓縮');
        assert.ok(mobile.linkHeights.every(height => height >= 40), '手機選單應維持可點擊高度');
        assert.ok(mobile.searchWidth >= 300, '手機搜尋框應獨佔一列');
        assert.ok(mobile.filtersWidth >= 300, '手機類型篩選應佔滿寬度');
        assert.ok(mobile.bodyOverflow <= 1, '手機不應出現水平溢出');

        await page.setViewport({ width: 1280, height: 900 });
        await page.waitForFunction(() => innerWidth === 1280);
        const desktop = await page.evaluate(() => ({
            navDisplay: getComputedStyle(document.querySelector('.console-nav')).display,
            bodyOverflow: document.documentElement.scrollWidth - innerWidth
        }));
        assert.equal(desktop.navDisplay, 'flex', '桌面選單應恢復橫向排列');
        assert.ok(desktop.bodyOverflow <= 1, '桌面不應出現水平溢出');
        assert.deepEqual(errors, []);
        console.log('Console mobile UI passed: two-column menu, full-width search, no horizontal overflow.');
    } finally {
        await browser?.close();
        await new Promise(resolve => server.close(resolve));
    }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
