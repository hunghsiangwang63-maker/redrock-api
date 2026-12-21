const test = require('node:test');
const assert = require('node:assert/strict');
const { makeDb } = require('./fakeDb');
const T = require('./compTeamService');
const S = require('./compSeatService');
const actor = { id: 'st1', name: '管理員', role: 'super_admin' };
const code = async (p) => { try { await p; } catch (e) { return e.code; } return null; };

const rn = (names) => names.map((name) => ({ name }));
const mk = () => {
  const seed = {
    'competitions/c': {
      status: 'live', scoringOpen: true, managers: [], teamMode: { enabled: true },
      seats: [{ id: 's1', label: 'Danny', held: true, assignments: [{ categoryId: 'c1', round: 'F', fromRoute: 2, toRoute: 2 }, { categoryId: 'c1', round: 'F', fromRoute: 6, toRoute: 6 }] }],
      categories: [{ id: 'c1', name: '不分組', rounds: {
        Q: { enabled: true, mode: 'rumble', defaultPoints: 1000, routes: rn(['q1', 'q2', 'q3', 'q4', 'q5', 'q6', 'q7', 'q8', 'q9', 'q10']) },
        F: { enabled: true, mode: 'teamfinal', routes: rn(['A', 'B', 'I', 'J', 'H', 'K']), finalRounds: [{ id: 'R1', routes: [0, 1] }, { id: 'R2', routes: [2, 3] }, { id: 'R3', routes: [4, 5] }] },
      } }],
    },
    'competitions/c/seatPrivate/s1': { version: 1, holder: { type: 'code' } },
  };
  const ids = ['a1', 'a2', 'a3', 'a4'];
  ids.forEach((id, i) => { seed[`competitions/c/athletes/${id}`] = { categoryId: 'c1', name: '選手' + id, bib: String(100 + i), gender: i === 0 ? '女' : '男', participation: { Q: { order: i }, F: { order: i } } }; });
  // 初賽：10 條路線，a1~a4 全部完攀（每條平分 250）
  const routes = {}; for (let r = 0; r < 10; r++) { routes[r] = {}; ids.forEach((id) => { routes[r][id] = { fails: id === 'a4' ? 1 : 0, completed: true }; }); }
  seed['competitions/c/results/Q'] = { routes };
  return makeDb(seed);
};
const claims = { compId: 'c', seatId: 's1', ver: 1 };
const sub = (db, o) => T.submitTeamEvent(db, { claims, categoryId: 'c1', round: 'F', ...o });

test('儲存隊伍：每隊 2 人、同一人只能一隊、隊名不重複、選手要存在', async () => {
  const db = mk();
  assert.equal((await T.saveTeams(db, { compId: 'c', teams: [{ name: 'X', members: ['a1'] }], actor }).catch((e) => e)).problems[0].code, 'NEED_TWO_MEMBERS');
  assert.equal((await T.saveTeams(db, { compId: 'c', teams: [{ name: 'X', members: ['a1', 'a2'] }, { name: 'Y', members: ['a2', 'a3'] }], actor }).catch((e) => e)).problems[0].code, 'ATHLETE_IN_TWO_TEAMS');
  assert.equal((await T.saveTeams(db, { compId: 'c', teams: [{ name: 'X', members: ['a1', 'zz'] }], actor }).catch((e) => e)).problems[0].code, 'ATHLETE_NOT_FOUND');
  assert.equal((await T.saveTeams(db, { compId: 'c', teams: [{ name: 'X', members: ['a1', 'a2'] }, { name: 'X', members: ['a3', 'a4'] }], actor }).catch((e) => e)).problems[0].code, 'NAME_DUPLICATE');
  const r = await T.saveTeams(db, { compId: 'c', teams: [{ id: 'tA', name: 'A隊', members: ['a1', 'a2'] }, { id: 'tB', name: 'B隊', members: ['a3', 'a4'] }], actor });
  assert.equal(r.teams.length, 2);
  assert.equal(db.store.get('competitions/c/athletes/a1').teamName, 'A隊');
  assert.equal(db.store.get('competitions/c/athletes/a4').teamName, 'B隊');
  // 再存一次拿掉 B 隊 → 文件被刪
  await T.saveTeams(db, { compId: 'c', teams: [{ id: 'tA', name: 'A隊', members: ['a1', 'a2'] }], actor });
  assert.equal(db.store.has('competitions/c/teams/tB'), false);
  assert.equal(db.store.get('competitions/c/athletes/a3').teamName, null); // 解散後清空
});

async function withTeams() {
  const db = mk();
  await T.saveTeams(db, { compId: 'c', teams: [{ id: 'tA', name: 'A隊', members: ['a1', 'a2'] }, { id: 'tB', name: 'B隊', members: ['a3', 'a4'] }], actor });
  return db;
}

