/**
 * 將 console 文字整理成可查詢的日誌分類與嚴重度。
 *
 * `level` 是錯誤嚴重度，`category` 是排查主題（TikTok、Socket、AutoClip…）；
 * 兩者分開，避免「[OUT] 內含 AutoClip」只能落在 out 而無法用主題查詢。
 */

const CATEGORY_RULES = [
    ['raw', /^\[RAW\]/i],
    ['member', /\[MEMBER\]|加入了$/i],
    ['autoclip', /\[AutoClip\]|AutoClip|剪輯/i],
    // 過濾與頻率是兩個不同排查主題；必須排在平台與 chat 之前。
    ['throttle', /Throttle|頻率摘要|頻率規則|頻率限制|節流/i],
    ['filter', /過濾器阻擋|FilterBlocked|過濾規則|訊息過濾器|過濾器/i],
    ['pressure', /\[Pressure\]|壓力測試/i],
    ['tiktok', /\[TikTok\]|TikTok|Webcast|signer|簽名|签名|Connected to roomId|直播.*結束|直播間|Stream ended/i],
    ['twitch', /\[Twitch\]|Twitch|G#clip|G#Ad/i],
    ['kick', /\[Kick\]|Kick/i],
    ['youtube', /\[YouTube\]|\[Youtube\]|YouTube|Youtube/i],
    ['odysee', /\[Odysee\]|Odysee/i],
    ['socket', /\[Socket\]|Socket|TCP|endpoint/i],
    ['monitor', /\[Monitor|monitor|監控|載入.*歷史訊息/i],
    ['traffic', /\[Traffic\]|traffic|人流/i],
    ['audience', /\[Audience\]|audience|常客/i],
    ['media', /\[Media|MediaCache|media cache/i],
    ['browser', /\[Browser\]|\[BROWSER\]|browser|瀏覽器/i],
    ['platform', /\[Platform\]|\[PLATFORM\]|平台/i],
    ['transport', /\[Transport\]|\[TRANSPORT\]|收發|ntfy|Bark|STATE View/i],
    ['sponsor', /\[Sponsor\]|sponsor|贊助|AdOverlay/i],
    ['chat', /Chat:|聊天|收到 JSON 訊息|發送 JSON 訊息|StreamMessage/i],
    ['gift', /\[Gift\]|gift|禮物|送禮|送出了|連擊了/i],
    ['like', /喜歡你|點讚|Like累加/i],
    ['viewers', /CacheUserNum|CacheUserList|Viewer Count|userNum|userList/i],
    ['runtime', /\[Runtime\]|\[RUNTIME\]|運行狀態|已停止重連|程式結束|開始收尾|優雅退出|send_messages/i],
    ['diagnostics', /\[Diagnostics\]|\[Diagnostic\]|診斷/i],
    ['keyword', /關鍵字/i],
    ['system', /^\[SYSTEM\]|系統/i],
    ['metrics', /\[METRICS\]|metrics/i],
    ['error', /^\[ERR\]|錯誤|Error/i],
    ['out', /^\[OUT\]/i]
];

/**
 * @param {string} text
 * @returns {string} 主題分類；無法判斷時為 other。
 */
function classifyCategory(text = '') {
    const value = String(text);
    for (const [category, pattern] of CATEGORY_RULES) {
        if (pattern.test(value)) return category;
    }
    return 'other';
}

/**
 * @param {string} text
 * @returns {'error'|'warn'|'info'|'debug'} 適合日誌檢視器的嚴重度。
 */
function classifyLevel(text = '') {
    const value = String(text);
    if (/^\[ERR\]|❌|\b(?:Error|error|Exception|exception|失敗)\b/.test(value)) return 'error';
    if (/⚠️|警告|warn|🚫|頻率規則阻擋|過濾器阻擋/i.test(value)) return 'warn';
    if (/^\[RAW\]|^\[OUT\]|^\[DEBUG\]|debug/i.test(value)) return 'debug';
    return 'info';
}

/**
 * @param {string} text
 * @returns {'main'|'child'|'signer'|'userscript'} 日誌來源。
 */
function classifySource(text = '') {
    const value = String(text);
    if (/^\[OUT\]|^\[ERR\]|^\[RAW\]/.test(value)) return 'child';
    if (/signer|SignServer|签名|簽名/i.test(value)) return 'signer';
    if (/userscript|Tampermonkey/i.test(value)) return 'userscript';
    return 'main';
}

module.exports = { classifyCategory, classifyLevel, classifySource };
