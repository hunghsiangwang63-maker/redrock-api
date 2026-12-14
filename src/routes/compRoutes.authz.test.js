// 路由層（真實 HTTP）權限與狀態測試：真實的驗證中介層＋記憶體資料庫。涵蓋管理端、裁判端、觀眾端、舊模式 503。
const test = require('node:test'); const assert = require('node:assert/strict');
process.env.JWT_SECRET = 'authz-test-secret';
const jwt = require('jsonwebtoken'); const express = require('express');
const { makeDb } = require('../services/comp/fakeDb');
const routes = (n) => Array.from({ length: n }, () => ({}));
const db = makeDb({
  'staff/super': { name: '總管理', role: 'super_admin', isActive: true }, 'staff/gm': { name: '館長', role: 'gym_manager', isActive: true },
  'staff/pt1': { name: '兼職甲', role: 'part_time', isActive: true }, 'staff/pt2': { name: '兼職乙', role: 'part_time', isActive: true }, 'staff/off': { name: '停用', role: 'super_admin', isActive: false },
  'competitions/A': { meta: { name: '甲賽', date: '2026-12-19' }, status: 'live', scoringOpen: true, listed: true, managers: [{ staffId: 'pt1', name: '兼職甲' }], seats: [],
    categories: [{ id: 'c1', name: 'A', rounds: { Q: { enabled: true, mode: 'ifsc', quota: 2, routes: routes(4) }, S: { enabled: false }, F: { enabled: false } } }] },
  'competitions/A/athletes/a1': { name: '王', bib: '1', categoryId: 'c1', registrationId: 'REG-SECRET', phone: '0900', participation: { Q: { order: 1 } } },
  'competitions/A/athletes/a2': { name: '李', bib: '2', categoryId: 'c1', participation: { Q: { order: 2 } } },
  'competitions/B': { meta: { name: '乙賽' }, status: 'live', scoringOpen: true, listed: true, managers: [], seats: [], categories: [{ id: 'c1', name: 'A', rounds: { Q: { enabled: true, mode: 'ifsc', routes: routes(4) }, S: { enabled: false }, F: { enabled: false } } }] },
  'competitions/H': { meta: { name: '隱藏賽' }, status: 'live', listed: false, categories: [] },
});
const fbPath = require.resolve('../config/firebase'); const realFb = require('../config/firebase');
require.cache[fbPath] = { id: fbPath, filename: fbPath, loaded: true, exports: { ...realFb, getDb: () => db } };
const compDb = require('../services/comp/compDb'); compDb.getCompStore = () => db;
const tok = (id) => jwt.sign({ staffId: id }, process.env.JWT_SECRET, { expiresIn: '5m' });
let base, srv;
const call = async (method, path, { token, body, headers } = {}) => {
  const r = await fetch(base + path, { method, headers: { 'content-type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined });
  let j = null; try { j = await r.json(); } catch {} return { status: r.status, body: j };
};
const mount = () => { const app = express(); app.use(express.json()); app.use('/comp', require('./compAdmin')); app.use('/comp-judge', require('./compJudge')); app.use('/comp-public', require('./compPublic')); return app; };
test.before(() => { process.env.COMP_DB_MODE = 'merged'; srv = mount().listen(0); base = `http://127.0.0.1:${srv.address().port}`; });
test.after(() => { srv.closeAllConnections(); srv.close(); require('../services/comp/compLiveCache').stopAll(); delete process.env.COMP_DB_MODE; });

// 需要賽事管理權限的端點（id 路徑）
const ADMIN = [['GET', '/A/overview'], ['PUT', '/A/settings', { name: 'x' }], ['PUT', '/A/categories', { categories: [] }], ['POST', '/A/athletes', { name: 'n', categoryId: 'c1' }], ['PUT', '/A/athletes/a1', { bib: '9' }],
  ['DELETE', '/A/athletes/a1'], ['POST', '/A/athletes-order', { mode: 'bib' }], ['GET', '/A/seats'], ['PUT', '/A/seats', { seats: [] }], ['POST', '/A/seats/s1/code'], ['POST', '/A/seats/s1/member', { memberId: 'm' }], ['DELETE', '/A/seats/s1/holder'],
  ['PUT', '/A/managers', { staffIds: [] }], ['POST', '/A/categories/c1/rounds/Q/finish-preview'], ['POST', '/A/categories/c1/rounds/Q/finish'], ['PUT', '/A/results/Q', { categoryId: 'c1', routeIndex: 0, athleteId: 'a1', payload: null, reason: 'x' }],
  ['POST', '/A/final-standings'], ['PUT', '/A/schedule-events', { events: [] }], ['PUT', '/A/photos', { albums: [] }]];

test('管理端：沒帶憑證一律 401；裁判憑證與停用帳號不能當員工', async () => {
  for (const [m, p, b] of ADMIN) { assert.equal((await call(m, '/comp' + p, { body: b })).status, 401, `${m} ${p}`); }
  assert.equal((await call('GET', '/comp')).status, 401);
  const judgeLike = jwt.sign({ type: 'compjudge', compId: 'A', seatId: 's1', ver: 1 }, process.env.JWT_SECRET);
  for (const [m, p, b] of ADMIN) assert.equal((await call(m, '/comp' + p, { token: judgeLike, body: b })).status, 401, `裁判憑證 ${m} ${p}`);
  assert.equal((await call('GET', '/comp/A/overview', { token: tok('off') })).status, 401, '停用帳號');
});
test('管理端：不是該賽事管理員的員工一律 403（每個端點）；找不到賽事 404', async () => {
  for (const [m, p, b] of ADMIN) assert.equal((await call(m, '/comp' + p, { token: tok('pt2'), body: b })).status, 403, `${m} ${p}`);
  assert.equal((await call('GET', '/comp/NOPE/overview', { token: tok('super') })).status, 404);
  assert.equal((await call('GET', '/comp/B/overview', { token: tok('pt1') })).status, 403, '管理員資格只限被指派的那一場');
});
test('管理端：被指派的員工、館長、總管理者可進入；賽事清單只列可管理的', async () => {
  assert.equal((await call('GET', '/comp/A/overview', { token: tok('pt1') })).status, 200);
  assert.equal((await call('PUT', '/comp/A/settings', { token: tok('gm'), body: { name: '甲賽改' } })).status, 200);
  assert.equal((await call('GET', '/comp/B/overview', { token: tok('super') })).status, 200);
  assert.deepEqual((await call('GET', '/comp', { token: tok('pt1') })).body.map((c) => c.id), ['A']);
  assert.deepEqual((await call('GET', '/comp', { token: tok('pt2') })).body, []);
  assert.equal((await call('GET', '/comp', { token: tok('gm') })).body.length, 3, '館長看得到全部賽事（含不列出的）');
});
test('管理端：被指派的兼職不能改管理員名單；不能重開已結束賽事', async () => {
  assert.equal((await call('PUT', '/comp/A/managers', { token: tok('pt1'), body: { staffIds: ['pt2'] } })).status, 403);
  assert.equal((await call('PUT', '/comp/A/managers', { token: tok('gm'), body: { staffIds: ['pt1', 'pt2'] } })).status, 200);
  assert.equal((await call('PUT', '/comp/A/settings', { token: tok('pt2'), body: { status: 'ended' } })).status, 200, '新指派的管理員可結束賽事');
  assert.equal((await call('PUT', '/comp/A/settings', { token: tok('gm'), body: { status: 'live' } })).status, 403, '館長不能重開已結束賽事');
  assert.equal((await call('PUT', '/comp/A/settings', { token: tok('super'), body: { status: 'live' } })).status, 200);
  assert.equal(db.store.get('competitions/A').scoringOpen, false, '結束時會一併關閉計分，重開後需要手動再開放');
  assert.equal((await call('PUT', '/comp/A/settings', { token: tok('super'), body: { scoringOpen: true } })).status, 200);
});
test('裁判端：登入、憑證與範圍檢查（HTTP）', async () => {
  const sv = await call('PUT', '/comp/A/seats', { token: tok('super'), body: { seats: [{ label: '裁判1', assignments: [{ categoryId: 'c1', round: 'Q', fromRoute: 1, toRoute: 2 }] }] } }); assert.equal(sv.status, 200, JSON.stringify(sv.body));
  assert.equal((await call('PUT', '/comp/A/seats', { token: tok('super'), body: { seats: [{ label: 'X', assignments: [{ categoryId: 'c1', round: 'Q', fromRoute: 1, toRoute: 9 }] }] } })).status, 400, '範圍超出路線數被拒');
  const code = (await call('POST', '/comp/A/seats/s1/code', { token: tok('super') })).body.code;
  assert.equal((await call('POST', '/comp-judge/A/login-code', { body: { code: 'WRONGCODE' } })).status, 400);
  const login = await call('POST', '/comp-judge/A/login-code', { body: { code } }); assert.equal(login.status, 200); const jt = login.body.token;
  const put = (token, o) => call('PUT', '/comp-judge/A/result', { token, body: { categoryId: 'c1', round: 'Q', routeIndex: 0, athleteId: 'a1', payload: { top: true, zone: true, topAttempts: 1, zoneAttempts: 1 }, ...o } });
  assert.equal((await put(undefined, {})).status, 401); assert.equal((await put('garbage', {})).status, 401);
  assert.equal((await put(jt, {})).status, 200);
  assert.equal((await put(jt, { routeIndex: 3 })).status, 400, '不在指派範圍');
  assert.equal((await put(jt, { athleteId: 'zz' })).status, 400);
  assert.equal((await call('PUT', '/comp-judge/B/result', { token: jt, body: { categoryId: 'c1', round: 'Q', routeIndex: 0, athleteId: 'a1', payload: {} } })).status, 403, '憑證只能用在自己的賽事');
  assert.equal((await call('GET', '/comp-judge/A/data', { token: jt })).status, 200);
  assert.equal((await call('GET', '/comp-judge/A/data')).status, 401);
  // 員工憑證不是裁判憑證
  assert.equal((await put(tok('super'), {})).status, 401);
  // 換碼後舊憑證立即失效
  await call('POST', '/comp/A/seats/s1/code', { token: tok('super') });
  assert.equal((await put(jt, {})).status, 401, '換碼後舊憑證失效'); assert.equal((await call('GET', '/comp-judge/A/data', { token: jt })).status, 401);
  // 計分關閉／賽事結束
  const code2 = (await call('POST', '/comp/A/seats/s1/code', { token: tok('super') })).body.code; const jt2 = (await call('POST', '/comp-judge/A/login-code', { body: { code: code2 } })).body.token;
  await call('PUT', '/comp/A/settings', { token: tok('super'), body: { scoringOpen: false } }); assert.equal((await put(jt2, {})).status, 400, '計分關閉不能送出');
  await call('PUT', '/comp/A/settings', { token: tok('super'), body: { scoringOpen: true } }); assert.equal((await put(jt2, {})).status, 200);
});
test('裁判端：代碼登入限流（每 IP 每 15 分鐘 20 次）', async () => {
  let last = 0; for (let i = 0; i < 25; i++) last = (await call('POST', '/comp-judge/A/login-code', { body: { code: 'AAAAAAA' + (i % 9) } })).status;
  assert.equal(last, 429);
});
test('觀眾端：免登入、無個資、隱藏賽事 404、匯出參數檢查', async () => {
  const l = await call('GET', '/comp-public'); assert.equal(l.status, 200); assert.ok(!l.body.some((c) => c.id === 'H'));
  const d = await call('GET', '/comp-public/A'); assert.equal(d.status, 200); assert.ok(!/REG-SECRET|0900|phone|managers|seats|codeHash/.test(JSON.stringify(d.body)));
  assert.equal((await call('GET', '/comp-public/H')).status, 404); assert.equal((await call('GET', '/comp-public/NOPE')).status, 404);
  assert.equal((await call('GET', '/comp-public/A/export/zzz')).status, 400); assert.equal((await call('GET', '/comp-public/A/export/results')).status, 200);
  assert.equal((await call('GET', '/comp-public/H/stream')).status, 404);
});
test('舊模式（預設）：三組路由一律 503', async () => {
  process.env.COMP_DB_MODE = 'legacy';
  try {
    for (const [m, p] of [['GET', '/comp'], ['GET', '/comp/A/overview'], ['POST', '/comp-judge/A/login-code'], ['GET', '/comp-judge/A/data'], ['GET', '/comp-public'], ['GET', '/comp-public/A']]) assert.equal((await call(m, p, { token: tok('super') })).status, 503, `${m} ${p}`);
  } finally { process.env.COMP_DB_MODE = 'merged'; }
});
