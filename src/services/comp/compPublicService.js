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
    return snaps.map((d) => ({ id: d.id, ...d.data() })).filter((c) => c.listed !== false)
      .map((c) => ({ id: c.id, name: (c.meta && c.meta.name) || '', date: (c.meta && c.meta.date) || '', status: c.status || 'live', categories: (c.categories || []).length, photoAlbums: c.photoAlbums || [] }))
      .sort((a, b) => String(b.date || b.name).localeCompare(String(a.date || a.name)));
  });
}

async function getCompetition(db, id) {
  const first = await hit(`c:${id}`, TTL.live, () => load(db, id));
  if (first.competition.status === 'ended') return hit(`c:${id}:ended`, TTL.ended, () => Promise.resolve(first));
  return first;
}
async function load(db, id) {
  const ref = db.collection('competitions').doc(String(id)); const s = await ref.get();
  if (!s.exists || s.data().listed === false) throw fail('COMP_NOT_FOUND', '找不到賽事');
  const c = s.data();
  const athletes = (await ref.collection('athletes').get()).docs.map((d) => { const a = d.data(); return { id: d.id, name: a.name || '', bib: a.bib || '', gender: a.gender || '', team: a.team || '', categoryId: a.categoryId, honorary: !!a.honorary, participation: a.participation || {} }; });
  const results = {}; for (const r of ['Q', 'S', 'F']) { const rs = await ref.collection('results').doc(r).get(); results[r] = rs.exists ? rs.data() : { routes: {} }; }
  return {
    competition: { meta: c.meta || {}, status: c.status || 'live', categories: c.categories || [], scheduleEvents: c.scheduleEvents || [], photoAlbums: c.photoAlbums || [] },
    athletes, results, serverTime: Date.now(),
  };
}
module.exports = { listCompetitions, getCompetition, clearCache };
