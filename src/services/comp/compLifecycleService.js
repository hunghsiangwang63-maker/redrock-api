/**
 * 賽事生命週期管理（新計分系統）：刪除賽事、複製賽事當範本、重新開啟已結束的輪次。
 *   刪除：只有總管理者；必須輸入賽事名稱確認；連同所有子集合（選手、成績、席位、稽核、隊伍、決賽事件）一併刪除，不可復原。
 *   複製：只複製組別設定（賽制、路線、名額、賽程時間）、現場流程表與雙人隊賽制參數；不帶選手、裁判席位、成績、相簿，輪次一律回到「尚未結束」。
 *   重開輪次：把某組某輪的「已結束」改回進行中（不動下一輪名單；之後可重新結賽或用「重新計算排名」）。
 */
const fail = (code, message) => { const e = new Error(message || code); e.code = code; return e; };
const SUBS = ['athletes', 'results', 'seatPrivate', 'audit', 'teams', 'teamEvents'];
const compRef = (db, id) => db.collection('competitions').doc(id);

async function deleteAll(db, col) {
  const docs = (await col.get()).docs; let n = 0;
  for (let i = 0; i < docs.length; i += 400) { const b = db.batch(); docs.slice(i, i + 400).forEach((d) => b.delete(col.doc(d.id))); await b.commit(); n += docs.slice(i, i + 400).length; }
  return n;
}

async function deleteCompetition(db, { compId, confirmName, actor }) {
  if (!actor || actor.role !== 'super_admin') throw fail('FORBIDDEN', '只有總管理者可以刪除賽事');
  const ref = compRef(db, compId); const snap = await ref.get(); if (!snap.exists) throw fail('COMP_NOT_FOUND');
  const comp = snap.data(); const name = (comp.meta && comp.meta.name) || '';
  if (!name || String(confirmName || '').trim() !== name) throw fail('CONFIRM_NAME_MISMATCH', '請輸入完整的賽事名稱以確認刪除');
  let cols = SUBS.map((n) => ref.collection(n));
  if (typeof ref.listCollections === 'function') { const real = await ref.listCollections(); const seen = new Set(real.map((c) => c.id)); cols = [...real, ...SUBS.filter((n) => !seen.has(n)).map((n) => ref.collection(n))]; }
  let docs = 0; for (const c of cols) docs += await deleteAll(db, c);
  await ref.delete();
  return { deleted: true, name, subDocs: docs, redrockCompId: (comp.meta && comp.meta.redrockCompId) || null };
}

async function duplicateCompetition(db, { compId, name, date, actor }) {
  if (!actor || !['super_admin', 'gym_manager'].includes(actor.role)) throw fail('FORBIDDEN', '只有總管理者或館長可以複製賽事');
  const snap = await compRef(db, compId).get(); if (!snap.exists) throw fail('COMP_NOT_FOUND');
  const src = snap.data(); const newName = String(name || '').trim() || `${(src.meta && src.meta.name) || '賽事'}（複本）`;
  if (newName.length > 60) throw fail('INVALID_NAME', '賽事名稱不超過 60 字');
  const categories = JSON.parse(JSON.stringify(src.categories || [])).map((c) => {
    Object.keys(c.rounds || {}).forEach((r) => { const rc = c.rounds[r]; if (rc) { rc.finished = false; } });
    return c;
  });
  const ref = db.collection('competitions').doc();
  await ref.set({
    meta: { name: newName, date: String(date || '').trim(), createdAt: new Date().toISOString(), source: 'duplicate', copiedFrom: compId },
    status: 'upcoming', scoringOpen: false, listed: false, categories,
    seats: [], managers: [], scheduleEvents: JSON.parse(JSON.stringify(src.scheduleEvents || [])), photoAlbums: [],
    ...(src.teamMode ? { teamMode: JSON.parse(JSON.stringify(src.teamMode)) } : {}),
  });
  return { id: ref.id, name: newName };
}

async function reopenRound(db, { compId, categoryId, round, actor }) {
  return db.runTransaction(async (tx) => {
    const ref = compRef(db, compId); const cs = await tx.get(ref); if (!cs.exists) throw fail('COMP_NOT_FOUND');
    const comp = cs.data(); if (comp.status === 'ended') throw fail('COMP_ENDED', '賽事已結束，請先在「設定」把狀態調回進行中');
    const ci = (comp.categories || []).findIndex((c) => c.id === categoryId); if (ci < 0) throw fail('CATEGORY_NOT_FOUND');
    const rc = comp.categories[ci].rounds && comp.categories[ci].rounds[round];
    if (!rc || !rc.enabled) throw fail('ROUND_DISABLED');
    if (!rc.finished) throw fail('NOT_FINISHED', '這一輪還沒有結束');
    const categories = comp.categories.map((c, i) => (i !== ci ? c : { ...c, rounds: { ...c.rounds, [round]: { ...c.rounds[round], finished: false } } }));
    const up = { categories }; if (comp.finalStandings) up.finalStandingsStale = true;
    tx.update(ref, up);
    tx.set(ref.collection('audit').doc(`o${Date.now()}_${Math.random().toString(36).slice(2, 7)}`), { type: 'round.reopen', at: new Date().toISOString(), by: actor && actor.id || null, byName: actor && actor.name || null, categoryId, round });
    return { reopened: true, finalStandingsStale: !!comp.finalStandings };
  });
}

module.exports = { deleteCompetition, duplicateCompetition, reopenRound };
