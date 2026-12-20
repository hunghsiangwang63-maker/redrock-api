/**
 * 雙人隊賽制（2026-12-20）：隊伍、決賽事件（TOP/ZONE/失敗）、隊伍排名。
 * 資料位置（新資料庫）：
 *   competitions/{id}.teamMode          { enabled, femaleBonus, qualifiers, top, zone, penalty }
 *   competitions/{id}/teams/{teamId}    { name, members:[athleteId,athleteId] }
 *   competitions/{id}/teamEvents/{eid}  { athleteId, teamId, roundId, routeIndex, type, t, serverAt, seatId, seatLabel, voided, ... }
 *   初賽沿用 rumble 成績（results/Q.routes.<路線>.<選手>={fails,completed}）；決賽輪 mode='teamfinal'，rc.finalRounds=[{id,name,routes:[路線序]}]。
 * 計分一律用共用引擎（src/comp-engine/team.js），這裡只負責資料存取與授權。
 */
const { loadEngine } = require('./compEngine');
const W = require('./compWrite');

const fail = (code, message) => { const e = new Error(message || code); e.code = code; return e; };
const UNDO_MS = 3 * 60 * 1000;
const EVENT_TYPES = ['fail', 'zone', 'top'];
const cref = (db, id) => db.collection('competitions').doc(String(id));
const isId = (s) => typeof s === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(s);

const DEFAULT_MODE = { enabled: true, femaleBonus: 1.5, qualifiers: 6, top: 25, zone: 10, penalty: 0.1 };
const teamModeOf = (comp) => ({ ...DEFAULT_MODE, ...(comp.teamMode || {}) });

async function listTeams(db, compId) {
  const snap = await cref(db, compId).collection('teams').get();
  return snap.docs.map((d) => ({ id: d.id, ...d.data() })).sort((a, b) => String(a.name).localeCompare(String(b.name), 'zh-Hant'));
}

/** 整批儲存隊伍（取代全部）：每隊恰 2 人、同一人只能在一隊、選手必須存在。 */
async function saveTeams(db, { compId, teams, actor }) {
  if (!Array.isArray(teams) || teams.length > 200) throw fail('INVALID_TEAMS');
  const ref = cref(db, compId); const cs = await ref.get(); if (!cs.exists) throw fail('COMP_NOT_FOUND');
  const aSnap = await ref.collection('athletes').get(); const exist = new Set(aSnap.docs.map((d) => d.id));
  const used = new Map(); const problems = []; const names = new Set(); const out = [];
  teams.forEach((t, i) => {
    const members = Array.isArray(t && t.members) ? t.members.map(String) : [];
    const name = String((t && t.name) || '').trim().slice(0, 40);
    const id = t && t.id && isId(String(t.id)) ? String(t.id) : `t${Date.now().toString(36)}${i}`;
    if (!name) problems.push({ index: i, code: 'NAME_REQUIRED', message: '隊名不可空白' });
    else if (names.has(name)) problems.push({ index: i, code: 'NAME_DUPLICATE', message: `隊名重複：${name}` }); else names.add(name);
    if (members.length !== 2 || members[0] === members[1]) problems.push({ index: i, code: 'NEED_TWO_MEMBERS', message: `「${name}」需要兩位不同的隊員` });
    members.forEach((m) => {
      if (!exist.has(m)) problems.push({ index: i, code: 'ATHLETE_NOT_FOUND', message: `找不到選手 ${m}` });
      else if (used.has(m)) problems.push({ index: i, code: 'ATHLETE_IN_TWO_TEAMS', message: `選手 ${m} 同時在兩個隊伍` }); else used.set(m, id);
    });
    out.push({ id, name, members });
  });
  if (problems.length) { const e = fail('INVALID_TEAMS', '隊伍設定有問題'); e.problems = problems; throw e; }
  const old = await ref.collection('teams').get(); const keep = new Set(out.map((t) => t.id));
  for (const d of old.docs) if (!keep.has(d.id)) await ref.collection('teams').doc(d.id).delete();
  for (const t of out) await ref.collection('teams').doc(t.id).set({ name: t.name, members: t.members, updatedAt: new Date().toISOString() });
  await ref.collection('audit').add({ type: 'teams.save', at: new Date().toISOString(), by: actor && actor.id || null, byName: actor && actor.name || null, count: out.length });
  return { teams: out };
}

