/**
 * 報名 id → 背號（號碼布）對照。報名名單、報到掃描、保險名冊共用。讀取失敗呼叫端自行吞掉（不阻斷本體）。
 *   舊模式：舊計分專案賽事文件 athletes map（origId＝報名 id）；新模式：新資料庫 athletes 子集合（文件 id＝報名 id）。
 */
const compDb = require('./compDb');

// 回傳 { 報名id: '背號字串' }（沒有背號者不列入）；賽事文件不存在回 null（呼叫端保留「未知」語意）
async function bibsByRegistration(compDocId, { legacyDb } = {}) {
  if (compDb.isMerged()) {
    const store = compDb.getCompStore(); const ref = store.collection('competitions').doc(compDocId);
    if (!(await ref.get()).exists) return null;
    const out = {};
    (await ref.collection('athletes').get()).docs.forEach((d) => { const a = d.data(); const reg = a.registrationId || d.id; if (a && a.bib != null && String(a.bib) !== '') out[reg] = String(a.bib); });
    return out;
  }
  const db = legacyDb || require('../../config/compFirebase').getCompDb();
  const ev = await db.collection('competitions').doc(compDocId).get();
  if (!ev.exists) return null;
  const out = {};
  Object.values(ev.data().athletes || {}).forEach((a) => { if (a && a.origId && a.bib != null && String(a.bib) !== '') out[a.origId] = String(a.bib); });
  return out;
}
module.exports = { bibsByRegistration };
