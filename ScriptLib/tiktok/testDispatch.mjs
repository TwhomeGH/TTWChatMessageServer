/**
 * 正規化測試訊息的派發目標。
 * 測試訊息預設只送 Socket／overlay；通知必須明確 opt-in，
 * 避免舊版 TestCenter 或漏帶 testDispatch 的呼叫誤發 Bark／ntfy。
 * @param {unknown} value 原始 testDispatch
 * @returns {{socket: boolean, notify: boolean}}
 */
export function normalizeTestDispatch(value) {
    if (!value || typeof value !== 'object') return { socket: true, notify: false };
    return { socket: value.socket !== false, notify: value.notify === true };
}
