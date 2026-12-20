/**
 * IFSC 單一路線的「輸入規則」（裁判在彈窗裡按 Zone／Top／失敗次數／嘗試次數時的連動邏輯）。
 * 純函式：輸入目前暫存狀態與動作，回傳新狀態（不修改傳入物件）。逐項對照舊系統
 * redrock-comp/public/index.html 的 modalIfsc*／submitIfscModal／initScoreModalLocal，
 * 並以「直接執行舊程式」的隨機序列測試驗證一致（見 ifscEdit.test.mjs）。
 *
 * 暫存狀態 loc：{ top, zone, topAttempts, zoneAttempts, fails, tried }
 */
export const blankRoute = () => ({ top: false, zone: false, topAttempts: 1, zoneAttempts: 1, fails: 0, tried: false });

/** 由已存的路線資料產生彈窗暫存狀態（欄位缺漏時給預設值）。 */
export function initLocal(p) {
  p = p || {};
  return { top: !!p.top, zone: !!p.zone, topAttempts: p.topAttempts || 1, zoneAttempts: p.zoneAttempts || 1, fails: p.fails || 0, tried: !!p.tried };
}

/** 按 Zone：已 Top 不可動；已 Zone → 取消（嘗試重置 1）；否則達成，達成前失敗次數併入嘗試次數。 */
export function toggleZone(l) {
  const loc = { ...l };
  if (loc.top) return loc;
  if (loc.zone) { loc.zone = false; loc.zoneAttempts = 1; }
  else { loc.zone = true; loc.zoneAttempts = Math.max(loc.zoneAttempts || 1, (loc.fails || 0) + 1); loc.fails = 0; }
  return loc;
}

/**
 * 按 Top：已 Top → 取消（Top 嘗試重置 1，Zone 仍保留）。
 * 未過 Zone 直接 Top：失敗次數併入 Zone 嘗試，Top 嘗試至少等於 Zone 嘗試。
 * 已過 Zone 再 Top：Top 嘗試 ＝ Zone 嘗試 ＋ Zone 後失敗次數 ＋ 1。
 */
export function toggleTop(l) {
  const loc = { ...l };
  if (loc.top) { loc.top = false; loc.topAttempts = 1; return loc; }
  if (!loc.zone) {
    loc.zoneAttempts = Math.max(loc.zoneAttempts || 1, (loc.fails || 0) + 1);
    loc.fails = 0;
    loc.topAttempts = Math.max(loc.topAttempts || 1, loc.zoneAttempts);
  } else if ((loc.fails || 0) > 0) {
    loc.topAttempts = Math.max(loc.topAttempts || 1, loc.zoneAttempts + loc.fails + 1);
    loc.fails = 0;
  }
  loc.top = true; loc.zone = true;
  if (loc.topAttempts < loc.zoneAttempts) loc.topAttempts = loc.zoneAttempts;
  return loc;
}

/**
 * 「Zone 後再試一次 Top」：已拿 Zone、尚未 Top 時，這次攻頂記在「下一次嘗試」。
 * Top 嘗試 ＝ Zone 嘗試 ＋ Zone 後失敗次數 ＋ 1（與 toggleTop 有失敗次數時同一公式，只是沒有失敗也 +1）。
 * 例：第 5 次 Zone、第 6 次 Top → 按一次即得 Top 嘗試 6。不在 Zone 狀態或已 Top 時不動。
 */
export function topAfterZoneRetry(l) {
  const loc = { ...l };
  if (!loc.zone || loc.top) return loc;
  loc.topAttempts = Math.max(loc.topAttempts || 1, loc.zoneAttempts + (loc.fails || 0) + 1);
  loc.fails = 0; loc.top = true;
  return loc;
}

/** 「已嘗試（沒拿到成績）」：只在未過 Zone 時可切換。 */
export function toggleTried(l) {
  const loc = { ...l };
  if (loc.top || loc.zone) return loc;
  loc.tried = !loc.tried;
  return loc;
}

/** 失敗次數 ±d：已 Top 不可改；不得小於 0。 */
export function adjustFails(l, d) {
  const loc = { ...l };
  if (loc.top) return loc;
  loc.fails = Math.max(0, (loc.fails || 0) + d);
  return loc;
}

/** 嘗試次數 ±d（type：'top' | 'zone'）：Top 不得小於 Zone；Zone 不得小於 1，且會把 Top 拉到至少等於 Zone。 */
export function adjustAttempts(l, type, d) {
  const loc = { ...l };
  if (type === 'top') loc.topAttempts = Math.max(loc.zoneAttempts || 1, loc.topAttempts + d);
  if (type === 'zone') {
    loc.zoneAttempts = Math.max(1, loc.zoneAttempts + d);
    if (loc.top && loc.topAttempts < loc.zoneAttempts) loc.topAttempts = loc.zoneAttempts;
  }
  return loc;
}

/** 送出時實際存入的路線資料（Top 時失敗次數歸 0；有 Zone／Top 時 tried 清除）。 */
export function toStored(loc) {
  return { top: loc.top, zone: loc.zone, topAttempts: loc.topAttempts, zoneAttempts: loc.zoneAttempts, fails: loc.top ? 0 : (loc.fails || 0), tried: (loc.top || loc.zone) ? false : !!loc.tried };
}

/** 彈窗「本次預計得分」（Top 25／Zone 10，每多一次嘗試 −0.1）。 */
export function previewScore(loc) {
  if (loc && loc.top) return 25 - Math.max(0, loc.topAttempts - 1) * 0.1;
  if (loc && loc.zone) return 10 - Math.max(0, loc.zoneAttempts - 1) * 0.1;
  return 0;
}

/** 這個動作在目前狀態下是否有作用（供畫面決定按鈕是否可按／隱藏）。 */
export function availability(loc) {
  return {
    canToggleZone: !loc.top,
    canToggleTried: !loc.top && !loc.zone,
    canAdjustFails: !loc.top,
    showTopAttempts: loc.top, showZoneAttempts: loc.zone,
  };
}