test('裁判送決賽事件：寫入含回合、重送同 clientId 不重複、不在指派範圍被擋', async () => {
  const db = await withTeams();
  const r = await sub(db, { routeIndex: 1, athleteId: 'a1', type: 'fail', clientId: 'x1', deviceTime: Date.now() });
  assert.equal(r.event.roundId, 'R1'); assert.equal(r.event.teamId, 'tA');
  assert.equal((await sub(db, { routeIndex: 1, athleteId: 'a1', type: 'fail', clientId: 'x1' })).duplicate, true);
  assert.equal([...db.store.keys()].filter((k) => k.startsWith('competitions/c/teamEvents/')).length, 1);
  assert.equal(await code(sub(db, { routeIndex: 0, athleteId: 'a1', type: 'fail' })), 'NOT_ASSIGNED'); // 路線 A 不在 Danny 的範圍
  assert.equal(await code(sub(db, { routeIndex: 1, athleteId: 'a1', type: 'oops' })), 'INVALID_TYPE');
  assert.equal(await code(sub(db, { routeIndex: 5, athleteId: 'a1', type: 'top' })), null);   // K 在範圍
});

test('未編隊的選手、沒晉級的選手、計分關閉、席位作廢：都被擋', async () => {
  const db = await withTeams();
  db.store.set('competitions/c/athletes/a5', { categoryId: 'c1', name: '無隊', participation: { F: { order: 9 } } });
  assert.equal(await code(sub(db, { routeIndex: 1, athleteId: 'a5', type: 'fail' })), 'NO_TEAM');
  db.store.set('competitions/c/athletes/a6', { categoryId: 'c1', name: '未晉級', participation: { Q: { order: 9 } } });
  assert.equal(await code(sub(db, { routeIndex: 1, athleteId: 'a6', type: 'fail' })), 'ATHLETE_NOT_IN_ROUND');
  db.store.get('competitions/c').scoringOpen = false;
  assert.equal(await code(sub(db, { routeIndex: 1, athleteId: 'a1', type: 'fail' })), 'SCORING_CLOSED');
  db.store.get('competitions/c').scoringOpen = true; db.store.get('competitions/c/seatPrivate/s1').version = 2;
  assert.equal(await code(sub(db, { routeIndex: 1, athleteId: 'a1', type: 'fail' })), 'SEAT_REVOKED');
});

test('撤銷：只能撤自己席位、3 分鐘內；管理員更正要原因', async () => {
  const db = await withTeams();
  const e1 = (await sub(db, { routeIndex: 1, athleteId: 'a1', type: 'fail', clientId: 'u1' })).event;
  assert.equal(await code(T.undoTeamEvent(db, { claims: { ...claims, seatId: 's1' }, eventId: e1.id })), null);
  assert.equal(await code(T.undoTeamEvent(db, { claims, eventId: e1.id })), 'ALREADY_VOIDED');
  const e2 = (await sub(db, { routeIndex: 1, athleteId: 'a1', type: 'fail', clientId: 'u2' })).event;
  db.store.get(`competitions/c/teamEvents/${e2.id}`).serverAt = Date.now() - 4 * 60 * 1000;
  assert.equal(await code(T.undoTeamEvent(db, { claims, eventId: e2.id })), 'UNDO_EXPIRED');
  db.store.get(`competitions/c/teamEvents/${e2.id}`).seatId = 'sX';
  assert.equal(await code(T.undoTeamEvent(db, { claims, eventId: e2.id })), 'NOT_YOUR_EVENT');
  assert.equal(await code(T.adminVoidTeamEvent(db, { compId: 'c', eventId: e2.id, reason: '', actor })), 'REASON_REQUIRED');
  assert.equal(await code(T.adminVoidTeamEvent(db, { compId: 'c', eventId: e2.id, reason: '誤按', actor })), null);
  const add = await T.adminAddTeamEvent(db, { compId: 'c', athleteId: 'a2', routeIndex: 3, type: 'top', reason: '補登', actor });
  assert.equal(add.event.roundId, 'R2');
});

test('隊伍排名：初賽（女子加成）→決賽（跨路線累計）→最終名次，且寫回名次含隊員', async () => {
  const db = await withTeams();
  // 初賽：10 條路線 4 人全完攀 → 每人每條 250 → 2500；a1 女 ×1.5=3750；A隊=3750+2500=6250；B隊=5000（嘗試：B 隊多 10 次）
  const s0 = await T.computeTeamStandings(db, 'c');
  assert.deepEqual(s0.prelim.map((r) => [r.name, r.score]), [['A隊', 6250], ['B隊', 5000]]);
  // 決賽：qualifiers=6 → 兩隊都晉級；出場序＝初賽反序（B 先）
  assert.deepEqual(s0.lineup.map((l) => l.name), ['B隊', 'A隊']);
  await sub(db, { routeIndex: 1, athleteId: 'a3', type: 'top', clientId: 'p1', deviceTime: 1000 });      // B隊 a3 在 B 路線第 1 次 TOP → 25
  await sub(db, { routeIndex: 5, athleteId: 'a4', type: 'fail', clientId: 'p2', deviceTime: 2000 });
  await sub(db, { routeIndex: 5, athleteId: 'a4', type: 'zone', clientId: 'p3', deviceTime: 3000 });    // a4 K 路線第 2 次到 ZONE → 9.9
  await sub(db, { routeIndex: 1, athleteId: 'a1', type: 'zone', clientId: 'p4', deviceTime: 4000 });    // A隊 a1 B 路線 ZONE → 10
  const s = await T.computeTeamStandings(db, 'c');
  assert.deepEqual(s.final.map((r) => [r.name, r.score, r.rank]), [['B隊', 34.9, 1], ['A隊', 10, 2]]);
  assert.deepEqual(s.overall.map((r) => [r.name, r.rank, r.stage]), [['B隊', 1, 'final'], ['A隊', 2, 'final']]);
  // 寫回名次：以隊伍名次為準，每位隊員一筆
  db.store.get('competitions/c').status = 'ended';
  db.store.get('competitions/c/athletes/a1').registrationId = 'reg1';
  const R = require('./compResultService');
  await R.computeFinalStandings(db, { compId: 'c', actor });
  const fs = db.store.get('competitions/c').finalStandings.c1;
  assert.equal(fs.participantCount, 2); assert.equal(fs.results.length, 4);
  assert.equal(fs.results.find((x) => x.athleteId === 'a1').rank, 2); assert.equal(fs.results.find((x) => x.athleteId === 'a3').rank, 1);
  assert.equal(R.finalResultsByRegistration(db.store.get('competitions/c')).results.reg1.rank, 2);
});

