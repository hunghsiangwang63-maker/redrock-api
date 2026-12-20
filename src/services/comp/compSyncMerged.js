/**
 * 紅石報名 → 新版計分資料庫（COMP_DB_MODE=merged 時，由 competitionSyncService 轉呼叫）。介面與舊同步函式一致。
 * 差異：選手一人一份（id＝報名 id，registrationId 同值）；組別 id＝紅石報名的 divisionId（穩定，不再用陣列索引）；
 *       永不寫入 birthday／phone／email；已存在的選手只更新紅石端欄位，保留現場排的 bib、出場序與已晉級的輪次。
 */
const CAT_COLORS = ['#4e8ef7', '#f74e8e', '#2D7D46', '#854F0B', '#533AB7', '#0F6E56', '#A32D2D', '#B5762B'];
const toGenderZh = (g) => {
  const s = String(g || '').toLowerCase().trim();
  if (['male', 'm', '男', '男性'].includes(s)) return '男';
  if (['female', 'f', '女', '女性'].includes(s)) return '女';
  return g || '';
};
const compRef = (store, id) => store.collection('competitions').doc(id);

function mapAthleteNew(competition, reg) {
  const divs = competition.divisions || [];
  const div = divs.find((d) => d.id === reg.divisionId) || divs[0];
  const cf = reg.customFieldValues || {};
  const base = cf.team || cf['隊伍'] || cf['隊伍名稱'] || reg.practiceGym || '';
  return {
    name: reg.memberName || '', gender: toGenderZh(reg.gender || cf.gender || cf['性別'] || ''),
    team: base + (reg.isHonorary ? (base ? '・' : '') + '榮譽參賽' : ''),
    practiceGym: reg.practiceGym || '', honorary: !!reg.isHonorary,
    regTeamName: String(cf.teamName || '').trim(), // 雙人賽：報名時填的隊名（員工建隊時當預設隊名；與建隊後的 teamName 分開存，不會被清除）
    registrationId: reg.id, categoryId: div ? div.id : null,
  };
}

async function syncCompEvent(store, competition) {
  if (competition.compDocId) {
    await compRef(store, competition.compDocId).update({ 'meta.name': competition.name, 'meta.redrockCompId': competition.id, ...(competition.eventDate ? { 'meta.date': competition.eventDate } : {}) });
    return { status: 'sent', compDocId: competition.compDocId };
  }
  const ref = store.collection('competitions').doc();
  const empty = () => ({ Q: { enabled: false }, S: { enabled: false }, F: { enabled: false } });
  await ref.set({
    meta: { name: competition.name, date: competition.eventDate || '', redrockCompId: competition.id, createdAt: new Date().toISOString(), source: 'redrock-sync' },
    status: 'upcoming', scoringOpen: false, listed: true,
    categories: (competition.divisions || []).map((d, i) => ({ id: d.id, name: d.name, color: CAT_COLORS[i % CAT_COLORS.length], rounds: empty() })),
    seats: [], managers: [], scheduleEvents: [], photoAlbums: [],
  });
  return { status: 'sent', compDocId: ref.id };
}

// 單筆或批次共用：existing＝已存在選手 id 集合
function writeOps(store, competition, regs, existing) {
  const ops = [];
  for (const reg of regs) {
    const a = mapAthleteNew(competition, reg); const ref = compRef(store, competition.compDocId).collection('athletes').doc(reg.id);
    if (existing.has(reg.id)) ops.push({ kind: 'update', ref, data: { name: a.name, gender: a.gender, team: a.team, practiceGym: a.practiceGym, regTeamName: a.regTeamName, honorary: a.honorary, registrationId: a.registrationId, categoryId: a.categoryId } });
    else ops.push({ kind: 'set', ref, data: { ...a, bib: '', participation: { Q: { order: 0 } } } });
  }
  return ops;
}
const CH = 400;
async function commit(store, ops) {
  for (let i = 0; i < ops.length; i += CH) {
    const b = store.batch(); ops.slice(i, i + CH).forEach((o) => (o.kind === 'set' ? b.set(o.ref, o.data) : b.update(o.ref, o.data))); await b.commit();
  }
}
async function existingIds(store, compId) { return new Set((await compRef(store, compId).collection('athletes').get()).docs.map((d) => d.id)); }

async function syncCompAthlete(store, competition, registration) {
  if (!competition.compDocId) return { webhookStatus: 'failed', webhookError: '計分系統賽事尚未建立（請先開始對接）' };
  try { await commit(store, writeOps(store, competition, [registration], await existingIds(store, competition.compDocId))); return { webhookStatus: 'sent', webhookSentAt: new Date(), webhookError: null }; }
  catch (e) { return { webhookStatus: 'failed', webhookError: e.message }; }
}
async function syncAllAthletes(store, competition, registrations) {
  if (!competition.compDocId) return { synced: 0, failed: registrations.length, error: '計分系統賽事尚未建立' };
  try { await commit(store, writeOps(store, competition, registrations, await existingIds(store, competition.compDocId))); return { synced: registrations.length, failed: 0 }; }
  catch (e) { return { synced: 0, failed: registrations.length, error: e.message }; }
}
// 取消／退賽：刪選手並清掉其成績欄位（賽事已結束也要能處理取消）
async function removeCompAthlete(store, competition, registrationId, FieldValue) {
  if (!competition.compDocId) return;
  try {
    const cref = compRef(store, competition.compDocId);
    for (const r of ['Q', 'S', 'F']) {
      const rs = await cref.collection('results').doc(r).get(); if (!rs.exists) continue;
      const del = {}; for (const [pi, m] of Object.entries(rs.data().routes || {})) if (m && m[registrationId] !== undefined) del[`routes.${pi}.${registrationId}`] = FieldValue.delete();
      if (Object.keys(del).length) await cref.collection('results').doc(r).update(del);
    }
    await cref.collection('athletes').doc(registrationId).delete();
  } catch (e) { console.error('[計分系統] 移除選手失敗', e.message); }
}

module.exports = { mapAthleteNew, syncCompEvent, syncCompAthlete, syncAllAthletes, removeCompAthlete };