async function saveTeamMode(db, { compId, mode, actor }) {
  const ref = cref(db, compId); const cs = await ref.get(); if (!cs.exists) throw fail('COMP_NOT_FOUND');
  const m = mode || {}; const out = { enabled: m.enabled !== false };
  const num = (k, lo, hi) => { if (m[k] === undefined) return; const v = Number(m[k]); if (!isFinite(v) || v < lo || v > hi) throw fail('INVALID_TEAM_MODE', `${k} 超出範圍`); out[k] = v; };
  num('femaleBonus', 1, 5); num('qualifiers', 1, 100); num('top', 0, 1000); num('zone', 0, 1000); num('penalty', 0, 10);
  await ref.update({ teamMode: { ...(cs.data().teamMode || {}), ...out } });
  await ref.collection('audit').add({ type: 'teamMode.save', at: new Date().toISOString(), by: actor && actor.id || null, byName: actor && actor.name || null, mode: out });
  return { teamMode: teamModeOf({ teamMode: { ...(cs.data().teamMode || {}), ...out } }) };
}

const finalRoundOf = (rc, routeIndex) => (rc.finalRounds || []).find((r) => (r.routes || []).includes(routeIndex));

/** 決賽輪設定（找 mode=teamfinal 的輪次）。 */
function findFinal(comp) {
  for (const c of comp.categories || []) for (const [round, rc] of Object.entries(c.rounds || {})) if (rc && rc.enabled && rc.mode === 'teamfinal') return { cat: c, round, rc };
  return null;
}

