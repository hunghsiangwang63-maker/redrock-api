const test = require('node:test');
const assert = require('node:assert/strict');
const W = require('./compWrite');

const comp = {
  status: 'live', scoringOpen: true,
  categories: [{ id: 'c1', rounds: { Q: { enabled: true, mode: 'ifsc', routes: [{}, {}, {}, {}] }, F: { enabled: true, mode: 'spider', routes: Array.from({ length: 12 }, () => ({})), finished: true } } }],
};
const code = (fn) => { try { fn(); } catch (e) { return e.code; } return null; };
const T = { round: 'Q', routeIndex: 1, routeCount: 4, athleteId: 'a1' };

test('IFSC：欄位路徑只指到單一選手單一路線', () => {
  const r = W.buildResult('ifsc', T, { top: true, zone: true, topAttempts: 3, zoneAttempts: 2, fails: 5, tried: true });
  assert.equal(r.path, 'routes.1.a1');
  assert.deepEqual(r.value, { top: true, zone: true, topAttempts: 3, zoneAttempts: 2, fails: 0, tried: false });
});
test('IFSC：只拿 Zone（第 2 次）、Top 嘗試維持預設 1 是合法的', () => {
  const r = W.buildResult('ifsc', T, { top: false, zone: true, topAttempts: 1, zoneAttempts: 2, fails: 1 });
  assert.deepEqual(r.value, { top: false, zone: true, topAttempts: 1, zoneAttempts: 2, fails: 1, tried: false });
});
test('IFSC 驗證', () => {
  assert.equal(code(() => W.buildResult('ifsc', T, { top: true, zone: false, topAttempts: 1, zoneAttempts: 1 })), 'TOP_REQUIRES_ZONE');
  assert.equal(code(() => W.buildResult('ifsc', T, { top: true, zone: true, topAttempts: 1, zoneAttempts: 2 })), 'TOP_ATTEMPTS_LT_ZONE');
  assert.equal(code(() => W.buildResult('ifsc', T, { topAttempts: 0, zoneAttempts: 1 })), 'INVALID_ATTEMPTS');
  assert.equal(code(() => W.buildResult('ifsc', { ...T, routeIndex: 4 }, { topAttempts: 1, zoneAttempts: 1 })), 'ROUTE_OUT_OF_RANGE');
  assert.equal(code(() => W.buildResult('ifsc', { ...T, athleteId: 'a.b' }, { topAttempts: 1, zoneAttempts: 1 })), 'INVALID_ATHLETE');
  assert.equal(code(() => W.buildResult('ifsc', { ...T, round: 'X' }, {})), 'INVALID_ROUND');
});
test('Spider／Rumble', () => {
  assert.deepEqual(W.buildResult('spider', T, [0, 20]).value, [0, 20]);
  assert.equal(code(() => W.buildResult('spider', T, [-1])), 'INVALID_POINTS');
  assert.deepEqual(W.buildResult('rumble', T, { fails: 2, completed: 1 }).value, { fails: 2, completed: true });
  assert.equal(code(() => W.buildResult('rumble', T, { fails: -1 })), 'INVALID_ATTEMPTS');
  assert.equal(code(() => W.buildResult('x', T, {})), 'INVALID_MODE');
});
test('授權：管理者／裁判範圍／計分關閉／輪次結束／賽事結束', () => {
  const J = { kind: 'judge', assignments: [{ categoryId: 'c1', round: 'Q', fromRoute: 2, toRoute: 3 }] };
  const base = { comp, categoryId: 'c1', round: 'Q' };
  assert.equal(W.authorizeResultWrite({ ...base, actor: J, routeIndex: 1 }).routeCount, 4);
  assert.equal(code(() => W.authorizeResultWrite({ ...base, actor: J, routeIndex: 0 })), 'NOT_ASSIGNED');
  assert.equal(code(() => W.authorizeResultWrite({ ...base, actor: J, routeIndex: 3 })), 'NOT_ASSIGNED');
  assert.equal(code(() => W.authorizeResultWrite({ ...base, comp: { ...comp, scoringOpen: false }, actor: J, routeIndex: 1 })), 'SCORING_CLOSED');
  assert.equal(code(() => W.authorizeResultWrite({ ...base, comp: { ...comp, status: 'ended' }, actor: J, routeIndex: 1 })), 'COMP_ENDED');
  assert.equal(code(() => W.authorizeResultWrite({ comp, categoryId: 'c1', round: 'F', actor: { kind: 'judge', assignments: [{ categoryId: 'c1', round: 'F', fromRoute: 1, toRoute: 12 }] }, routeIndex: 0 })), 'ROUND_FINISHED');
  assert.equal(code(() => W.authorizeResultWrite({ ...base, actor: { kind: 'manager' }, routeIndex: 0 })), null);
  assert.equal(code(() => W.authorizeResultWrite({ ...base, comp: { ...comp, status: 'ended' }, actor: { kind: 'manager' }, routeIndex: 0 })), null);
  assert.equal(code(() => W.authorizeResultWrite({ ...base, categoryId: 'zz', actor: J, routeIndex: 1 })), 'CATEGORY_NOT_FOUND');
  assert.equal(code(() => W.authorizeResultWrite({ ...base, round: 'S', actor: J, routeIndex: 1 })), 'ROUND_DISABLED');
});
test('裁判指派範圍超過路線數會被抓出（12/13 八潔類問題）', () => {
  const r = W.validateJudgeAssignments(comp, [{ assignments: [{ categoryId: 'c1', round: 'Q', fromRoute: 3, toRoute: 5 }, { categoryId: 'c1', round: 'Q', fromRoute: 1, toRoute: 4 }] }]);
  assert.equal(r.ok, false); assert.equal(r.problems.length, 1); assert.equal(r.problems[0].code, 'RANGE_EXCEEDS_ROUTES'); assert.equal(r.problems[0].index, '0.0');
  assert.equal(W.validateJudgeAssignments(comp, [{ assignments: [{ categoryId: 'c1', round: 'Q', fromRoute: 4, toRoute: 2 }] }]).problems[0].code, 'INVALID_RANGE');
});
test('輪次設定驗證', () => {
  const routes = (n) => Array.from({ length: n }, () => ({}));
  assert.deepEqual(W.validateRoundConfig({ enabled: true, mode: 'ifsc', routes: routes(4), quota: 8 }), []);
  assert.deepEqual(W.validateRoundConfig({ enabled: true, mode: 'ifsc', routes: routes(7) }), ['IFSC_ROUTES_2_6']);
  assert.deepEqual(W.validateRoundConfig({ enabled: true, mode: 'rumble', routes: routes(9) }), ['ROUTES_10_20']);
  assert.deepEqual(W.validateRoundConfig({ enabled: true, mode: 'spider', routes: routes(12), tierCount: 4 }), ['TIERS_1_3']);
  assert.deepEqual(W.validateRoundConfig({ enabled: true, mode: 'ifsc', routes: routes(4), quota: 4, genderQuota: { male: 3, female: 2 } }), ['GENDER_QUOTA_EXCEEDS_QUOTA']);
  assert.deepEqual(W.validateRoundConfig({ enabled: false }), []);
});
test('compDb：預設 legacy 不啟用', () => {
  const D = require('./compDb');
  delete process.env.COMP_DB_MODE;
  assert.equal(D.isMerged(), false); assert.equal(D.getCompStore(), null);
  let st = 0; D.requireMerged({}, { status: (s) => ({ json: () => { st = s; } }) }, () => { st = 'next'; });
  assert.equal(st, 503);
  process.env.COMP_DB_MODE = 'merged'; D.requireMerged({}, {}, () => { st = 'next'; }); assert.equal(st, 'next'); delete process.env.COMP_DB_MODE;
});

test('小蜘蛛人路線分數：每條路線最多三種（0 之外）', () => {
  const base = { enabled: true, mode: 'spider', routes: Array.from({ length: 10 }, () => ({})) };
  assert.deepEqual(W.validateRoundConfig({ ...base, defaultTiers: [10, 25, 45] }), []);
  assert.deepEqual(W.validateRoundConfig({ ...base, routes: base.routes.map((r, i) => (i === 0 ? { tiers: [20] } : r)) }), []);
  assert.deepEqual(W.validateRoundConfig({ ...base, defaultTiers: [10, 20, 30, 40] }), ['TIERS_1_3']);
  assert.deepEqual(W.validateRoundConfig({ ...base, routes: base.routes.map((r, i) => (i === 3 ? { tiers: [1, 2, 3, 4] } : r)) }), ['TIERS_1_3']);
  assert.deepEqual(W.validateRoundConfig({ ...base, defaultTiers: [0, 10] }), ['TIERS_1_3']);
  assert.deepEqual(W.validateRoundConfig({ ...base, tierCount: 4 }), ['TIERS_1_3']);
});
