const test = require('node:test');
const assert = require('node:assert/strict');
const { makeDb } = require('./fakeDb');
const A = require('./compAthleteService');
const FV = { delete: () => '__DEL__' };
const routes = (n) => Array.from({ length: n }, () => ({}));
const mk = () => makeDb({
  'competitions/c': { status: 'live', categories: [
    { id: 'c1', name: '兒童A組', rounds: { Q: { enabled: true, mode: 'ifsc', routes: routes(4) }, S: { enabled: false }, F: { enabled: true, mode: 'ifsc', routes: routes(4) } } },
    { id: 'c2', name: '成人組', rounds: { Q: { enabled: true, mode: 'rumble', routes: routes(10) }, S: { enabled: false }, F: { enabled: false } } }] },
  'competitions/c/athletes/a1': { name: '王小明', bib: '10', team: '', gender: '男', categoryId: 'c1', participation: { Q: { order: 1 }, F: { order: 2 } } },
  'competitions/c/athletes/a2': { name: '李小華', bib: '2', team: 'X', gender: '女', categoryId: 'c1', participation: { Q: { order: 2 } } },
  'competitions/c/results/Q': { routes: { 0: { a1: { top: true }, a2: { top: false } }, 1: { a1: { top: true } } } },
  'competitions/c/results/F': { routes: { 0: { a1: { top: true } } } },
});
const code = async (p) => { try { await p; } catch (e) { return e.code; } return null; };
const get = (db, p) => db.store.get('competitions/c' + p);

test('新增：出場序接在該組該輪最大之後；驗證', async () => {
  const db = mk();
  const r = await A.addAthlete(db, { compId: 'c', name: ' 新人 ', bib: '5', categoryId: 'c1', round: 'Q', team: 'T', gender: '男' });
  assert.equal(r.order, 3); const a = get(db, '/athletes/' + r.id);
  assert.equal(a.name, '新人'); assert.deepEqual(a.participation, { Q: { order: 3 } }); assert.equal(a.registrationId, null);
  assert.equal(await code(A.addAthlete(db, { compId: 'c', name: '', categoryId: 'c1' })), 'NAME_REQUIRED');
  assert.equal(await code(A.addAthlete(db, { compId: 'c', name: 'x', categoryId: 'zz' })), 'CATEGORY_NOT_FOUND');
  assert.equal(await code(A.addAthlete(db, { compId: 'c', name: 'x', categoryId: 'c1', round: 'S' })), 'ROUND_DISABLED');
  db.store.get('competitions/c').status = 'ended';
  assert.equal(await code(A.addAthlete(db, { compId: 'c', name: 'x', categoryId: 'c1' })), 'COMP_ENDED');
});

test('修改：姓名不可清空；出場序只能改有參加的輪次', async () => {
  const db = mk();
  await A.updateAthlete(db, { compId: 'c', athleteId: 'a1', patch: { name: ' ', bib: '99', orders: { Q: 5 } } });
  const a = get(db, '/athletes/a1'); assert.equal(a.name, '王小明'); assert.equal(a.bib, '99'); assert.equal(a.participation.Q.order, 5); assert.equal(a.participation.F.order, 2);
  assert.equal(await code(A.updateAthlete(db, { compId: 'c', athleteId: 'a2', patch: { orders: { F: 1 } } })), 'NOT_IN_ROUND');
  assert.equal(await code(A.updateAthlete(db, { compId: 'c', athleteId: 'a1', patch: { orders: { Q: 0 } } })), 'INVALID_ORDER');
  assert.equal(await code(A.updateAthlete(db, { compId: 'c', athleteId: 'zz', patch: {} })), 'ATHLETE_NOT_FOUND');
});

test('移除：只退出某輪（刪該輪成績）／整位刪除（刪全部成績）', async () => {
  const db = mk();
  const r1 = await A.removeAthlete(db, { compId: 'c', athleteId: 'a1', round: 'F', FieldValue: FV });
  assert.equal(r1.deleted, false); assert.equal(r1.clearedResults, 1);
  assert.equal(get(db, '/results/F').routes[0].a1, undefined); assert.equal(get(db, '/athletes/a1').participation.F, undefined);
  const r2 = await A.removeAthlete(db, { compId: 'c', athleteId: 'a1', FieldValue: FV });
  assert.equal(r2.deleted, true); assert.equal(r2.clearedResults, 2); assert.ok(!db.store.has('competitions/c/athletes/a1'));
  assert.equal(await code(A.removeAthlete(db, { compId: 'c', athleteId: 'a2', round: 'F', FieldValue: FV })), 'NOT_IN_ROUND');
});

test('重排出場序：依背號（數字感知）、亂數（固定亂數可重現）、略過已結束輪次', async () => {
  const db = mk();
  await A.reorder(db, { compId: 'c', mode: 'bib' });
  assert.equal(get(db, '/athletes/a2').participation.Q.order, 1); assert.equal(get(db, '/athletes/a1').participation.Q.order, 2);
  const fBefore = get(db, '/athletes/a1').participation.F.order;
  get(db, '').categories[0].rounds.F.finished = true;
  await A.reorder(db, { compId: 'c', mode: 'shuffle', rng: () => 0 });
  assert.equal(get(db, '/athletes/a1').participation.F.order, fBefore, '已結束輪次不動');
  assert.equal(await code(A.reorder(db, { compId: 'c', mode: 'x' })), 'INVALID_MODE');
});

test('匯入：更新現有（有填才覆蓋）、新增、各種錯誤、空白組別不誤配', async () => {
  const db = mk();
  const rows = [['背號', '姓名', '組別', '輪次', '隊伍', '性別'],
    ['77', '王小明', '兒童A', '', '', ''], ['', '李小華', '兒童A組', '', 'NewTeam', ''],
    ['8', '陳新', '成人組', '資格賽', '岩館', '男'], ['9', '無組別', '', '資格賽', '', ''], ['9', '亂組', '不存在', 'Q', '', ''],
    ['9', '壞輪次', '成人組', '準決賽', '', ''], ['', '', '', '', '', ''], ['3', '陳新2', '成人組', '決賽', '', '']];
  const r = await A.importAthletes(db, { compId: 'c', rows });
  assert.equal(r.updated, 2); assert.equal(r.added, 1); assert.equal(r.skipped, 4); assert.equal(r.errors.length, 4);
  assert.equal(get(db, '/athletes/a1').bib, '77'); assert.equal(get(db, '/athletes/a1').team, '', '空白不覆蓋');
  assert.equal(get(db, '/athletes/a2').team, 'NewTeam'); assert.equal(get(db, '/athletes/a2').bib, '2');
  const added = [...db.store.entries()].filter(([k, v]) => k.startsWith('competitions/c/athletes/m_') && v.name === '陳新');
  assert.equal(added.length, 1); assert.equal(added[0][1].categoryId, 'c2'); assert.equal(added[0][1].participation.Q.order, 1);
  assert.equal(await code(A.importAthletes(db, { compId: 'c', rows: [['h']] })), 'BAD_FORMAT');
  // 同名兩位都更新
  db.store.set('competitions/c/athletes/a9', { name: '李小華', categoryId: 'c1', participation: { Q: { order: 9 } }, bib: '' });
  const r2 = await A.importAthletes(db, { compId: 'c', rows: [['h'], ['55', '李小華', '兒童A組', '', '', '']] });
  assert.equal(r2.updated, 1); assert.match(r2.errors[0], /2 位同名/); assert.equal(get(db, '/athletes/a9').bib, '55');
});
