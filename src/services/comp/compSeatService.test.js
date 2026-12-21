const test = require('node:test');
const assert = require('node:assert/strict');
const jwt = require('jsonwebtoken');
const { makeDb } = require('./fakeDb');
const S = require('./compSeatService');
process.env.JWT_SECRET = 'test-secret';
const FV = { delete: () => '__DEL__' };
const actor = { id: 'st1', name: '管理員', role: 'super_admin' };
const routes = (n) => Array.from({ length: n }, () => ({}));
const mk = () => makeDb({
  'competitions/c': { status: 'live', scoringOpen: true, seats: [], managers: [], categories: [{ id: 'c1', name: 'A', rounds: { Q: { enabled: true, mode: 'ifsc', routes: routes(4) }, S: { enabled: false }, F: { enabled: true, mode: 'spider', routes: routes(12) } } }] },
  'competitions/c/athletes/a1': { categoryId: 'c1', name: '甲', participation: { Q: { order: 1 } } },
  'competitions/c/athletes/a2': { categoryId: 'c1', name: '乙', participation: { F: { order: 1 } } },
});
const code = async (p) => { try { await p; } catch (e) { return e.code; } return null; };
const A = (from, to, round = 'Q') => ({ categoryId: 'c1', round, fromRoute: from, toRoute: to });

test('儲存席位：路線範圍超出路線數整批拒絕；重複名稱拒絕', async () => {
  const db = mk();
  const e = await S.saveSeats(db, { compId: 'c', seats: [{ label: '裁判1', assignments: [A(1, 5)] }], actor }).catch((x) => x);
  assert.equal(e.code, 'INVALID_SEATS'); assert.equal(e.problems[0].code, 'RANGE_EXCEEDS_ROUTES');
  assert.equal(db.store.get('competitions/c').seats.length, 0);
  assert.equal((await S.saveSeats(db, { compId: 'c', seats: [{ label: 'X', assignments: [] }, { label: 'X', assignments: [] }], actor }).catch((x) => x)).problems[0].code, 'DUPLICATE_LABEL');
  const r = await S.saveSeats(db, { compId: 'c', seats: [{ label: '裁判1', assignments: [A(1, 2)] }, { label: '裁判2', assignments: [A(3, 4)] }], actor });
  assert.deepEqual(r.seats.map((s) => s.id), ['s1', 's2']);
  assert.equal(db.store.get('competitions/c/seatPrivate/s1').version, 1);
});

test('改範圍使舊憑證失效；移除席位刪私有資料', async () => {
  const db = mk();
  await S.saveSeats(db, { compId: 'c', seats: [{ label: '裁判1', assignments: [A(1, 4)] }, { label: '裁判2', assignments: [] }], actor });
  const r = await S.saveSeats(db, { compId: 'c', seats: [{ id: 's1', label: '裁判1', assignments: [A(1, 3)] }], actor });
  assert.deepEqual(r.rangeChanged, ['s1']); assert.deepEqual(r.removed, ['s2']);
  assert.equal(db.store.get('competitions/c/seatPrivate/s1').version, 2); assert.ok(!db.store.has('competitions/c/seatPrivate/s2'));
  assert.equal(await code(S.saveSeats(db, { compId: 'c', seats: [{ id: 'zz', label: 'q', assignments: [] }], actor })), 'SEAT_NOT_FOUND');
});

