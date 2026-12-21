/**
 * 新計分資料庫的「欄位級寫入」建構與驗證（純函式，不連資料庫）。
 *
 * 目的：消除舊系統的整份覆寫／整輪陣列覆寫（見 docs/comp-feature-inventory.md B2、B4）——
 *   成績一律存成「輪次文件 results/{round}」裡 routes.<路線序>.<選手代號> 這種欄位路徑，
 *   每次輸入只更新「一位選手在一條路線」，不同裁判、不同選手互不覆蓋。
 *   ※ 路線在文件裡是「以索引字串為鍵的 map」（routes: { "0": {...}, "1": {...} }），不是陣列：
 *     Firestore 不能用欄位路徑更新陣列元素（會被轉成 map），所以新模型刻意用 map。
 *
 * 每個 build* 回傳 { path, value }，呼叫端用 docRef.update({ [path]: value })；
 * 驗證失敗丟 Error（code 屬性＝錯誤代碼，供路由轉 400）。
 */
const MODES = ['ifsc', 'spider', 'rumble', 'teamfinal']; // teamfinal：雙人隊決賽（TOP/ZONE 事件制），成績存在 teamEvents，不走 results
const ROUNDS = ['Q', 'S', 'F'];

const fail = (code, message) => { const e = new Error(message || code); e.code = code; return e; };
const isId = (s) => typeof s === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(s);
const isInt = (n, min, max) => Number.isInteger(n) && n >= min && n <= max;

function checkTarget({ round, routeIndex, routeCount, athleteId }) {
  if (!ROUNDS.includes(round)) throw fail('INVALID_ROUND');
  if (!isInt(routeIndex, 0, 99)) throw fail('INVALID_ROUTE');
  if (routeCount != null && routeIndex >= routeCount) throw fail('ROUTE_OUT_OF_RANGE', `路線 ${routeIndex + 1} 超出此輪路線數 ${routeCount}`);
  if (!isId(athleteId)) throw fail('INVALID_ATHLETE');
}

const resultPath = (routeIndex, athleteId) => `routes.${routeIndex}.${athleteId}`;

/** IFSC：存「一位選手一條路線」的完整物件（與舊版欄位相同）；一致性規則同 ifscEdit。 */
function buildIfscResult(t, p) {
  checkTarget(t);
  if (!p || typeof p !== 'object') throw fail('INVALID_RESULT');
  const v = {
    top: !!p.top, zone: !!p.zone,
    topAttempts: Number(p.topAttempts), zoneAttempts: Number(p.zoneAttempts),
    fails: Number(p.fails || 0), tried: !!p.tried,
  };
  if (!isInt(v.topAttempts, 1, 99) || !isInt(v.zoneAttempts, 1, 99) || !isInt(v.fails, 0, 99)) throw fail('INVALID_ATTEMPTS');
  if (v.top && !v.zone) throw fail('TOP_REQUIRES_ZONE');
  if (v.top && v.topAttempts < v.zoneAttempts) throw fail('TOP_ATTEMPTS_LT_ZONE'); // 只有真的拿到 Top 才檢查（只拿 Zone 時 Top 嘗試維持預設 1 是正常的）
  if (v.top) v.fails = 0;
  if (v.top || v.zone) v.tried = false;
  return { path: resultPath(t.routeIndex, t.athleteId), value: v };
}

/** Spider：整份嘗試分數陣列（每次附加＝呼叫端以交易讀後附加；這裡只驗證分數合法）。 */
function buildSpiderResult(t, attempts, { maxPoints = 1000 } = {}) {
  checkTarget(t);
  if (!Array.isArray(attempts) || attempts.length > 50) throw fail('INVALID_RESULT');
  for (const a of attempts) if (typeof a !== 'number' || !isFinite(a) || a < 0 || a > maxPoints) throw fail('INVALID_POINTS');
  return { path: resultPath(t.routeIndex, t.athleteId), value: attempts };
}

/** Rumble：{ fails, completed }。 */
function buildRumbleResult(t, e) {
  checkTarget(t);
  if (!e || typeof e !== 'object') throw fail('INVALID_RESULT');
  const fails = Number(e.fails || 0);
  if (!isInt(fails, 0, 99)) throw fail('INVALID_ATTEMPTS');
  return { path: resultPath(t.routeIndex, t.athleteId), value: { fails, completed: !!e.completed } };
}

/** 依賽制分派。 */
function buildResult(mode, t, payload, opts) {
  if (!MODES.includes(mode)) throw fail('INVALID_MODE');
  if (mode === 'teamfinal') throw fail('USE_TEAM_EVENT', '雙人隊決賽請使用事件輸入');
  if (mode === 'ifsc') return buildIfscResult(t, payload);
  if (mode === 'spider') return buildSpiderResult(t, payload, opts);
  return buildRumbleResult(t, payload);
}

/** 刪除某選手在某路線的成績（更正用）：回傳需用 FieldValue.delete() 的路徑。 */
const buildResultDeletePath = (t) => { checkTarget(t); return resultPath(t.routeIndex, t.athleteId); };

/**
 * 寫入前的授權／狀態檢查（後端權威，取代舊系統只在前端判斷的鎖定規則）。
 *   comp：賽事文件（status、scoringOpen、categories[].rounds[R].finished/enabled/routes）
 *   actor：{ kind:'manager' } 或 { kind:'judge', assignments:[{categoryId,round,fromRoute,toRoute}] }（路線序 1 起算，含兩端）
 *   回傳該輪路線數（供 checkTarget 用）。
 */
