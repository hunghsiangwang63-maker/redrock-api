const test = require('node:test');
const assert = require('node:assert/strict');
const { makeDb } = require('./fakeDb');
const S = require('./compSettingsService');
const routes = (n) => Array.from({ length: n }, () => ({}));
const base = () => ({ status: 'live', scoringOpen: true, meta: { name: '賽事' }, categories: [{ id: 'c1', name: 'A', color: '#f00', rounds: { Q: { enabled: true, mode: 'ifsc', routes: routes(4), finished: true }, S: { enabled: false }, F: { enabled: true, mode: 'ifsc', routes: routes(4) } } }] });
const mk = () => makeDb({ 'competitions/c': base(), 'competitions/c/athletes/a1': { categoryId: 'c1', name: 'x', participation: { Q: { order: 1 } } } });
const code = async (p) => { try { await p; } catch (e) { return e.problems ? e.problems[0].code : e.code; } return null; };
const cat = (db) => db.store.get('competitions/c').categories;

test('基本設定：名稱／日期／狀態驗證；結束同時關閉計分；重開只有總管理者', async () => {
  const db = mk(); const sa = { id: 'x', role: 'super_admin' }, gm = { id: 'y', role: 'gym_manager' };
  assert.equal(await code(S.updateSettings(db, { compId: 'c', patch: { name: ' ' }, actor: sa })), 'INVALID_NAME');
  assert.equal(await code(S.updateSettings(db, { compId: 'c', patch: { date: '12/13' }, actor: sa })), 'INVALID_DATE');
  assert.equal(await code(S.updateSettings(db, { compId: 'c', patch: { status: 'zzz' }, actor: sa })), 'INVALID_STATUS');
  await S.updateSettings(db, { compId: 'c', patch: { name: '新名', date: '2026-12-19', listed: true }, actor: gm });
  assert.equal(db.store.get('competitions/c').meta.name, '新名');
  await S.updateSettings(db, { compId: 'c', patch: { status: 'ended' }, actor: gm });
  assert.equal(db.store.get('competitions/c').scoringOpen, false);
  assert.equal(await code(S.updateSettings(db, { compId: 'c', patch: { scoringOpen: true }, actor: sa })), 'COMP_ENDED');
  assert.equal(await code(S.updateSettings(db, { compId: 'c', patch: { status: 'live' }, actor: gm })), 'FORBIDDEN');
  await S.updateSettings(db, { compId: 'c', patch: { status: 'live' }, actor: sa });
  assert.equal(db.store.get('competitions/c').status, 'live');
});

test('組別：新增取新 id、保留既有 id 與 finished、刪除有選手的組別被擋', async () => {
  const db = mk();
  const cur = cat(db)[0];
  const r = await S.saveCategories(db, { compId: 'c', categories: [{ ...cur, name: 'A組' }, { name: 'B', rounds: { Q: { enabled: true, mode: 'rumble', routes: routes(10) } } }], actor: {} });
  assert.equal(r.categories[0].id, 'c1'); assert.equal(r.categories[0].rounds.Q.finished, true); assert.equal(r.categories[1].id, 'c2');
  assert.equal(await code(S.saveCategories(db, { compId: 'c', categories: [{ name: 'B', rounds: { Q: { enabled: true, mode: 'rumble', routes: routes(10) } } }], actor: {} })), 'CATEGORY_HAS_ATHLETES');
});

