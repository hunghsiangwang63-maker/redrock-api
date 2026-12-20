/**
 * 成績更正（管理者）與最終名次回寫。
 *   correctResult      ：管理者更正「一位選手、一條路線」的成績（或清除），必填原因，寫稽核（誰、何時、舊值、新值）。
 *   computeFinalStandings：賽事「已結束」後，用共用引擎算各組別最終名次，存進賽事文件（取代舊系統的「回寫成績至會員紀錄」第一步）。
 *   finalResultsByRegistration：由已存的最終名次整理成「報名代號 → 名次／參賽人數／組別名稱」（供紅石報名紀錄寫回）。
 * 資料位置：competitions/{id}、/athletes/{id}、/results/{round}（routes.<路線序>.<選手代號>）、/audit/{auto}。
 */
const { loadEngine } = require('./compEngine');
const W = require('./compWrite');

const fail = (code, message) => { const e = new Error(message || code); e.code = code; return e; };

async function correctResult(db, { compId, categoryId, round, routeIndex, athleteId, payload, reason, actor, FieldValue }) {
  if (!reason || !String(reason).trim()) throw fail('REASON_REQUIRED', '更正成績必須填寫原因');
  return db.runTransaction(async (tx) => {
    const compRef = db.collection('competitions').doc(compId);
    const cs = await tx.get(compRef); if (!cs.exists) throw fail('COMP_NOT_FOUND');
    const comp = cs.data();
    const { routeCount, rc } = W.authorizeResultWrite({ comp, actor: { kind: 'manager' }, categoryId, round, routeIndex });
    const as = await tx.get(compRef.collection('athletes').doc(String(athleteId)));
    if (!as.exists) throw fail('ATHLETE_NOT_FOUND');
    const ath = as.data();
    if (ath.categoryId !== categoryId || !(ath.participation && ath.participation[round])) throw fail('ATHLETE_NOT_IN_ROUND', '此選手不在這個組別／輪次');
    const target = { round, routeIndex, routeCount, athleteId };
    const clear = payload === null || payload === undefined;
    const path = clear ? W.buildResultDeletePath(target) : W.buildResult(rc.mode, target, payload).path;
    const value = clear ? null : W.buildResult(rc.mode, target, payload).value;
    const resRef = compRef.collection('results').doc(round);
    const rs = await tx.get(resRef);
    const before = (rs.exists && rs.data().routes && rs.data().routes[routeIndex] && rs.data().routes[routeIndex][athleteId]) ?? null;
    if (!rs.exists) tx.set(resRef, { routes: {} });
    tx.update(resRef, { [path]: clear ? FieldValue.delete() : value });
    if (comp.finalStandings) tx.update(compRef, { finalStandingsStale: true });
    tx.set(compRef.collection('audit').doc(`r${Date.now()}_${Math.random().toString(36).slice(2, 7)}`), {
      type: 'result.correct', at: new Date().toISOString(), by: actor.id || null, byName: actor.name || null,
      categoryId, round, routeIndex, athleteId, athleteName: ath.name || '', mode: rc.mode, before, after: value, reason: String(reason).trim(),
    });
    return { before, after: value, finalStandingsStale: !!comp.finalStandings };
  });
}

async function computeFinalStandings(db, { compId, actor }) {
  const E = await loadEngine();
  const compRef = db.collection('competitions').doc(compId);
  const cs = await compRef.get(); if (!cs.exists) throw fail('COMP_NOT_FOUND');
  const comp = cs.data();
  if (comp.status !== 'ended') throw fail('COMP_NOT_ENDED', '請先將賽事標記為「已結束」，再計算最終名次');
  const athletes = (await compRef.collection('athletes').get()).docs.map((d) => ({ ...d.data(), id: d.id }));
  const results = {};
  for (const r of ['Q', 'S', 'F']) { const s = await compRef.collection('results').doc(r).get(); results[r] = s.exists ? s.data() : { routes: {} }; }
  const finalStandings = {};
  // 雙人隊賽制：名次以「隊」為單位，每位隊員的名次＝所屬隊伍的最終名次，參賽人數＝隊伍數
  if (comp.teamMode && comp.teamMode.enabled) {
    const T = require('./compTeamService'); const st = await T.computeTeamStandings(db, compId);
    const teams = await T.listTeams(db, compId); const byAth = new Map(athletes.map((x) => [x.id, x]));
    const rankOf = new Map(st.overall.map((r) => [r.teamId, r.rank]));
    const cid = (comp.categories[0] && comp.categories[0].id) || 'c1';
    const rows = [];
    teams.forEach((t) => t.members.forEach((m) => { const a = byAth.get(m); rows.push({ athleteId: m, registrationId: a && a.registrationId || null, bib: a && a.bib || '', name: a && a.name || '', rank: rankOf.get(t.id) || null, teamName: t.name }); }));
    if (rows.length) finalStandings[cid] = { participantCount: st.overall.length, results: rows.filter((r) => r.rank != null) };
    const at2 = new Date().toISOString();
    await compRef.update({ finalStandings, finalStandingsAt: at2, finalStandingsStale: false });
    await compRef.collection('audit').add({ type: 'final.compute', at: at2, by: (actor && actor.id) || null, byName: (actor && actor.name) || null, categories: Object.keys(finalStandings).length, team: true });
    return { categories: Object.keys(finalStandings).length, athletes: rows.length, at: at2 };
  }
  const model = E.fromNew({ competition: comp, athletes, results });
  comp.categories.forEach((c, ci) => { const f = E.finalStandings(model, ci); if (f.results.length) finalStandings[c.id] = { participantCount: f.participantCount, results: f.results.map((x) => ({ athleteId: x.id, registrationId: x.origId, bib: x.bib, name: x.name, rank: x.rank })) }; });
  const at = new Date().toISOString();
  await compRef.update({ finalStandings, finalStandingsAt: at, finalStandingsStale: false });
  await compRef.collection('audit').add({ type: 'final.compute', at, by: (actor && actor.id) || null, byName: (actor && actor.name) || null, categories: Object.keys(finalStandings).length });
  return { categories: Object.keys(finalStandings).length, athletes: Object.values(finalStandings).reduce((s, c) => s + c.results.length, 0), at };
}

// 已存的最終名次 → { 報名代號: { rank, participantCount, categoryName } }（現場手動加的選手沒有報名代號，略過）
function finalResultsByRegistration(comp) {
  if (!comp || !comp.finalStandings || !Object.keys(comp.finalStandings).length) return { updated: 0, error: '尚未計算最終名次' };
  if (comp.finalStandingsStale) return { updated: 0, error: '成績在計算最終名次之後被更正，請重新計算最終名次' };
  const out = {};
  for (const [catId, cat] of Object.entries(comp.finalStandings)) {
    const categoryName = (comp.categories || []).find((c) => c.id === catId)?.name || null;
    for (const r of cat.results || []) if (r.registrationId) out[r.registrationId] = { rank: r.rank, participantCount: cat.participantCount, categoryName };
  }
  return { updated: Object.keys(out).length, results: out };
}

module.exports = { correctResult, computeFinalStandings, finalResultsByRegistration };
