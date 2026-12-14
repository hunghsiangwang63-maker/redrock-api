/**
 * 舊格式（redrock-comp：賽事文件＋成績文件）→ 新統一格式（見 docs/comp-data-model.md）。純函式，不連資料庫。
 *   toNew(comp, scores) → { competition, athletes:[...], results:{ Q|S|F: { routes:{ '路線序':{ 選手代號: 成績 } } } }, report }
 * report 記錄所有「資料被改寫／丟棄／需要人工處理」的地方，遷移時逐項人工確認：
 *   droppedPii       未搬的個資欄位數（phone／email／birthday）
 *   droppedRouteKeys 超出路線數的殘留設定鍵（probNames／probPoints／probTiers）
 *   droppedIfscSkeletons 非 IFSC 模式輪次的成績骨架數
 *   droppedOtherModeResults 與該輪賽制不符的殘留成績（例：改過賽制後遺留的 rumble／spider 資料；統一存放後不能並存）
 *   categoryMoves    同一位報名者在不同組別各有資料（保留各自組別、各一份）
 *   unmatchedJudges／managers  需人工對應到會員／員工帳號的名單（只列姓名，不含密碼雜湊與 Email）
 */
import { RK } from './constants.js';

const PII = ['phone', 'email', 'birthday'];
const SCHED_MAP = { checkIn: ['cs', 'ce'], isolation: ['is', 'ie'], routeChange: ['xs', 'xe'], competition: ['ms', 'me'] };

export function statusFromLegacy(c) {
  if (c.ended === true) return 'ended';
  return c.isActive === false ? 'upcoming' : 'live';
}

const convertSchedule = (s) => {
  if (!s) return null;
  const out = { date: s.date || '' };
  for (const [name, [a, b]] of Object.entries(SCHED_MAP)) out[name] = { start: s[a] || '', end: s[b] || '' };
  out.custom = Array.isArray(s.custom) ? s.custom : [];
  return out;
};

function convertRound(ci, r, rc, finishedRounds, report) {
  if (!rc) return { enabled: false };
  const mode = rc.mode || 'ifsc';
  const n = rc.problems || (mode === 'ifsc' ? 4 : 15);
  const routes = Array.from({ length: n }, (_, i) => {
    const o = {};
    if (rc.probNames && rc.probNames[i] != null && rc.probNames[i] !== '') o.name = rc.probNames[i];
    if (rc.probPoints && rc.probPoints[i] != null && rc.probPoints[i] !== '') o.points = Number(rc.probPoints[i]);
    if (rc.probTiers && rc.probTiers[i] && rc.probTiers[i].length) o.tiers = rc.probTiers[i];
    return o;
  });
  for (const k of ['probNames', 'probPoints', 'probTiers']) for (const idx of Object.keys(rc[k] || {})) if (+idx >= n) report.droppedRouteKeys++;
  const out = { enabled: !!rc.enabled, mode, quota: rc.quota || 0, genderQuota: { male: rc.genderQuota?.male || 0, female: rc.genderQuota?.female || 0 }, finished: !!finishedRounds[`${ci}_${r}`], routes };
  if (rc.pointsPerProblem != null) out.defaultPoints = rc.pointsPerProblem;
  if (rc.defaultTiers) out.defaultTiers = rc.defaultTiers;
  if (rc.spiderTierCount != null) out.tierCount = rc.spiderTierCount;
  return out;
}