/** 裁判送出決賽事件（失敗／ZONE／TOP）。clientId 相同＝同一筆（重送不重複）。 */
async function submitTeamEvent(db, { claims, categoryId, round, routeIndex, athleteId, type, deviceTime, clientId }) {
  if (!EVENT_TYPES.includes(type)) throw fail('INVALID_TYPE', '事件類型不正確');
  if (!Number.isInteger(routeIndex) || routeIndex < 0) throw fail('INVALID_ROUTE');
  if (!isId(String(athleteId))) throw fail('INVALID_ATHLETE');
  if (clientId !== undefined && clientId !== null && !isId(String(clientId))) throw fail('INVALID_CLIENT_ID');
  return db.runTransaction(async (tx) => {
    const ref = cref(db, claims.compId); const cs = await tx.get(ref); if (!cs.exists) throw fail('COMP_NOT_FOUND');
    const comp = cs.data(); const seat = (comp.seats || []).find((s) => s.id === claims.seatId); if (!seat) throw fail('SEAT_NOT_FOUND');
    const ps = await tx.get(ref.collection('seatPrivate').doc(claims.seatId));
    if (!ps.exists || ps.data().version !== claims.ver || !ps.data().holder) throw fail('SEAT_REVOKED', '此席位已被改派或作廢，請重新登入');
    const { rc } = W.authorizeResultWrite({ comp, actor: { kind: 'judge', assignments: seat.assignments }, categoryId, round, routeIndex });
    if (rc.mode !== 'teamfinal') throw fail('NOT_TEAM_FINAL', '此輪次不是雙人隊決賽');
    const fr = finalRoundOf(rc, routeIndex); if (!fr) throw fail('ROUTE_NOT_IN_ROUND', '此路線不屬於任何決賽回合');
    const as = await tx.get(ref.collection('athletes').doc(String(athleteId))); if (!as.exists) throw fail('ATHLETE_NOT_FOUND');
    const ath = as.data(); if (ath.categoryId !== categoryId || !(ath.participation && ath.participation[round])) throw fail('ATHLETE_NOT_IN_ROUND', '此選手沒有晉級決賽');
    const teams = await tx.get(ref.collection('teams')); const team = teams.docs.map((d) => ({ id: d.id, ...d.data() })).find((t) => (t.members || []).includes(String(athleteId)));
    if (!team) throw fail('NO_TEAM', '此選手尚未編入隊伍');
    const eid = clientId ? `e_${claims.seatId}_${clientId}` : `e${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    const eref = ref.collection('teamEvents').doc(eid);
    const ex = await tx.get(eref); if (ex.exists) return { event: { id: eid, ...ex.data() }, duplicate: true };
    const now = Date.now(); let t = Number(deviceTime); if (!isFinite(t) || Math.abs(t - now) > 10 * 60 * 1000) t = now; // 裝置時鐘離譜時改用伺服器時間
    const ev = { athleteId: String(athleteId), teamId: team.id, roundId: fr.id, routeIndex, type, t, serverAt: now, seatId: seat.id, seatLabel: seat.label, voided: false };
    tx.set(eref, ev);
    tx.set(ref.collection('audit').doc(`te${now}_${Math.random().toString(36).slice(2, 7)}`), { type: 'teamEvent.judge', at: new Date(now).toISOString(), seatId: seat.id, seatLabel: seat.label, eventId: eid, athleteId: ev.athleteId, roundId: fr.id, routeIndex, eventType: type });
    return { event: { id: eid, ...ev } };
  });
}

/** 裁判撤銷：只能撤銷「同一席位、3 分鐘內、尚未作廢」的事件。 */
async function undoTeamEvent(db, { claims, eventId }) {
  return db.runTransaction(async (tx) => {
    const ref = cref(db, claims.compId); const cs = await tx.get(ref); if (!cs.exists) throw fail('COMP_NOT_FOUND');
    const comp = cs.data(); const seat = (comp.seats || []).find((s) => s.id === claims.seatId); if (!seat) throw fail('SEAT_NOT_FOUND');
    const ps = await tx.get(ref.collection('seatPrivate').doc(claims.seatId));
    if (!ps.exists || ps.data().version !== claims.ver || !ps.data().holder) throw fail('SEAT_REVOKED', '此席位已被改派或作廢，請重新登入');
    if (comp.scoringOpen !== true) throw fail('SCORING_CLOSED');
    const eref = ref.collection('teamEvents').doc(String(eventId)); const es = await tx.get(eref); if (!es.exists) throw fail('EVENT_NOT_FOUND', '找不到這筆紀錄');
    const e = es.data(); if (e.seatId !== claims.seatId) throw fail('NOT_YOUR_EVENT', '只能撤銷自己這一席輸入的紀錄');
    if (e.voided) throw fail('ALREADY_VOIDED', '這筆已撤銷');
    if (Date.now() - e.serverAt > UNDO_MS) throw fail('UNDO_EXPIRED', '超過 3 分鐘，請洽管理員更正');
    tx.update(eref, { voided: true, voidedAt: Date.now(), voidedBy: `seat:${claims.seatId}` });
    tx.set(ref.collection('audit').doc(`tu${Date.now()}_${Math.random().toString(36).slice(2, 7)}`), { type: 'teamEvent.undo', at: new Date().toISOString(), seatId: seat.id, seatLabel: seat.label, eventId: String(eventId) });
    return { voided: true };
  });
}

/** 管理者新增事件（補登／更正）：必填原因、寫稽核；賽事已算過最終名次會標記需重算。 */
async function adminAddTeamEvent(db, { compId, athleteId, routeIndex, type, deviceTime, reason, actor }) {
  if (!reason || !String(reason).trim()) throw fail('REASON_REQUIRED', '更正成績必須填寫原因');
  if (!EVENT_TYPES.includes(type)) throw fail('INVALID_TYPE');
  const ref = cref(db, compId); const cs = await ref.get(); if (!cs.exists) throw fail('COMP_NOT_FOUND');
  const comp = cs.data(); const fin = findFinal(comp); if (!fin) throw fail('NO_TEAM_FINAL', '這場賽事沒有雙人隊決賽輪次');
  const fr = finalRoundOf(fin.rc, routeIndex); if (!fr) throw fail('ROUTE_NOT_IN_ROUND', '此路線不屬於任何決賽回合');
  const teams = await listTeams(db, compId); const team = teams.find((t) => (t.members || []).includes(String(athleteId)));
  if (!team) throw fail('NO_TEAM', '此選手尚未編入隊伍');
  const now = Date.now(); const t = isFinite(Number(deviceTime)) ? Number(deviceTime) : now;
  const eid = `a${now}_${Math.random().toString(36).slice(2, 7)}`;
  const ev = { athleteId: String(athleteId), teamId: team.id, roundId: fr.id, routeIndex, type, t, serverAt: now, seatId: null, seatLabel: '管理員', voided: false, adminBy: actor && actor.id || null, adminReason: String(reason).trim() };
  await ref.collection('teamEvents').doc(eid).set(ev);
  if (comp.finalStandings) await ref.update({ finalStandingsStale: true });
  await ref.collection('audit').add({ type: 'teamEvent.admin_add', at: new Date().toISOString(), by: actor && actor.id || null, byName: actor && actor.name || null, eventId: eid, athleteId: ev.athleteId, roundId: fr.id, routeIndex, eventType: type, reason: ev.adminReason });
  return { event: { id: eid, ...ev } };
}

async function adminVoidTeamEvent(db, { compId, eventId, reason, actor }) {
  if (!reason || !String(reason).trim()) throw fail('REASON_REQUIRED', '更正成績必須填寫原因');
  const ref = cref(db, compId); const cs = await ref.get(); if (!cs.exists) throw fail('COMP_NOT_FOUND');
  const eref = ref.collection('teamEvents').doc(String(eventId)); const es = await eref.get(); if (!es.exists) throw fail('EVENT_NOT_FOUND');
  if (es.data().voided) throw fail('ALREADY_VOIDED', '這筆已撤銷');
  await eref.update({ voided: true, voidedAt: Date.now(), voidedBy: `admin:${actor && actor.id}`, voidReason: String(reason).trim() });
  if (cs.data().finalStandings) await ref.update({ finalStandingsStale: true });
  await ref.collection('audit').add({ type: 'teamEvent.admin_void', at: new Date().toISOString(), by: actor && actor.id || null, byName: actor && actor.name || null, eventId: String(eventId), reason: String(reason).trim() });
  return { voided: true };
}

async function listTeamEvents(db, compId, { includeVoided = false } = {}) {
  const snap = await cref(db, compId).collection('teamEvents').get();
  return snap.docs.map((d) => ({ id: d.id, ...d.data() })).filter((e) => includeVoided || !e.voided).sort((a, b) => (a.t - b.t) || String(a.id).localeCompare(String(b.id)));
}

/**
 * 隊伍排名（初賽＋決賽＋最終名次）。純計算：輸入資料已讀好（也供前端觀眾端用同一引擎重算）。
 * prelim 取第一個 mode=rumble 且啟用 Q 輪的組別（雙人隊賽制只有一個組別）。
 */
async function computeTeamStandings(db, compId) {
  const E = await loadEngine();
  const ref = cref(db, compId); const cs = await ref.get(); if (!cs.exists) throw fail('COMP_NOT_FOUND');
  const comp = cs.data(); const tm = teamModeOf(comp);
  const athletes = (await ref.collection('athletes').get()).docs.map((d) => ({ id: d.id, ...d.data() }));
  const teams = await listTeams(db, compId);
  const qRound = (comp.categories || []).map((c) => ({ c, rc: c.rounds && c.rounds.Q })).find((x) => x.rc && x.rc.enabled && x.rc.mode === 'rumble');
  const out = { teamMode: tm, prelim: [], final: [], overall: [], lineup: [], unassigned: [] };
  const inTeam = new Set(teams.flatMap((t) => t.members));
  out.unassigned = athletes.filter((a) => !inTeam.has(a.id)).map((a) => ({ id: a.id, name: a.name, bib: a.bib }));
  const byId = new Map(athletes.map((a) => [a.id, a]));
  const nameOf = (id) => (byId.get(id) && byId.get(id).name) || id;
  const decorate = (rows) => rows.map((r) => ({ ...r, members: (r.members || []).map((m) => ({ ...m, name: nameOf(m.id), bib: (byId.get(m.id) || {}).bib || '', gender: (byId.get(m.id) || {}).gender || '' })) }));
  let prelim = [];
  if (qRound && teams.length) {
    const rs = await ref.collection('results').doc('Q').get(); const rr = (rs.exists && rs.data().routes) || {};
    const n = (qRound.rc.routes || []).length;
    const routes = Array.from({ length: n }, (_, i) => rr[i] || {});
    const points = (qRound.rc.routes || []).map((r) => (r && r.points != null ? r.points : (qRound.rc.defaultPoints != null ? qRound.rc.defaultPoints : 1000)));
    prelim = E.teamPrelim({ teams, athletes: athletes.filter((a) => a.participation && a.participation.Q).map((a) => ({ id: a.id, gender: a.gender })), routes, routePoints: points, femaleBonus: tm.femaleBonus });
    out.prelim = decorate(prelim);
  }
  const fin = findFinal(comp);
  if (fin && prelim.length) {
    const lineup = E.finalLineup(prelim, tm.qualifiers); out.lineup = lineup;
    const events = (await listTeamEvents(db, compId)).map((e) => ({ athleteId: e.athleteId, round: e.roundId, route: String(e.routeIndex), type: e.type, t: e.t }));
    const cfg = { top: tm.top, zone: tm.zone, penalty: tm.penalty, qualifiers: tm.qualifiers, rounds: (fin.rc.finalRounds || []).map((r) => ({ id: r.id, routes: r.routes.map(String) })) };
    const fteams = lineup.map((l) => { const t = teams.find((x) => x.id === l.teamId); return { id: l.teamId, name: l.name, members: t ? t.members : [], prelimRank: l.prelimRank }; });
    const final = E.teamFinal({ teams: fteams, events, cfg });
    out.final = decorate(final);
    out.overall = E.overallRanking(prelim, final);
  } else out.overall = prelim.map((r) => ({ teamId: r.teamId, name: r.name, rank: r.rank, stage: 'prelim' }));
  return out;
}

module.exports = { teamModeOf, listTeams, saveTeams, saveTeamMode, findFinal, submitTeamEvent, undoTeamEvent, adminAddTeamEvent, adminVoidTeamEvent, listTeamEvents, computeTeamStandings, UNDO_MS };