test('臨時代碼：只回傳一次明碼、只存雜湊、換碼使舊碼與舊憑證失效', async () => {
  const db = mk();
  await S.saveSeats(db, { compId: 'c', seats: [{ label: '裁判1', assignments: [A(1, 4)] }], actor });
  const i1 = await S.issueCode(db, { compId: 'c', seatId: 's1', actor });
  assert.equal(i1.code.length, S.CODE_LEN);
  const priv = db.store.get('competitions/c/seatPrivate/s1');
  assert.ok(!JSON.stringify(priv).includes(i1.code)); assert.ok(!JSON.stringify(db.store.get('competitions/c')).includes(i1.code));
  assert.equal(db.store.get('competitions/c').seats[0].held, true);
  const lg = await S.loginCode(db, jwt, { compId: 'c', code: ` ${i1.code.slice(0, 4)}-${i1.code.slice(4).toLowerCase()} ` });
  const claims = S.verifyJudgeToken(jwt, lg.token);
  assert.equal(claims.seatId, 's1'); assert.equal(claims.holder, 'code');
  assert.equal(await code(S.loginCode(db, jwt, { compId: 'c', code: 'AAAAAAAA' })), 'INVALID_CODE');
  assert.equal(await code(S.loginCode(db, jwt, { compId: 'c', code: '123' })), 'INVALID_CODE');
  const i2 = await S.issueCode(db, { compId: 'c', seatId: 's1', actor });
  assert.equal(await code(S.loginCode(db, jwt, { compId: 'c', code: i1.code })), 'INVALID_CODE', '舊碼失效');
  assert.equal(await code(S.submitJudgeResult(db, { claims, categoryId: 'c1', round: 'Q', routeIndex: 0, athleteId: 'a1', payload: { topAttempts: 1, zoneAttempts: 1 }, FieldValue: FV })), 'SEAT_REVOKED', '舊憑證失效');
  await S.revokeSeat(db, { compId: 'c', seatId: 's1', actor });
  assert.equal(await code(S.loginCode(db, jwt, { compId: 'c', code: i2.code })), 'INVALID_CODE', '作廢後代碼失效');
  assert.equal(db.store.get('competitions/c').seats[0].held, false);
});

test('會員持有席位：只有持有人能登入；改派後舊憑證失效', async () => {
  const db = mk();
  await S.saveSeats(db, { compId: 'c', seats: [{ label: '裁判1', assignments: [A(1, 4)] }], actor });
  assert.equal(await code(S.assignMember(db, { compId: 'c', seatId: 's1', memberId: 'm9', actor, memberExists: async () => false })), 'MEMBER_NOT_FOUND');
  await S.assignMember(db, { compId: 'c', seatId: 's1', memberId: 'm1', actor, memberExists: async () => true });
  assert.equal(await code(S.loginMember(db, jwt, { compId: 'c', seatId: 's1', memberId: 'm2' })), 'NOT_SEAT_HOLDER');
  const lg = await S.loginMember(db, jwt, { compId: 'c', seatId: 's1', memberId: 'm1' });
  const claims = S.verifyJudgeToken(jwt, lg.token);
  await S.submitJudgeResult(db, { claims, categoryId: 'c1', round: 'Q', routeIndex: 0, athleteId: 'a1', payload: { top: true, zone: true, topAttempts: 2, zoneAttempts: 1 }, FieldValue: FV });
  assert.equal(db.store.get('competitions/c/results/Q').routes[0].a1.topAttempts, 2);
  const au = [...db.store.entries()].filter(([k]) => k.includes('/audit/') && k.includes('/j'));
  assert.equal(au.length, 1); assert.equal(au[0][1].seatId, 's1'); assert.equal(au[0][1].holderType, 'member');
  await S.assignMember(db, { compId: 'c', seatId: 's1', memberId: 'm2', actor, memberExists: async () => true });
  assert.equal(await code(S.submitJudgeResult(db, { claims, categoryId: 'c1', round: 'Q', routeIndex: 0, athleteId: 'a1', payload: { topAttempts: 1, zoneAttempts: 1 }, FieldValue: FV })), 'SEAT_REVOKED');
});