function authorizeResultWrite({ comp, actor, categoryId, round, routeIndex, practice }) {
  if (!comp) throw fail('COMP_NOT_FOUND');
  if (comp.status === 'ended' && actor.kind !== 'manager') throw fail('COMP_ENDED');
  const cat = (comp.categories || []).find((c) => c.id === categoryId);
  if (!cat) throw fail('CATEGORY_NOT_FOUND');
  const rc = cat.rounds && cat.rounds[round];
  if (!rc || !rc.enabled) throw fail('ROUND_DISABLED');
  const routeCount = Array.isArray(rc.routes) ? rc.routes.length : 0;
  if (actor.kind === 'manager') return { routeCount, rc };
  if (actor.kind !== 'judge') throw fail('FORBIDDEN');
  if (comp.scoringOpen !== true) throw fail('SCORING_CLOSED');
  if (rc.finished && !practice) throw fail('ROUND_FINISHED'); // 演練不受「輪次已結賽」限制
  const n = routeIndex + 1;
  const ok = (actor.assignments || []).some((a) => a.categoryId === categoryId && a.round === round && n >= a.fromRoute && n <= a.toRoute);
  if (!ok) throw fail('NOT_ASSIGNED', '此路線不在您的指派範圍');
  return { routeCount, rc };
}

/**
 * 裁判指派驗證（管理頁儲存時即時檢查，避免 12/13「範圍超過路線數」類問題）。
 * 回傳 { ok, problems:[{index, code, message}] }。
 */
function validateJudgeAssignments(comp, judges) {
  const problems = [];
  (judges || []).forEach((j, ji) => {
    (j.assignments || []).forEach((a, ai) => {
      const cat = (comp.categories || []).find((c) => c.id === a.categoryId);
      const rc = cat && cat.rounds && cat.rounds[a.round];
      const where = { index: `${ji}.${ai}` };
      if (!cat || !rc || !rc.enabled) { problems.push({ ...where, code: 'ROUND_DISABLED', message: '指派的組別或輪次不存在或未啟用' }); return; }
      const n = Array.isArray(rc.routes) ? rc.routes.length : 0;
      if (!isInt(a.fromRoute, 1, 99) || !isInt(a.toRoute, 1, 99) || a.fromRoute > a.toRoute) problems.push({ ...where, code: 'INVALID_RANGE', message: '路線範圍不正確' });
      else if (a.toRoute > n) problems.push({ ...where, code: 'RANGE_EXCEEDS_ROUTES', message: `路線 ${a.fromRoute}～${a.toRoute} 超出此輪路線數 ${n}` });
    });
  });
  return { ok: problems.length === 0, problems };
}

/** 輪次設定驗證（沿用舊系統設定頁限制：IFSC 2～6 條、Spider／Rumble 10～20 條；分段 1～3；名額至少 1）。 */
function validateRoundConfig(rc) {
  const errs = [];
  if (!rc || !rc.enabled) return errs;
  if (!MODES.includes(rc.mode)) errs.push('INVALID_MODE');
  const n = Array.isArray(rc.routes) ? rc.routes.length : 0;
  if (rc.mode === 'ifsc' && !isInt(n, 2, 6)) errs.push('IFSC_ROUTES_2_6');
  if (rc.mode === 'teamfinal') {
    if (!isInt(n, 2, 12)) errs.push('TEAMFINAL_ROUTES_2_12');
    const fr = Array.isArray(rc.finalRounds) ? rc.finalRounds : [];
    const used = new Set(); let bad = !fr.length;
    fr.forEach((r) => { if (!r || !r.id || !Array.isArray(r.routes) || !r.routes.length) bad = true; else r.routes.forEach((x) => { if (!isInt(x, 0, n - 1) || used.has(x)) bad = true; used.add(x); }); });
    if (bad) errs.push('TEAMFINAL_ROUNDS_INVALID');
  }
  if ((rc.mode === 'spider' || rc.mode === 'rumble') && !isInt(n, 10, 20)) errs.push('ROUTES_10_20');
  if (rc.mode === 'spider') {
    // 小蜘蛛人（固定分）：每條路線有「0 ＋ 最多三種分數」；分數在定義路線（或輪次預設）時指定
    const okTiers = (t) => t == null || (Array.isArray(t) && t.length >= 1 && t.length <= 3 && t.every((v) => typeof v === 'number' && isFinite(v) && v > 0 && v <= 1000));
    if (rc.tierCount != null && !isInt(rc.tierCount, 1, 3)) errs.push('TIERS_1_3');
    if (!okTiers(rc.defaultTiers) || (Array.isArray(rc.routes) && rc.routes.some((r) => !okTiers(r && r.tiers)))) errs.push('TIERS_1_3');
  }
  if (rc.quota != null && rc.quota !== 0 && !isInt(rc.quota, 1, 999)) errs.push('INVALID_QUOTA');
  const g = rc.genderQuota || {};
  if (rc.quota && ((g.male || 0) + (g.female || 0)) > rc.quota) errs.push('GENDER_QUOTA_EXCEEDS_QUOTA');
  return errs;
}

module.exports = { buildResult, buildIfscResult, buildSpiderResult, buildRumbleResult, buildResultDeletePath, authorizeResultWrite, validateJudgeAssignments, validateRoundConfig, resultPath };
