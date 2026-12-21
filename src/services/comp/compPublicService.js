/**
 * 觀眾端唯讀資料（免登入）。只回「現場計分必要的最小資料」：選手代號、背號、姓名、性別、隊伍、組別、榮譽參賽、各輪出場序；
 * 不含 registrationId、席位、管理員、稽核、任何個資。記憶體快取（進行中 3 秒、已結束 60 秒、清單 15 秒）以擋住觀眾同時重新整理的流量。
 */
const fail = (code, message) => { const e = new Error(message || code); e.code = code; return e; };
const cache = new Map();
const TTL = { live: 3000, ended: 60000, list: 15000 };
const hit = (k, ttl, fn) => { const c = cache.get(k); const now = Date.now(); if (c && now - c.t < ttl) return c.p; const p = fn().catch((e) => { cache.delete(k); throw e; }); cache.set(k, { t: now, p }); return p; };
const clearCache = () => cache.clear();

async function listCompetitions(db) {
  return hit('list', TTL.list, async () => {
    const snaps = (await db.collection('competitions').get()).docs;
    const list = snaps.map((d) => ({ id: d.id, ...d.data() })).filter((c) => c.listed !== false)
      .map((c) => ({ id: c.id, name: (c.meta && c.meta.name) || '', date: (c.meta && c.meta.date) || '', status: c.status || 'live', categories: (c.categories || []).length, photoAlbums: c.photoAlbums || [] }))
      .sort((a, b) => String(b.date || b.name).localeCompare(String(a.date || a.name)));
    // 各賽事選手人數（比賽清單卡片顯示「N 位選手」；用 count 聚合，不讀整個集合；不支援時略過）
    await Promise.all(list.map(async (c) => { try { const q = db.collection('competitions').doc(c.id).collection('athletes'); if (typeof q.count === 'function') c.athletes = (await q.count().get()).data().count; } catch {} }));
    return list;
  });
}

// 即時版（有 onSnapshot 的資料庫）：讀記憶體即時快取；帶 since（上次拿到的版本）且沒有變動時只回 { v, unchanged:true }
async function getCompetitionLive(db, id, since) {
  const L = require('./compLiveCache'); const l = await L.getLive(db, id);
  const p = l.payload(); if (!p) throw fail('COMP_NOT_FOUND', '找不到賽事');
  if (since != null && Number(since) === p.v) return { v: p.v, unchanged: true };
  return p;
}
async function getCompetition(db, id) {
  const first = await hit(`c:${id}`, TTL.live, () => load(db, id));
  if (first.competition.status === 'ended') return hit(`c:${id}:ended`, TTL.ended, () => Promise.resolve(first));
  return first;
}
async function load(db, id, practice) {
  const ref = db.collection('competitions').doc(String(id)); const s = await ref.get();
  if (!s.exists || s.data().listed === false) throw fail('COMP_NOT_FOUND', '找不到賽事');
  if (practice && s.data().practiceOpen !== true) throw fail('PRACTICE_CLOSED', s.data().scoringOpen === true ? '演練已結束，已進入正式計分' : '目前沒有開放演練');
  const c = s.data();
  const athletes = (await ref.collection('athletes').get()).docs.map((d) => { const a = d.data(); return { id: d.id, name: a.name || '', bib: a.bib || '', gender: a.gender || '', team: a.team || '', categoryId: a.categoryId, honorary: !!a.honorary, participation: a.participation || {} }; });
  const results = {}; for (const r of ['Q', 'S', 'F']) { const rs = await ref.collection(practice ? 'practiceResults' : 'results').doc(r).get(); results[r] = rs.exists ? rs.data() : { routes: {} }; }
  return {
    competition: { meta: c.meta || {}, status: c.status || 'live', categories: c.categories || [], scheduleEvents: c.scheduleEvents || [], photoAlbums: c.photoAlbums || [] },
    athletes, results, serverTime: Date.now(), ...(practice ? { practice: true } : {}),
    ...(c.teamMode && c.teamMode.enabled ? await (async () => {
      const tm = (await ref.collection('teams').get()).docs.map((d) => ({ id: d.id, name: d.data().name, members: d.data().members }));
      const ev = (await ref.collection(practice ? 'practiceTeamEvents' : 'teamEvents').get()).docs.map((d) => d.data()).filter((e) => !e.voided).map((e) => ({ athleteId: e.athleteId, roundId: e.roundId, routeIndex: e.routeIndex, type: e.type, t: e.t }));
      return { teamMode: c.teamMode, teams: tm, teamEvents: ev };
    })() : {}),
  };
}
// 贊助商 Logo：sponsors 集合（員工端管理）；顯示期間為全域設定 sponsors/_settings，未設定或不在期間內＝不顯示；hidden 者不顯示；依 sortOrder、新增先後
async function getSponsors(db, today) {
  return hit('sponsors', TTL.list, async () => {
    const snap = (await db.collection('sponsors').get()).docs; let period = null; const list = [];
    snap.forEach((d) => { if (d.id === '_settings') period = d.data(); else { const sp = d.data(); if (sp.logo && sp.hidden !== true) list.push({ id: d.id, name: sp.name || '', logo: sp.logo, sortOrder: sp.sortOrder, createdAt: sp.createdAt || '' }); } });
    const t = today || new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10); // 台灣日期
    if (!period || !period.startDate || !period.endDate || t < period.startDate || t > period.endDate) return [];
    list.sort((a, b) => { const sa = a.sortOrder != null ? a.sortOrder : 99999, sb = b.sortOrder != null ? b.sortOrder : 99999; if (sa !== sb) return sa - sb; return a.createdAt < b.createdAt ? -1 : 1; });
    return list.map(({ id, name, logo }) => ({ id, name, logo }));
  });
}
// 演練觀眾頁：不走即時快取（只用 3 秒記憶體快取＋前端輪詢）；只有演練開放時才給資料
async function getPracticeCompetition(db, id) { return hit(`p:${id}`, TTL.live, () => load(db, id, true)); }
module.exports = { getPracticeCompetition, listCompetitions, getCompetition, getCompetitionLive, getSponsors, clearCache };