export function toNew(comp, scores = {}) {
  const report = { droppedPii: 0, droppedRouteKeys: 0, droppedIfscSkeletons: 0, droppedOtherModeResults: 0, categoryMoves: [], unmatchedJudges: [], managers: [], noOrigId: 0 };
  const fr = comp.finishedRounds || {};
  const categories = (comp.categories || []).map((c, ci) => {
    const rounds = {};
    for (const r of RK) {
      rounds[r] = convertRound(ci, r, c.rounds && c.rounds[r], fr, report);
      const sch = convertSchedule(c.schedule && c.schedule[r]);
      if (sch) rounds[r].schedule = sch;
    }
    return { id: 'c' + (ci + 1), name: c.name, color: c.color || '', rounds };
  });

  // 選手：一人（報名者＋組別）一份
  const byKey = new Map(); const docToNew = {}; const docRound = {};
  const baseOf = (a) => { if (!a.origId) report.noOrigId++; return a.origId || `k:${a.catIdx}|${a.bib || ''}|${a.name || ''}`; };
  const prio = { Q: 0, S: 1, F: 2 };
  const seenCats = {};
  for (const [docId, a] of Object.entries(comp.athletes || {})) {
    const base = baseOf(a); (seenCats[base] ||= new Set()).add(a.catIdx);
    const key = `${base}@${a.catIdx}`;
    let p = byKey.get(key);
    if (!p) {
      const catId = categories[a.catIdx]?.id || 'c' + (a.catIdx + 1);
      p = { id: `${base}_${catId}`, registrationId: a.origId || null, categoryId: catId, bib: '', name: '', gender: '', team: '', practiceGym: '', honorary: false, participation: {}, _p: -1 };
      byKey.set(key, p);
    }
    PII.forEach((f) => { if (a[f] !== undefined && a[f] !== '') report.droppedPii++; });
    if (a.honorary) p.honorary = true;
    p.participation[a.round] = { order: a.order || 0 };
    if ((prio[a.round] ?? 0) >= p._p) { p._p = prio[a.round] ?? 0; p.bib = a.bib || ''; p.name = a.name || ''; p.gender = a.gender || p.gender; p.team = a.team || p.team; p.practiceGym = a.practiceGym || p.practiceGym; }
    docToNew[docId] = p.id; docRound[docId] = a.round;
  }
  for (const [base, cats] of Object.entries(seenCats)) if (cats.size > 1) report.categoryMoves.push({ registrationId: base, categories: [...cats] });
  const athletes = [...byKey.values()].map((p) => { const { _p, ...rest } = p; return rest; });

  // 成績：統一存成「路線→選手」的 map（results[輪次].routes['路線序'][選手代號]＝該模式的成績），
  // 欄位路徑可只更新單一選手單一路線（見 docs/comp-data-model.md §6）。非 IFSC 模式輪次的 IFSC 骨架不搬；全空白的 IFSC 路線不存。
  const modeOf = (ci, r) => (comp.categories[ci]?.rounds?.[r]?.mode) || 'ifsc';
  const results = {}; for (const r of RK) results[r] = { routes: {} };
  const put = (r, pi, id, v) => { ((results[r].routes[pi] ||= {})[id]) = v; };
  const blankIfsc = (p) => !p || (!p.top && !p.zone && !p.tried && !(p.fails > 0) && (p.topAttempts || 1) <= 1 && (p.zoneAttempts || 1) <= 1);
  for (const [docId, a] of Object.entries(comp.athletes || {})) {
    const sc = scores.ifsc?.[docId] ?? scores[docId]; if (!sc || !sc[a.round]) continue;
    if (modeOf(a.catIdx, a.round) !== 'ifsc') { report.droppedIfscSkeletons++; continue; }
    const v = sc[a.round]; const arr = Array.isArray(v) ? v : Object.keys(v).sort((x, y) => x - y).map((k) => v[k]);
    arr.forEach((p, i) => { if (!blankIfsc(p)) put(a.round, i, docToNew[docId], p); });
  }
  for (const r of RK) {
    const sp = scores.spider?.[r]; if (sp) for (const pi of Object.keys(sp)) for (const docId of Object.keys(sp[pi] || {})) {
      if (docRound[docId] !== r) continue; const v = sp[pi][docId];
      if (modeOf(comp.athletes[docId].catIdx, r) !== 'spider') { report.droppedOtherModeResults++; continue; }
      put(r, pi, docToNew[docId], v == null ? [] : Array.isArray(v) ? v : (v > 0 ? [v] : []));
    }
    const ru = scores.rumble?.[r]; if (ru) for (const pi of Object.keys(ru)) {
      const node = ru[pi];
      const okRu = (docId) => docToNew[docId] && comp.athletes[docId].round === r && (modeOf(comp.athletes[docId].catIdx, r) === 'rumble' || (report.droppedOtherModeResults++, false));
      if (Array.isArray(node)) node.forEach((docId) => { if (okRu(docId)) put(r, pi, docToNew[docId], { fails: 0, completed: true }); });
      else for (const docId of Object.keys(node || {})) { if (!okRu(docId)) continue; const e = node[docId]; put(r, pi, docToNew[docId], { fails: (e && e.fails) || 0, completed: !!(e && e.completed) }); }
    }
  }

  // 需人工對應：裁判（只列姓名與位置）、單場管理員（只列姓名）
  const seenJudge = new Set();
  for (const [k, j] of Object.entries(comp.judgeAccounts || {})) {
    if (!j || !j.name || seenJudge.has(j.name)) continue; seenJudge.add(j.name);
    report.unmatchedJudges.push({ name: j.name, positions: Object.keys(comp.judgeAccounts).filter((kk) => comp.judgeAccounts[kk]?.name === j.name) });
  }
  for (const s of Object.values(comp.subAdmins || {})) if (s && s.name) report.managers.push({ name: s.name });

  const competition = {
    meta: { name: comp.eventName || '', createdAt: comp.createdAt || '', redrockCompId: comp.redrockCompId || null, source: comp.source || '' },
    status: statusFromLegacy(comp), scoringOpen: comp.scoringEnabled !== false, listed: comp.visible !== false,
    categories, managers: [], judges: [],
    scheduleEvents: comp.scheduleEvents || [], photoAlbums: comp.photoAlbums || [],
    finalStandings: comp.finalStandings || null, finalStandingsAt: comp.finalStandingsAt || null,
  };
  return { competition, athletes, results, report };
}
