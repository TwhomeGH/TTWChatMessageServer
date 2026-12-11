/**
 * 子程序 stdout 的多行 JSON 物件合併器。
 *
 * TikTok.js 會用 `JSON.stringify(obj, null, 2)` 印出 payload；若逐行寫入日誌，
 * 每個欄位都會變成獨立的 `[OUT]`，分類與搜尋都會被拆散。
 * 這裡只做「把一個完整 JSON 物件收成一筆」，不解析內容。
 */

/**
 * @param {{maxLines?: number, maxChars?: number}} [options]
 * @returns {{push: (rawLine: string) => ({text: string, multiline: boolean}|null), flush: () => ({text: string, multiline: boolean}|null)}}
 */
function createChildOutputAccumulator({ maxLines = 200, maxChars = 65536 } = {}) {
    let block = null;

    function finish() {
        if (!block) return null;
        const text = block.lines.join('\n');
        block = null;
        return { text, multiline: true };
    }

    function push(rawLine) {
        const raw = String(rawLine ?? '').replace(/\r$/, '');
        const line = raw.trim();
        if (!line) return null;

        if (block) {
            block.lines.push(raw);
            block.chars += raw.length + 1;
            // 根層 JSON 的結尾在行首；巢狀物件的 `  }` 不算結束。
            if (/^\}\s*$/.test(raw) || block.lines.length >= maxLines || block.chars >= maxChars) {
                return finish();
            }
            return null;
        }

        // `...: {`、單獨的 `{` 都視為多行物件開始；單行 `{}` 不會匹配。
        if (/\{\s*$/.test(line)) {
            block = { lines: [raw], chars: raw.length + 1 };
            return null;
        }
        return { text: raw, multiline: false };
    }

    return { push, flush: finish };
}

module.exports = { createChildOutputAccumulator };