test('裁判送出成績：範圍、計分開關、輪次結束、賽事結束、選手與輪次', async () => {
  const db = mk();
  await S.saveSeats(db, { compId: 'c', seats: [{ label: '裁判1', assignments: [A(2, 3), A(1, 12, 'F')] }], actor });
  const i = await S.issueCode(db, { compId: 'c', seatId: 's1', actor });
  const claims = S.verifyJudgeToken(jwt, (await S.loginCode(db, jwt, { compId: 'c', code: i.code })).token);
  const sub = (o) => S.submitJudgeResult(db, { claims, categoryId: 'c1', round: 'Q', routeIndex: 1, athleteId: 'a1', payload: { topAttempts: 1, zoneAttempts: 1 }, FieldValue: FV, ...o });
  assert.equal(await code(sub({})), null);
  assert.equal(await code(sub({ routeIndex: 0 })), 'NOT_ASSIGNED');
  assert.equal(await code(sub({ athleteId: 'a2' })), 'ATHLETE_NOT_IN_ROUND');
  assert.equal(await code(sub({ athleteId: 'zz' })), 'ATHLETE_NOT_FOUND');
  const comp = db.store.get('competitions/c');
  comp.scoringOpen = false; assert.equal(await code(sub({})), 'SCORING_CLOSED'); comp.scoringOpen = true;
  comp.categories[0].rounds.Q.finished = true; assert.equal(await code(sub({})), 'ROUND_FINISHED'); comp.categories[0].rounds.Q.finished = false;
  comp.status = 'ended'; assert.equal(await code(sub({})), 'COMP_ENDED');
});

test('Spider：附加嘗試與復原上一次（交易內讀後改）', async () => {
  const db = mk();
  await S.saveSeats(db, { compId: 'c', seats: [{ label: '裁判1', assignments: [A(1, 12, 'F')] }], actor });
  const i = await S.issueCode(db, { compId: 'c', seatId: 's1', actor });
  const claims = S.verifyJudgeToken(jwt, (await S.loginCode(db, jwt, { compId: 'c', code: i.code })).token);
  const sp = (payload) => S.submitJudgeResult(db, { claims, categoryId: 'c1', round: 'F', routeIndex: 2, athleteId: 'a2', payload, FieldValue: FV });
  await sp({ append: 0 }); await sp({ append: 20 }); await sp({ append: 10 });
  assert.deepEqual(db.store.get('competitions/c/results/F').routes[2].a2, [0, 20, 10]);
  await sp({ undoLast: true });
  assert.deepEqual(db.store.get('competitions/c/results/F').routes[2].a2, [0, 20]);
  assert.equal(await code(sp({ foo: 1 })), 'INVALID_RESULT');
  // 暫存後一次送出：先復原最後 1 筆，再附加 1 筆（同一個交易）；每次送出最多附加 1 次嘗試（2026-12-21）
  await sp({ pop: 1, appendMany: [45] });
  assert.deepEqual(db.store.get('competitions/c/results/F').routes[2].a2, [0, 45]);
  assert.equal(await code(sp({ appendMany: [0, 0, 45] })), 'INVALID_RESULT');   // 一次送出多次嘗試 → 拒絕
  assert.deepEqual(db.store.get('competitions/c/results/F').routes[2].a2, [0, 45]);   // 沒有被寫入
  await sp({ appendMany: [10] });
  assert.deepEqual(db.store.get('competitions/c/results/F').routes[2].a2, [0, 45, 10]);
  assert.equal(await code(sp({ pop: 99 })), 'INVALID_RESULT');          // 復原筆數超過已登記
  assert.equal(await code(sp({ appendMany: [] })), 'INVALID_RESULT');   // 什麼都沒改
  assert.equal(await code(sp({ appendMany: ['x'] })), 'INVALID_RESULT');
});

test('賽事管理員指派：權限與員工檢查', async () => {
  const db = mk();
  const lookup = async (id) => ({ s1: { id: 's1', name: '甲', isActive: true }, s2: { id: 's2', name: '乙', isActive: false } }[id] || null);
  assert.equal(await code(S.setManagers(db, { compId: 'c', staffIds: ['s1'], actor: { id: 'x', role: 'part_time' }, lookupStaff: lookup })), 'FORBIDDEN');
  const e = await S.setManagers(db, { compId: 'c', staffIds: ['s1', 's2', 'nope'], actor, lookupStaff: lookup }).catch((x) => x);
  assert.equal(e.code, 'STAFF_NOT_FOUND'); assert.deepEqual(e.notFound, ['s2', 'nope']);
  assert.deepEqual((await S.setManagers(db, { compId: 'c', staffIds: ['s1', 's1'], actor, lookupStaff: lookup })).managers, [{ staffId: 's1', name: '甲' }]);
  assert.deepEqual(db.store.get('competitions/c').managers, [{ staffId: 's1', name: '甲' }]);
});

