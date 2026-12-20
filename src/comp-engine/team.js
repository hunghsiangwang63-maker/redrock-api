/**
 * 雙人隊賽制（初賽共享分數池＋決賽 TOP／ZONE）。純函式，不讀 Firestore，不依賴既有 model，
 * 所以不影響 IFSC／Spider／Rumble 的任何既有行為。輸入輸出都是簡單物件。
 *
 * 初賽（2026-12-19 模擬賽規則，已用當天紙本分數驗證 6 隊全部一致）：
 *   每條路線總分 routePoints（預設 1000）由「完攀者」平分，每條路線先四捨五入成整數再加總；
 *   女選手個人總分 × femaleBonus（預設 1.5）；隊伍分＝兩人加成後分數相加；
 *   嘗試次數只計「有完攀的路線」（失敗數 + 完攀那一次）；同分比隊伍總嘗試次數，少者在前。
 * 決賽：
 *   每回合 2 條路線，選手可中途換路線；選手在該回合的所有嘗試依時間順序合併編號（跨路線累計）。
 *   事件 type：fail＝失敗；zone＝這次到 ZONE 沒到 TOP；top＝這次拿 TOP（含 ZONE）。
 *   到達 ZONE 的嘗試序＝第一次 zone／top 事件的序號；到達 TOP 的嘗試序＝第一次 top 事件的序號。
 *   路線得分：拿 TOP ＝ 25 − 0.1×(TOP 嘗試序−1)；沒 TOP 有 ZONE ＝ 10 − 0.1×(ZONE 嘗試序−1)；都沒有＝0（不扣）。
 *   隊伍每回合每條路線取兩位隊員較高的分，各路線、各回合相加；同分比隊伍總嘗試次數（少者在前），再比初賽名次。
 */
export const TEAM_DEFAULTS = {
  prelim: { routePoints: 1000, femaleBonus: 1.5 },
  final: {
    top: 25, zone: 10, penalty: 0.1, qualifiers: 6,
    rounds: [{ id: 'R1', routes: ['A', 'B'] }, { id: 'R2', routes: ['I', 'J'] }, { id: 'R3', routes: ['H', 'K'] }],
  },
};

export const isFemale = (g) => ['女', 'female', 'F', 'f', 'Female'].includes(g);
const r1 = (x) => Math.round(x * 10) / 10;
const r2 = (x) => Math.round(x * 100) / 100;

// 隊伍排名：分數高→嘗試少→(tieBreak 較小者在前)；全部相同才並列（並列後跳號）
function rankRows(rows, tieKey) {
  rows.sort((a, b) => b.score - a.score || a.attempts - b.attempts || (tieKey ? (a[tieKey] - b[tieKey]) : 0));
  let rank = 0;
  rows.forEach((r, i) => {
    const p = rows[i - 1];
    const same = p && p.score === r.score && p.attempts === r.attempts && (!tieKey || p[tieKey] === r[tieKey]);
    if (!same) rank = i + 1;
    r.rank = rank;
  });
  return rows;
}

/**
 * 初賽個人分。routePoints 可為數字（每條相同）或陣列（每條路線各自的總分）。athletes: [{id, gender}]；routes: [{ [athleteId]: { fails, completed } }]（每條路線一份）。
 * 回傳 Map id → { raw(未加成), score(加成後), attempts, noGender }
 */
export function prelimIndividuals({ athletes, routes, routePoints = TEAM_DEFAULTS.prelim.routePoints, femaleBonus = TEAM_DEFAULTS.prelim.femaleBonus }) {
  const out = new Map(athletes.map((a) => [a.id, { raw: 0, score: 0, attempts: 0, noGender: !a.gender }]));
  routes.forEach((route, ri) => {
    const done = Object.keys(route || {}).filter((id) => route[id] && route[id].completed && out.has(id));
    if (!done.length) return;
    const total = Array.isArray(routePoints) ? (routePoints[ri] != null ? routePoints[ri] : TEAM_DEFAULTS.prelim.routePoints) : routePoints;
    const pts = Math.round(total / done.length);
    done.forEach((id) => { const o = out.get(id); o.raw += pts; o.attempts += (route[id].fails || 0) + 1; });
  });
  athletes.forEach((a) => { const o = out.get(a.id); o.score = isFemale(a.gender) ? r1(o.raw * femaleBonus) : o.raw; });
  return out;
}

