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
            const more = document.getElementById('consoleNavMore');
            const toggle = document.getElementById('consoleNavToggle');
            const links = [...nav.querySelectorAll('a')].filter(link => link.getBoundingClientRect().width > 0);
            const search = document.getElementById('logSearch');
            const filters = document.getElementById('logFilters');
            return {
                navDisplay: getComputedStyle(nav).display,
                navColumns: getComputedStyle(nav).gridTemplateColumns.split(' ').length,
                navHeight: nav.getBoundingClientRect().height,
                linkWidths: [...new Set(links.map(link => Math.round(link.getBoundingClientRect().width)))],
                linkHeights: [...new Set(links.map(link => Math.round(link.getBoundingClientRect().height)))],
                moreDisplay: getComputedStyle(more).display,
                toggleDisplay: getComputedStyle(toggle).display,
                toggleExpanded: toggle.getAttribute('aria-expanded'),
                searchWidth: search.getBoundingClientRect().width,
                filtersWidth: filters.getBoundingClientRect().width,
                bodyOverflow: document.documentElement.scrollWidth - innerWidth
            };
        });
        assert.equal(mobile.navDisplay, 'grid', '手機選單應為整齊的 grid');
        assert.equal(mobile.navColumns, 2, '手機選單應為兩欄');
        assert.ok(mobile.navHeight < 200, '手機選單收合後不應吃滿頁面');
        assert.equal(mobile.linkWidths.length, 1, '主要連結寬度應一致');
        assert.ok(mobile.linkWidths[0] > 100, '主要連結不應被壓縮');
        assert.ok(mobile.linkHeights.every(height => height >= 40), '主要連結應維持可點擊高度');
        assert.equal(mobile.moreDisplay, 'none', '更多功能預設收合');
        assert.equal(mobile.toggleDisplay, 'flex', '手機應顯示更多功能按鈕');
        assert.equal(mobile.toggleExpanded, 'false');
        assert.ok(mobile.searchWidth >= 300, '手機搜尋框應獨佔一列');
        assert.ok(mobile.filtersWidth >= 300, '手機類型篩選應佔滿寬度');
        assert.ok(mobile.bodyOverflow <= 1, '手機不應出現水平溢出');

        await page.click('#consoleNavToggle');
        const expanded = await page.evaluate(() => {
            const nav = document.querySelector('.console-nav');
            const more = document.getElementById('consoleNavMore');
            const toggle = document.getElementById('consoleNavToggle');
            const links = [...nav.querySelectorAll('a')].filter(link => link.getBoundingClientRect().width > 0);
            return {
                moreDisplay: getComputedStyle(more).display,
                toggleExpanded: toggle.getAttribute('aria-expanded'),
                visibleLinks: links.length,
                linkWidths: [...new Set(links.map(link => Math.round(link.getBoundingClientRect().width)))],
                panelScrollable: more.scrollHeight > more.clientHeight,
                logHeight: document.getElementById('logScroll').getBoundingClientRect().height,
                bodyOverflow: document.documentElement.scrollWidth - innerWidth
            };
        });
        assert.equal(expanded.moreDisplay, 'grid', '更多功能展開後應為分類 grid');
        assert.equal(expanded.toggleExpanded, 'true');
        assert.equal(expanded.visibleLinks, 15, '展開後應顯示全部功能連結');
        assert.equal(expanded.linkWidths.length, 1, '展開後連結寬度仍應一致');
        assert.equal(expanded.panelScrollable, true, '展開後選單應可在自己的區域內捲動');
        assert.ok(expanded.logHeight > 80, '展開選單後仍應保留可用的日誌區');
        assert.ok(expanded.bodyOverflow <= 1, '展開後不應出現水平溢出');
        await page.click('#consoleNavToggle');
        assert.equal(await page.$eval('#consoleNavToggle', node => node.getAttribute('aria-expanded')), 'false');

        await page.setViewport({ width: 1280, height: 900 });
        await page.waitForFunction(() => innerWidth === 1280);
        const desktop = await page.evaluate(() => ({
            navDisplay: getComputedStyle(document.querySelector('.console-nav')).display,
            moreDisplay: getComputedStyle(document.getElementById('consoleNavMore')).display,
            toggleDisplay: getComputedStyle(document.getElementById('consoleNavToggle')).display,
            visibleLinks: [...document.querySelectorAll('.console-nav a')].filter(link => link.getBoundingClientRect().width > 0).length,
            bodyOverflow: document.documentElement.scrollWidth - innerWidth
        }));
        assert.equal(desktop.navDisplay, 'flex', '桌面選單應恢復橫向排列');
        assert.equal(desktop.moreDisplay, 'contents', '桌面應直接展開所有功能');
        assert.equal(desktop.toggleDisplay, 'none', '桌面不顯示更多功能按鈕');
        assert.equal(desktop.visibleLinks, 15, '桌面應顯示全部功能連結');
        assert.ok(desktop.bodyOverflow <= 1, '桌面不應出現水平溢出');
        assert.deepEqual(errors, []);
        console.log('Console mobile UI passed: collapsed grouped menu, expandable links, full-width search, no horizontal overflow.');
    } finally {
        await browser?.close();
        await new Promise(resolve => server.close(resolve));
    }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