test('憑證驗證', () => {
  assert.throws(() => S.verifyJudgeToken(jwt, 'abc'), (e) => e.code === 'INVALID_TOKEN');
  assert.throws(() => S.verifyJudgeToken(jwt, jwt.sign({ type: 'member' }, 'test-secret')), (e) => e.code === 'INVALID_TOKEN');
});

test('裁判頁資料：只含被指派範圍，無個資；失效後拒絕', async () => {
  const db = mk();
  await S.saveSeats(db, { compId: 'c', seats: [{ label: '裁判1', assignments: [A(2, 3)] }], actor });
  const i = await S.issueCode(db, { compId: 'c', seatId: 's1', actor });
  const claims = S.verifyJudgeToken(jwt, (await S.loginCode(db, jwt, { compId: 'c', code: i.code })).token);
  await S.submitJudgeResult(db, { claims, categoryId: 'c1', round: 'Q', routeIndex: 1, athleteId: 'a1', payload: { topAttempts: 1, zoneAttempts: 1 }, FieldValue: FV });
  const d = await S.judgeData(db, { claims });
  assert.equal(d.blocks.length, 1); assert.deepEqual(Object.keys(d.blocks[0].results), ['1', '2']); assert.ok(d.blocks[0].results[1].a1);
  assert.deepEqual(d.blocks[0].athletes.map((x) => x.id), ['a1']);
  assert.ok(!JSON.stringify(d).match(/phone|email|birthday|codeHash/));
  await S.revokeSeat(db, { compId: 'c', seatId: 's1', actor });
  assert.equal(await code(S.judgeData(db, { claims })), 'SEAT_REVOKED');
});

test('我的席位：只列出自己持有的席位；賽事結束回空', async () => {
  const db = mk();
  await S.saveSeats(db, { compId: 'c', seats: [{ label: '裁判1', assignments: [A(1, 2)] }, { label: '裁判2', assignments: [A(3, 4)] }, { label: '裁判3', assignments: [] }], actor });
  await S.assignMember(db, { compId: 'c', seatId: 's1', memberId: 'm1', actor, memberExists: async () => true });
  await S.assignMember(db, { compId: 'c', seatId: 's2', memberId: 'm2', actor, memberExists: async () => true });
  await S.issueCode(db, { compId: 'c', seatId: 's3', actor });
  assert.deepEqual((await S.mySeats(db, { compId: 'c', memberId: 'm1' })).seats, [{ id: 's1', label: '裁判1' }]);
  assert.deepEqual((await S.mySeats(db, { compId: 'c', memberId: 'zz' })).seats, []);
  db.store.get('competitions/c').status = 'ended';
  assert.deepEqual((await S.mySeats(db, { compId: 'c', memberId: 'm1' })).seats, []);
});