/** 初賽隊伍排名。teams: [{id, name, members:[id,id]}] */
export function teamPrelim({ teams, athletes, routes, routePoints, femaleBonus }) {
  const ind = prelimIndividuals({ athletes, routes, routePoints, femaleBonus });
  const rows = teams.map((t) => {
    const members = t.members.map((id) => ({ id, ...(ind.get(id) || { raw: 0, score: 0, attempts: 0 }) }));
    return { teamId: t.id, name: t.name, members, score: r1(members.reduce((s, m) => s + m.score, 0)), attempts: members.reduce((s, m) => s + m.attempts, 0) };
  });
  return rankRows(rows);
}

/**
 * 決賽：單一選手單一回合。events: 該選手該回合所有事件 [{route, type, t, seq?}]，會依 t（再依 seq／輸入順序）排序。
 * 回傳 { attempts, routes: { [route]: { top, zone, topAttempt, zoneAttempt, score } } }
 */
export function finalPlayerRound(events, routeIds, cfg = TEAM_DEFAULTS.final) {
  const ev = events.map((e, i) => ({ ...e, _i: i })).sort((a, b) => (a.t - b.t) || ((a.seq ?? 0) - (b.seq ?? 0)) || (a._i - b._i));
  const routes = {}; routeIds.forEach((r) => { routes[r] = { top: false, zone: false, topAttempt: null, zoneAttempt: null, score: 0 }; });
  let n = 0;
  ev.forEach((e) => {
    const R = routes[e.route]; if (!R) return; // 不在該回合路線上的事件忽略
    n += 1;
    if ((e.type === 'zone' || e.type === 'top') && !R.zone) { R.zone = true; R.zoneAttempt = n; }
    if (e.type === 'top' && !R.top) { R.top = true; R.topAttempt = n; }
  });
  Object.values(routes).forEach((R) => {
    if (R.top) R.score = r2(cfg.top - cfg.penalty * (R.topAttempt - 1));
    else if (R.zone) R.score = r2(cfg.zone - cfg.penalty * (R.zoneAttempt - 1));
  });
  return { attempts: n, routes };
}

/**
 * 決賽隊伍排名。teams: [{id,name,members:[id,id],prelimRank}]；events: [{athleteId, round, route, type, t, seq?}]
 * 回傳每隊 { score, attempts, rounds:[{round, score, routes:{route:{best, by}}}], members:[{id, personalScore, attempts}], rank }
 * personalScore 只供參考（個人各路線得分加總，隊伍分數不是由它加總而來：每條路線取較高者）。
 */
export function teamFinal({ teams, events, cfg = TEAM_DEFAULTS.final }) {
  const rows = teams.map((t) => {
    let total = 0, att = 0; const rounds = []; const personal = Object.fromEntries(t.members.map((m) => [m, { id: m, personalScore: 0, attempts: 0 }]));
    cfg.rounds.forEach((rd) => {
      const per = t.members.map((m) => ({ m, res: finalPlayerRound(events.filter((e) => e.athleteId === m && e.round === rd.id), rd.routes, cfg) }));
      const routes = {}; let rscore = 0;
      rd.routes.forEach((r) => {
        let best = 0, by = null;
        per.forEach(({ m, res }) => { const s = res.routes[r].score; if (s > best) { best = s; by = m; } });
        routes[r] = { best, by }; rscore += best;
        per.forEach(({ m, res }) => { personal[m].personalScore = r2(personal[m].personalScore + res.routes[r].score); });
      });
      per.forEach(({ m, res }) => { personal[m].attempts += res.attempts; att += res.attempts; });
      rounds.push({ round: rd.id, score: r2(rscore), routes }); total += rscore;
    });
    return { teamId: t.id, name: t.name, prelimRank: t.prelimRank ?? 0, score: r2(total), attempts: att, rounds, members: Object.values(personal) };
  });
  return rankRows(rows, 'prelimRank');
}

/** 決賽名單與出場序：初賽排名前 qualifiers 隊晉級（同名次一起晉級），出場序＝初賽排名反序（初賽名次最後者先出場） */
export function finalLineup(prelimRows, qualifiers = TEAM_DEFAULTS.final.qualifiers) {
  const cutoff = prelimRows.length > qualifiers ? prelimRows[qualifiers - 1].rank : Infinity;
  const q = prelimRows.filter((r) => r.rank <= cutoff);
  return q.slice().reverse().map((r, i) => ({ order: i + 1, teamId: r.teamId, name: r.name, prelimRank: r.rank }));
}

