const test = require('node:test');
const assert = require('node:assert/strict');
const { makeDb } = require('./fakeDb');
const L = require('./compLifecycleService');
const code = async (p) => { try { await p; } catch (e) { return e.code; } return null; };
const sa = { id: 'x', name: '總', role: 'super_admin' }, gm = { id: 'y', name: '館', role: 'gym_manager' }, pt = { id: 'z', role: 'part_time' };
const seed = () => makeDb({
  'competitions/c': { meta: { name: '測試賽' }, status: 'live', categories: [{ id: 'c1', name: 'A', rounds: { Q: { enabled: true, mode: 'ifsc', finished: true, routes: [{ name: 'B1' }], schedule: { date: '2026-12-20' } }, S: { enabled: false }, F: { enabled: true, mode: 'ifsc', finished: false } } }], seats: [{ id: 's1' }], managers: [{ staffId: 'm' }], scheduleEvents: [{ title: '頒獎' }], photoAlbums: [{ url: 'https://x' }], teamMode: { enabled: true } },
  'competitions/c/athletes/a1': { name: 'x' }, 'competitions/c/results/Q': { routes: {} }, 'competitions/c/seatPrivate/s1': { v: 1 }, 'competitions/c/audit/k1': {},
  'competitions/other': { meta: { name: '別場' } }, 'competitions/other/athletes/a9': {},
});

test('刪除賽事：只有總管理者、要輸入名稱、連同子集合一起刪、不影響別場', async () => {
  const db = seed();
  assert.equal(await code(L.deleteCompetition(db, { compId: 'c', confirmName: '測試賽', actor: gm })), 'FORBIDDEN');
  assert.equal(await code(L.deleteCompetition(db, { compId: 'c', confirmName: '亂打', actor: sa })), 'CONFIRM_NAME_MISMATCH');
  assert.equal(await code(L.deleteCompetition(db, { compId: 'nope', confirmName: 'x', actor: sa })), 'COMP_NOT_FOUND');
  assert.ok(db.store.has('competitions/c'));
  const r = await L.deleteCompetition(db, { compId: 'c', confirmName: ' 測試賽 ', actor: sa });
  assert.equal(r.deleted, true); assert.equal(r.subDocs, 4);
  assert.deepEqual([...db.store.keys()].filter((k) => k.startsWith('competitions/c')), []);
  assert.ok(db.store.has('competitions/other') && db.store.has('competitions/other/athletes/a9'));
});

test('複製賽事：只帶組別、流程表、隊賽參數；輪次回到未結束；不帶選手、席位、管理員、成績、相簿', async () => {
  const db = seed();
  assert.equal(await code(L.duplicateCompetition(db, { compId: 'c', actor: pt })), 'FORBIDDEN');
  const r = await L.duplicateCompetition(db, { compId: 'c', name: '新賽', date: '2027-01-01', actor: gm });
  const n = db.store.get(`competitions/${r.id}`);
  assert.equal(n.meta.name, '新賽'); assert.equal(n.meta.date, '2027-01-01'); assert.equal(n.meta.copiedFrom, 'c');
  assert.equal(n.status, 'upcoming'); assert.equal(n.scoringOpen, false); assert.equal(n.listed, false);
  assert.equal(n.categories[0].rounds.Q.finished, false); assert.equal(n.categories[0].rounds.Q.routes[0].name, 'B1');
  assert.deepEqual([n.seats, n.managers, n.photoAlbums], [[], [], []]); assert.equal(n.scheduleEvents[0].title, '頒獎'); assert.equal(n.teamMode.enabled, true);
  assert.equal([...db.store.keys()].filter((k) => k.startsWith(`competitions/${r.id}/`)).length, 0);
  assert.equal(db.store.get('competitions/c').categories[0].rounds.Q.finished, true, '原賽事不受影響');
  assert.equal((await L.duplicateCompetition(db, { compId: 'c', actor: sa })).name, '測試賽（複本）');
});

test('重開輪次：已結束才能重開；賽事已結束不行；已算最終名次者標為過期；寫稽核', async () => {
  const db = seed();
  assert.equal(await code(L.reopenRound(db, { compId: 'c', categoryId: 'c1', round: 'F', actor: sa })), 'NOT_FINISHED');
  assert.equal(await code(L.reopenRound(db, { compId: 'c', categoryId: 'zz', round: 'Q', actor: sa })), 'CATEGORY_NOT_FOUND');
  assert.equal(await code(L.reopenRound(db, { compId: 'c', categoryId: 'c1', round: 'S', actor: sa })), 'ROUND_DISABLED');
  db.store.get('competitions/c').finalStandings = [{ id: 'a1' }];
  const r = await L.reopenRound(db, { compId: 'c', categoryId: 'c1', round: 'Q', actor: sa });
  assert.equal(r.reopened, true); assert.equal(r.finalStandingsStale, true);
  const c = db.store.get('competitions/c'); assert.equal(c.categories[0].rounds.Q.finished, false); assert.equal(c.finalStandingsStale, true);
  assert.ok([...db.store.keys()].some((k) => k.startsWith('competitions/c/audit/o')));
  db.store.get('competitions/c').status = 'ended';
  assert.equal(await code(L.reopenRound(db, { compId: 'c', categoryId: 'c1', round: 'Q', actor: sa })), 'COMP_ENDED');
});
