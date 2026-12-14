const test = require('node:test');
const assert = require('node:assert/strict');
const { makeDb } = require('./fakeDb');
const M = require('./compSyncMerged');
const FV = { delete: () => '__DEL__' };
const comp = { id: 'rc1', name: '兒童賽', eventDate: '2026-12-13', divisions: [{ id: 'dA', name: 'A組' }, { id: 'dB', name: 'B組' }] };

test('建立賽事：組別 id＝divisionId；重跑只更新名稱', async () => {
  const db = makeDb(); const r = await M.syncCompEvent(db, comp);
  assert.equal(r.status, 'sent'); const id = r.compDocId;
  const doc = [...db.store.entries()].find(([k]) => k.startsWith('competitions/'))[1];
  assert.deepEqual(doc.categories.map((c) => c.id), ['dA', 'dB']); assert.equal(doc.scoringOpen, false); assert.equal(doc.status, 'upcoming');
  assert.ok(!JSON.stringify(doc).match(/phone|email|birthday/));
});

test('選手：新增帶預設、更新保留 bib／出場序／晉級輪次；不含個資；榮譽標註', async () => {
  const db = makeDb({ 'competitions/x': { meta: {}, categories: [] } });
  const c = { ...comp, compDocId: 'x' };
  const reg = { id: 'r1', memberName: '王小明', gender: 'male', divisionId: 'dB', practiceGym: '新竹紅石', isHonorary: true, birthday: '2015-01-01', phone: '09', email: 'a@b' };
  assert.equal((await M.syncCompAthlete(db, c, reg)).webhookStatus, 'sent');
  const a = db.store.get('competitions/x/athletes/r1');
  assert.equal(a.categoryId, 'dB'); assert.equal(a.gender, '男'); assert.equal(a.team, '新竹紅石・榮譽參賽'); assert.equal(a.honorary, true); assert.deepEqual(a.participation, { Q: { order: 0 } });
  assert.ok(!('birthday' in a) && !('phone' in a) && !('email' in a));
  db.store.get('competitions/x/athletes/r1').bib = '12'; db.store.get('competitions/x/athletes/r1').participation = { Q: { order: 3 }, F: { order: 1 } };
  await M.syncCompAthlete(db, c, { ...reg, memberName: '王小明2', divisionId: 'dA', isHonorary: false });
  const b = db.store.get('competitions/x/athletes/r1');
  assert.equal(b.name, '王小明2'); assert.equal(b.categoryId, 'dA'); assert.equal(b.bib, '12'); assert.deepEqual(b.participation, { Q: { order: 3 }, F: { order: 1 } }); assert.equal(b.honorary, false);
  assert.equal((await M.syncCompAthlete(db, { ...comp }, reg)).webhookStatus, 'failed');
});

test('批次同步與移除（含成績欄位清除）', async () => {
  const db = makeDb({ 'competitions/x': { meta: {} }, 'competitions/x/results/Q': { routes: { 0: { r1: { top: true }, r2: { top: true } } } } });
  const c = { ...comp, compDocId: 'x' };
  const regs = Array.from({ length: 3 }, (_, i) => ({ id: 'r' + (i + 1), memberName: 'N' + i, divisionId: 'dA' }));
  assert.deepEqual(await M.syncAllAthletes(db, c, regs), { synced: 3, failed: 0 });
  await M.removeCompAthlete(db, c, 'r1', FV);
  assert.ok(!db.store.has('competitions/x/athletes/r1')); assert.ok(db.store.has('competitions/x/athletes/r2'));
  assert.equal(db.store.get('competitions/x/results/Q').routes[0].r1, undefined); assert.ok(db.store.get('competitions/x/results/Q').routes[0].r2);
});