/** 最終名次：決賽隊伍依決賽排名；未晉級隊伍排在後面，依初賽排名 */
export function overallRanking(prelimRows, finalRows) {
  const inFinal = new Set(finalRows.map((r) => r.teamId));
  const rest = prelimRows.filter((r) => !inFinal.has(r.teamId));
  return [
    ...finalRows.map((r) => ({ teamId: r.teamId, name: r.name, rank: r.rank, stage: 'final' })),
    ...rest.map((r) => ({ teamId: r.teamId, name: r.name, rank: r.rank, stage: 'prelim' })),
  ];
}

/**
 * 由「賽事文件＋選手＋成績＋隊伍＋決賽事件」一次算出隊伍看板（後端存名次、員工端、觀眾端共用同一份）。
 *   competition：{categories, teamMode}；athletes：[{id,name,bib,gender,participation}]；results：{Q:{routes}}；
 *   teams：[{id,name,members}]；teamEvents：[{athleteId, roundId, routeIndex, type, t}]（已排除作廢）
 */
export function computeBoard({ competition, athletes, results, teams, teamEvents }) {
  const tm = { enabled: true, femaleBonus: 1.5, qualifiers: 6, top: 25, zone: 10, penalty: 0.1, ...(competition.teamMode || {}) };
  const out = { teamMode: tm, prelim: [], final: [], overall: [], lineup: [], unassigned: [] };
  const inTeam = new Set(teams.flatMap((t) => t.members));
  out.unassigned = athletes.filter((a) => !inTeam.has(a.id)).map((a) => ({ id: a.id, name: a.name, bib: a.bib }));
  const byId = new Map(athletes.map((a) => [a.id, a]));
  const decorate = (rows) => rows.map((r) => ({ ...r, members: (r.members || []).map((m) => ({ ...m, name: (byId.get(m.id) || {}).name || m.id, bib: (byId.get(m.id) || {}).bib || '', gender: (byId.get(m.id) || {}).gender || '' })) }));
  const cats = competition.categories || [];
  const q = cats.map((c) => ({ c, rc: c.rounds && c.rounds.Q })).find((x) => x.rc && x.rc.enabled && x.rc.mode === 'rumble');
  let prelim = [];
  if (q && teams.length) {
    const rr = (results && results.Q && results.Q.routes) || {};
    const routes = Array.from({ length: (q.rc.routes || []).length }, (_, i) => rr[i] || {});
    const points = (q.rc.routes || []).map((r) => (r && r.points != null ? r.points : (q.rc.defaultPoints != null ? q.rc.defaultPoints : TEAM_DEFAULTS.prelim.routePoints)));
    prelim = teamPrelim({ teams, athletes: athletes.filter((a) => a.participation && a.participation.Q).map((a) => ({ id: a.id, gender: a.gender })), routes, routePoints: points, femaleBonus: tm.femaleBonus });
    out.prelim = decorate(prelim);
  }
  let fin = null;
  for (const c of cats) for (const [round, rc] of Object.entries(c.rounds || {})) if (!fin && rc && rc.enabled && rc.mode === 'teamfinal') fin = { round, rc };
  if (fin && prelim.length) {
    out.lineup = finalLineup(prelim, tm.qualifiers);
    const cfg = { top: tm.top, zone: tm.zone, penalty: tm.penalty, qualifiers: tm.qualifiers, rounds: (fin.rc.finalRounds || []).map((r) => ({ id: r.id, name: r.name, routes: r.routes.map(String) })) };
    const events = (teamEvents || []).map((e) => ({ athleteId: e.athleteId, round: e.roundId, route: String(e.routeIndex), type: e.type, t: e.t }));
    const fteams = out.lineup.map((l) => { const t = teams.find((x) => x.id === l.teamId); return { id: l.teamId, name: l.name, members: t ? t.members : [], prelimRank: l.prelimRank }; });
    const final = teamFinal({ teams: fteams, events, cfg });
    out.final = decorate(final); out.finalRounds = cfg.rounds;
    out.overall = overallRanking(prelim, final);
  } else out.overall = prelim.map((r) => ({ teamId: r.teamId, name: r.name, rank: r.rank, stage: 'prelim' }));
  return out;
}
