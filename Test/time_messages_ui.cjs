/* global window */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { browserPath } = require('./browser_path.cjs');

const ROOT = path.resolve(__dirname, '..');
const TEMP = fs.mkdtempSync(path.join(os.tmpdir(), 'ttw-time-messages-'));

function copy(source, target) {
    fs.copyFileSync(path.join(ROOT, source), path.join(TEMP, target));
}

async function pageFor(browser, localSource = null) {
    fs.rmSync(path.join(TEMP, 'Time.messages.local.js'), { force: true });
    if (localSource !== null) {
        fs.writeFileSync(path.join(TEMP, 'Time.messages.local.js'), localSource, 'utf8');
    }
    const page = await browser.newPage();
    await page.goto(pathToFileURL(path.join(TEMP, 'Time.html')).href, { waitUntil: 'load' });
    return page;
}

async function main() {
    copy('OtherTool/Time.html', 'Time.html');
    copy('OtherTool/Time.messages.example.js', 'Time.messages.example.js');
    let browser;
    try {
        const { default: puppeteer } = await import('puppeteer-core');
        browser = await puppeteer.launch({ executablePath: browserPath(), headless: true });

        const examplePage = await pageFor(browser);
        assert.equal(await examplePage.evaluate(() => Array.isArray(window.TTW_MARQUEE_MESSAGES)), true);
        assert.equal(await examplePage.evaluate(() => window.TTW_MARQUEE_MESSAGES.length), 2);
        await examplePage.close();

        const localPage = await pageFor(browser, "window.TTW_MARQUEE_MESSAGES = ['本地 A', '本地 B'];\n");
        assert.deepEqual(await localPage.evaluate(() => window.TTW_MARQUEE_MESSAGES), ['本地 A', '本地 B']);
        await localPage.close();

        const emptyPage = await pageFor(browser, 'window.TTW_MARQUEE_MESSAGES = [];\n');
        assert.deepEqual(await emptyPage.evaluate(() => window.TTW_MARQUEE_MESSAGES), []);
        assert.equal(await emptyPage.$eval('#Marquee', node => node.classList.contains('visible')), false);
        await emptyPage.close();

        console.log('Time messages UI passed: example, local override, empty disables marquee.');
    } finally {
        await browser?.close();
        fs.rmSync(TEMP, { recursive: true, force: true });
    }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
