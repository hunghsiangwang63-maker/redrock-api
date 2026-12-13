// 計分引擎常數。輪次依序：資格賽 Q → 準決賽 S → 決賽 F（組別可只啟用其中幾輪）。
export const RK = ['Q', 'S', 'F'];
export const ROUND_NAME = { Q: '資格賽', S: '準決賽', F: '決賽' };
export const MODE = { IFSC: 'ifsc', RUMBLE: 'rumble', SPIDER: 'spider' };
// 沒有成績的選手在「前場次名次」查不到時使用的名次（排最後）
export const NO_RANK = 9999;
// 背號比較：與舊版 index.html 相同（含數字的字串依數值比較）
export const cmpBib = (a, b) => String(a ?? '').localeCompare(String(b ?? ''), undefined, { numeric: true });