test('組別：驗證與賽制鎖定', async () => {
  const db = mk(); const cur = cat(db)[0];
  const mut = (f) => { const c = JSON.parse(JSON.stringify(cur)); f(c); return c; };
  assert.equal(await code(S.saveCategories(db, { compId: 'c', categories: [mut((c) => { c.rounds.Q.mode = 'spider'; c.rounds.Q.routes = routes(12); })], actor: {} })), 'MODE_LOCKED');
  assert.equal(await code(S.saveCategories(db, { compId: 'c', categories: [mut((c) => { c.rounds.F.routes = routes(9); })], actor: {} })), 'IFSC_ROUTES_2_6');
  assert.equal(await code(S.saveCategories(db, { compId: 'c', categories: [mut((c) => { c.rounds.Q.enabled = false; c.rounds.F.enabled = false; })], actor: {} })), 'NO_ROUND');
  assert.equal(await code(S.saveCategories(db, { compId: 'c', categories: [cur, { ...cur, id: undefined }], actor: {} })), 'DUPLICATE_NAME');
  assert.equal(await code(S.saveCategories(db, { compId: 'c', categories: [], actor: {} })), 'INVALID_CATEGORIES');
  assert.equal(await code(S.saveCategories(db, { compId: 'c', categories: [{ ...cur, id: 'zz' }], actor: {} })), 'CATEGORY_NOT_FOUND');
  const r = await S.saveCategories(db, { compId: 'c', categories: [mut((c) => { c.rounds.Q.finished = false; })], actor: {} });
  assert.equal(r.categories[0].rounds.Q.finished, true, 'finished 不可由此改回');
});

test('賽事開始（live）後不可更改既有路線名稱；未開始時可以；只改別的欄位不受影響', async () => {
  const db = mk();
  const named = (names) => { const c = JSON.parse(JSON.stringify(cat(db)[0])); c.rounds.F = { enabled: false }; c.rounds.S = { enabled: false }; c.rounds.Q = { ...c.rounds.Q, routes: names.map((n) => ({ name: n })) }; return c; };
  db.store.get('competitions/c').categories[0].rounds.Q.routes = ['T1', 'T2', 'T3', 'T4'].map((n) => ({ name: n }));
  db.store.get('competitions/c').categories[0].rounds.Q.finished = false;
  assert.equal(await code(S.saveCategories(db, { compId: 'c', categories: [named(['T1', 'X2', 'T3', 'T4'])], actor: {} })), 'ROUTE_NAMES_LOCKED');
  // 名稱不變（其他欄位如顏色、組別名稱可改）
  const same = named(['T1', 'T2', 'T3', 'T4']); same.name = 'A組';
  await S.saveCategories(db, { compId: 'c', categories: [same], actor: {} });
  assert.equal(cat(db)[0].name, 'A組');
  // 賽事調回未開始就能改名
  db.store.get('competitions/c').status = 'upcoming';
  await S.saveCategories(db, { compId: 'c', categories: [named(['T1', 'X2', 'T3', 'T4'])], actor: {} });
  assert.equal(cat(db)[0].rounds.Q.routes[1].name, 'X2');
});

test('賽事開始（live）後也不可更改路線分數設定（小蜘蛛人各種分數、大亂鬥路線總分）', async () => {
  const db = mk();
  db.store.get('competitions/c').categories[0].rounds.Q = { enabled: true, mode: 'spider', finished: false, defaultTiers: [10, 25, 45], routes: Array.from({ length: 10 }, (_, i) => ({ name: 'S' + (i + 1), ...(i === 0 ? { tiers: [20, 35, 50] } : {}) })) };
  const get = (fn) => { const c = JSON.parse(JSON.stringify(cat(db)[0])); c.rounds.F = { enabled: false }; c.rounds.S = { enabled: false }; fn(c.rounds.Q); return c; };
  assert.equal(await code(S.saveCategories(db, { compId: 'c', categories: [get((q) => { q.defaultTiers = [10, 25, 50]; })], actor: {} })), 'ROUTE_SCORES_LOCKED');
  assert.equal(await code(S.saveCategories(db, { compId: 'c', categories: [get((q) => { q.routes[0].tiers = [20, 35, 60]; })], actor: {} })), 'ROUTE_SCORES_LOCKED');
  assert.equal(await code(S.saveCategories(db, { compId: 'c', categories: [get((q) => { q.routes[2].tiers = [5]; })], actor: {} })), 'ROUTE_SCORES_LOCKED');
  await S.saveCategories(db, { compId: 'c', categories: [get(() => {})], actor: {} }); // 不變則可儲存
  db.store.get('competitions/c').status = 'upcoming';
  await S.saveCategories(db, { compId: 'c', categories: [get((q) => { q.defaultTiers = [10, 25, 50]; })], actor: {} });
  assert.deepEqual(cat(db)[0].rounds.Q.defaultTiers, [10, 25, 50]);
});