test('回合設定驗證：teamfinal 必須有 finalRounds，路線不可重複或超出', () => {
  const W = require('./compWrite');
  const ok = { enabled: true, mode: 'teamfinal', routes: rn(['A', 'B', 'I', 'J', 'H', 'K']), finalRounds: [{ id: 'R1', routes: [0, 1] }] };
  assert.deepEqual(W.validateRoundConfig(ok), []);
  assert.deepEqual(W.validateRoundConfig({ ...ok, finalRounds: [] }), ['TEAMFINAL_ROUNDS_INVALID']);
  assert.deepEqual(W.validateRoundConfig({ ...ok, finalRounds: [{ id: 'R1', routes: [0, 1] }, { id: 'R2', routes: [1, 2] }] }), ['TEAMFINAL_ROUNDS_INVALID']);
  assert.deepEqual(W.validateRoundConfig({ ...ok, finalRounds: [{ id: 'R1', routes: [0, 9] }] }), ['TEAMFINAL_ROUNDS_INVALID']);
});

test('裁判資料：決賽區塊含隊伍與事件；觀眾資料含隊伍但不含已撤銷事件', async () => {
  const db = await withTeams();
  const e = (await sub(db, { routeIndex: 1, athleteId: 'a1', type: 'fail', clientId: 'v1' })).event;
  await sub(db, { routeIndex: 1, athleteId: 'a1', type: 'top', clientId: 'v2' });
  await T.undoTeamEvent(db, { claims, eventId: e.id });
  const jd = await S.judgeData(db, { claims });
  assert.equal(jd.blocks[0].teams.length, 2); assert.equal(jd.blocks[0].events.length, 1); assert.equal(jd.blocks[0].finalRounds.length, 3);
  const P = require('./compPublicService'); P.clearCache();
  const pub = await P.getCompetition(db, 'c');
  assert.equal(pub.teams.length, 2); assert.equal(pub.teamEvents.length, 1); assert.equal(pub.teamMode.enabled, true);
});

test('雙人隊決賽演練：事件寫 practiceTeamEvents、不動正式 teamEvents、不寫稽核；撤銷可用；切正式後 expectMode 擋下', async () => {
  const db = mk(); await T.saveTeams(db, { compId: 'c', teams: [{ id: 'tA', name: 'A隊', members: ['a1', 'a2'] }], actor });
  const comp = () => db.store.get('competitions/c');
  Object.assign(comp(), { scoringOpen: false, practiceOpen: true });
  const r = await sub(db, { routeIndex: 1, athleteId: 'a1', type: 'fail', clientId: 'x1', expectMode: 'practice' });
  assert.equal(r.mode, 'practice');
  assert.ok(db.store.has(`competitions/c/practiceTeamEvents/${r.event.id}`));
  assert.equal([...db.store.keys()].filter((k) => k.includes('/teamEvents/')).length, 0);
  assert.equal([...db.store.keys()].filter((k) => k.includes('/audit/') && k.includes('/te')).length, 0);
  assert.equal((await T.listTeamEvents(db, 'c', { practice: true })).length, 1); assert.equal((await T.listTeamEvents(db, 'c')).length, 0);
  assert.deepEqual(await T.undoTeamEvent(db, { claims, eventId: r.event.id }), { voided: true });
  Object.assign(comp(), { scoringOpen: true, practiceOpen: false });
  assert.equal(await code(sub(db, { routeIndex: 1, athleteId: 'a1', type: 'fail', clientId: 'x2', expectMode: 'practice' })), 'MODE_CHANGED');
  const r2 = await sub(db, { routeIndex: 1, athleteId: 'a1', type: 'fail', clientId: 'x3', expectMode: 'live' });
  assert.ok(db.store.has(`competitions/c/teamEvents/${r2.event.id}`));
});