test('演練模式：寫到獨立 practiceResults、不動正式成績；切換正式後 expectMode 擋下；myActiveSeats', async () => {
  const db = mk();
  await S.saveSeats(db, { compId: 'c', seats: [{ label: '裁判1', assignments: [A(1, 4)] }], actor });
  await S.assignMember(db, { compId: 'c', seatId: 's1', memberId: 'm1', actor, memberExists: async () => true });
  const claims = S.verifyJudgeToken(jwt, (await S.loginMember(db, jwt, { compId: 'c', seatId: 's1', memberId: 'm1' })).token);
  const send = (o) => S.submitJudgeResult(db, { claims, categoryId: 'c1', round: 'Q', routeIndex: 0, athleteId: 'a1', payload: { top: true, zone: true, topAttempts: 1, zoneAttempts: 1 }, FieldValue: FV, ...o });
  const comp = () => db.store.get('competitions/c');
  // 都沒開 → 拒絕
  Object.assign(comp(), { scoringOpen: false, practiceOpen: false });
  assert.equal(await code(send({})), 'SCORING_CLOSED'); assert.deepEqual(await S.myActiveSeats(db, { memberId: 'm1' }), []);
  // 演練開放 → 寫 practiceResults，正式成績不變，沒有稽核
  Object.assign(comp(), { practiceOpen: true });
  const r = await send({ expectMode: 'practice' }); assert.equal(r.mode, 'practice');
  assert.equal(db.store.get('competitions/c/practiceResults/Q').routes[0].a1.topAttempts, 1);
  assert.ok(!db.store.has('competitions/c/results/Q'));
  assert.equal([...db.store.keys()].filter((k) => k.includes('/audit/') && k.includes('/j')).length, 0);
  const jd = await S.judgeData(db, { claims }); assert.equal(jd.comp.mode, 'practice'); assert.ok(jd.blocks[0].results[0].a1);
  const act = await S.myActiveSeats(db, { memberId: 'm1' }); assert.equal(act[0].mode, 'practice'); assert.equal(act[0].seats[0].label, '裁判1');
  assert.deepEqual(await S.myActiveSeats(db, { memberId: 'other' }), []);
  // 自動切換到正式 → 舊頁面（expectMode=practice）被擋，正式成績沒被寫
  Object.assign(comp(), { scoringOpen: true, practiceOpen: false });
  assert.equal(await code(send({ expectMode: 'practice' })), 'MODE_CHANGED'); assert.ok(!db.store.has('competitions/c/results/Q'));
  const r2 = await send({ expectMode: 'live' }); assert.equal(r2.mode, 'live');
  assert.equal(db.store.get('competitions/c/results/Q').routes[0].a1.topAttempts, 1);
  assert.equal((await S.judgeData(db, { claims })).comp.mode, 'live');
});


test('大亂鬥：每次送出最多比目前多 1 次嘗試（後端把關）；撤銷（減少）可以', async () => {
  const db = makeDb({
    'competitions/c': { status: 'live', scoringOpen: true, seats: [], managers: [], categories: [{ id: 'c1', name: 'A', rounds: { Q: { enabled: true, mode: 'rumble', defaultPoints: 1000, routes: routes(10) }, S: { enabled: false }, F: { enabled: false } } }] },
    'competitions/c/athletes/a1': { categoryId: 'c1', name: '甲', participation: { Q: { order: 1 } } },
  });
  await S.saveSeats(db, { compId: 'c', seats: [{ label: '裁判1', assignments: [{ categoryId: 'c1', round: 'Q', fromRoute: 1, toRoute: 10 }] }], actor });
  const claims = S.verifyJudgeToken(jwt, (await S.loginCode(db, jwt, { compId: 'c', code: (await S.issueCode(db, { compId: 'c', seatId: 's1', actor })).code })).token);
  const send = (payload) => S.submitJudgeResult(db, { claims, categoryId: 'c1', round: 'Q', routeIndex: 0, athleteId: 'a1', payload, FieldValue: FV });
  const cur = () => db.store.get('competitions/c/results/Q').routes[0].a1;
  assert.equal(await code(send({ fails: 3, completed: false })), 'ATTEMPTS_LIMIT');          // 第一次就一口氣 3 次 → 拒絕
  await send({ fails: 1, completed: false });                                                    // +1 OK
  await send({ fails: 2, completed: false });                                                    // +1 OK
  assert.equal(await code(send({ fails: 4, completed: false })), 'ATTEMPTS_LIMIT');          // 2 → 4 → 拒絕
  assert.deepEqual(cur(), { fails: 2, completed: false });                                       // 被拒絕的沒有寫入
  assert.equal(await code(send({ fails: 3, completed: true })), 'ATTEMPTS_LIMIT');           // 嘗試 2 → 4（失敗 3 次後完攀）→ 拒絕
  await send({ fails: 2, completed: true });                                                     // 直接完攀＝第 3 次嘗試 OK
  assert.deepEqual(cur(), { fails: 2, completed: true });
  await send({ fails: 2, completed: false });                                                    // 撤銷完攀（減少）OK
  await send({ fails: 1, completed: false });                                                    // 撤銷一次嘗試（減少）OK
  await send({ fails: 0, completed: false });
  await send({ fails: 0, completed: true });                                                     // 第一次就完攀 OK
});
