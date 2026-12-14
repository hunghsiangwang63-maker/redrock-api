/**
 * 會員「賽事相簿」：我（含名下子會員）報名過、賽事日期在近期的比賽，有哪些相簿連結。供會員端首頁的「新相簿」提示卡使用。
 * 相簿存在計分系統的賽事文件 photoAlbums：舊模式讀舊計分專案、新模式（COMP_DB_MODE=merged）讀新資料庫。
 * 讀不到（沒對接、無金鑰、查無文件）一律當成沒有相簿，不拋錯。
 */
const defaultReadAlbums = async (compDocId) => {
  const compDb = require('./comp/compDb');
  const store = compDb.isMerged() ? compDb.getCompStore() : require('../config/compFirebase').getCompDb();
  if (!store) return null;
  const d = await store.collection('competitions').doc(compDocId).get();
  return d.exists ? (d.data().photoAlbums || []) : null;
};

async function myAlbums(db, { memberId, days = 60, today, readAlbums = defaultReadAlbums }) {
  const kids = (await db.collection('members').where('parentMemberId', '==', memberId).get()).docs.map((d) => d.id);
  const ids = [memberId, ...kids].slice(0, 10);
  const regSnap = await Promise.all(ids.map((id) => db.collection('competitionRegistrations').where('memberId', '==', id).get()));
  const compIds = [...new Set(regSnap.flatMap((s) => s.docs.map((d) => d.data()).filter((r) => r.status !== 'cancelled' && r.competitionId).map((r) => r.competitionId)))];
  const t = today || new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10);
  const since = new Date(new Date(t).getTime() - days * 86400e3).toISOString().slice(0, 10);
  const out = [];
  for (const cid of compIds) {
    const c = await db.collection('competitions').doc(cid).get(); if (!c.exists) continue;
    const comp = c.data(); if (!comp.compDocId || !comp.eventDate || comp.eventDate < since) continue;
    let albums = null; try { albums = await readAlbums(comp.compDocId); } catch { albums = null; }
    const list = (albums || []).filter((a) => a && a.url && /^https:\/\//.test(a.url)).map((a) => ({ name: a.name || '', url: a.url }));
    if (list.length) out.push({ competitionId: cid, name: comp.name || '', eventDate: comp.eventDate, albums: list });
  }
  return out.sort((a, b) => String(b.eventDate).localeCompare(String(a.eventDate)));
}
module.exports = { myAlbums };
