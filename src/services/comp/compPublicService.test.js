const test = require('node:test'); const assert = require('node:assert/strict');
const { makeDb } = require('./fakeDb'); const P = require('./compPublicService');
const mk = () => makeDb({
  'competitions/a': { meta: { name: '甲賽', date: '2026-12-19' }, status: 'live', listed: true, seats: [{ id: 's1' }], managers: [{ staffId: 'x' }], categories: [{ id: 'c1', name: 'A', rounds: {} }] },
  'competitions/b': { meta: { name: '乙賽', date: '2026-11-01' }, status: 'ended', listed: true, categories: [] },
  'competitions/h': { meta: { name: '隱藏' }, listed: false, categories: [] },
  'competitions/a/athletes/r1': { name: '王', bib: '1', gender: '男', team: 'T', categoryId: 'c1', honorary: false, registrationId: 'REG1', phone: '09', participation: { Q: { order: 1 } } },
  'competitions/a/results/Q': { routes: { 0: { r1: { top: true } } } },
});
test('清單：只列 listed、依日期新到舊；不含席位等', async () => {
  P.clearCache(); const l = await P.listCompetitions(mk());
  assert.deepEqual(l.map((x) => x.id), ['a', 'b']);
});
test('單場：最小資料（無 registrationId／個資／席位／管理員）；隱藏賽事 404；快取', async () => {
  P.clearCache(); const db = mk(); const d = await P.getCompetition(db, 'a');
  const j = JSON.stringify(d); assert.ok(!/REG1|phone|seats|managers|"09"/.test(j));
  assert.equal(d.athletes[0].name, '王'); assert.equal(d.results.Q.routes[0].r1.top, true);
  db.store.get('competitions/a').meta.name = '改名'; assert.equal((await P.getCompetition(db, 'a')).competition.meta.name, '甲賽', '3 秒內走快取');
  P.clearCache(); await assert.rejects(P.getCompetition(db, 'h'), (e) => e.code === 'COMP_NOT_FOUND');
  await assert.rejects(P.getCompetition(db, 'zz'), (e) => e.code === 'COMP_NOT_FOUND');
});

test('演練觀眾資料：只有演練開放才給、讀 practiceResults、不含正式成績', async () => {
  const { makeDb } = require('./fakeDb');
  const db = makeDb({
    'competitions/p': { status: 'live', scoringOpen: false, practiceOpen: true, meta: { name: 'T' }, categories: [], listed: true },
    'competitions/p/athletes/a1': { name: '甲', categoryId: 'c1', participation: { Q: { order: 1 } } },
    'competitions/p/results/Q': { routes: { 0: { a1: { top: true } } } },
    'competitions/p/practiceResults/Q': { routes: { 0: { a1: { zone: true } } } },
  });
  P.clearCache();
  const r = await P.getPracticeCompetition(db, 'p');
  assert.equal(r.practice, true); assert.deepEqual(r.results.Q.routes[0].a1, { zone: true });
  db.store.get('competitions/p').practiceOpen = false; P.clearCache();
  await assert.rejects(P.getPracticeCompetition(db, 'p'), (e) => e.code === 'PRACTICE_CLOSED');
});
