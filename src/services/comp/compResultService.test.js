const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs'); const path = require('path');
const { makeDb } = require('./fakeDb');
const R = require('./compResultService');
const FV = { delete: () => '__DEL__' };

async function seed(name) {
  const { toNew } = await import('../../comp-engine/toNew.js');
  const fx = JSON.parse(fs.readFileSync(path.join(__dirname, `../../comp-engine/__fixtures__/legacy-${name}.json`), 'utf8'));
  const nw = toNew(fx.comp, { ...fx.scores.ifsc, ifsc: fx.scores.ifsc, spider: fx.scores.spider, rumble: fx.scores.rumble });
  const s = { 'competitions/c': nw.competition };
  nw.athletes.forEach((a) => { s[`competitions/c/athletes/${a.id}`] = a; });
  for (const r of ['Q', 'S', 'F']) s[`competitions/c/results/${r}`] = nw.results[r];
  return { db: makeDb(s), nw };
}
const code = async (p) => { try { await p; } catch (e) { return e.code; } return null; };
const actor = { id: 'staff1', name: '管理員' };

test('更正成績：必填原因、寫稽核、舊值新值、最終名次標為過期', async () => {
  const { db, nw } = await seed('comp2');
  const cat = nw.competition.categories.find((c) => c.rounds.Q.enabled);
  const mode = cat.rounds.Q.mode;
  const ath = nw.athletes.find((a) => a.categoryId === cat.id && a.participation.Q);
  const base = { compId: 'c', categoryId: cat.id, round: 'Q', routeIndex: 0, athleteId: ath.id, actor, FieldValue: FV };
  const payload = mode === 'ifsc' ? { top: true, zone: true, topAttempts: 2, zoneAttempts: 1 } : mode === 'spider' ? [10] : { fails: 1, completed: true };
  assert.equal(await code(R.correctResult(db, { ...base, payload, reason: ' ' })), 'REASON_REQUIRED');
  db.store.get('competitions/c').finalStandings = { x: 1 };
  const r = await R.correctResult(db, { ...base, payload, reason: '裁判登記錯誤' });
  assert.equal(r.finalStandingsStale, true);
  assert.equal(db.store.get('competitions/c').finalStandingsStale, true);
  const stored = db.store.get('competitions/c/results/Q').routes[0][ath.id];
  assert.equal(JSON.stringify(stored), JSON.stringify(mode === 'ifsc' ? { top: true, zone: true, topAttempts: 2, zoneAttempts: 1, fails: 0, tried: false } : payload));
  const audits = [...db.store.entries()].filter(([k]) => k.startsWith('competitions/c/audit/'));
  assert.equal(audits.length, 1); assert.equal(audits[0][1].reason, '裁判登記錯誤'); assert.equal(audits[0][1].byName, '管理員'); assert.deepEqual(audits[0][1].after, stored);
  // 清除
  const c = await R.correctResult(db, { ...base, payload: null, reason: '誤登記' });
  assert.equal(c.after, null);
  assert.equal(db.store.get('competitions/c/results/Q').routes[0][ath.id], '__DEL__');
});

test('更正成績：錯誤情形', async () => {
  const { db, nw } = await seed('comp2');
  const cat = nw.competition.categories.find((c) => c.rounds.Q.enabled);
  const ath = nw.athletes.find((a) => a.categoryId === cat.id && a.participation.Q);
  const base = { compId: 'c', categoryId: cat.id, round: 'Q', routeIndex: 0, athleteId: ath.id, actor, FieldValue: FV, reason: 'x', payload: [5] };
  assert.equal(await code(R.correctResult(db, { ...base, athleteId: 'nope' })), 'ATHLETE_NOT_FOUND');
  assert.equal(await code(R.correctResult(db, { ...base, routeIndex: 99 })), 'ROUTE_OUT_OF_RANGE');
  assert.equal(await code(R.correctResult(db, { ...base, categoryId: 'zz' })), 'CATEGORY_NOT_FOUND');
  assert.equal(await code(R.correctResult(db, { ...base, compId: 'zz' })), 'COMP_NOT_FOUND');
  const other = nw.athletes.find((a) => a.categoryId !== cat.id);
  if (other) assert.equal(await code(R.correctResult(db, { ...base, athleteId: other.id })), 'ATHLETE_NOT_IN_ROUND');
});

test('最終名次：需已結束；算完回寫給報名紀錄；更正後需重算', async () => {
  const { db, nw } = await seed('comp2');
  db.store.get('competitions/c').status = 'live';
  assert.equal(await code(R.computeFinalStandings(db, { compId: 'c', actor })), 'COMP_NOT_ENDED');
  db.store.get('competitions/c').status = 'ended';
  const r = await R.computeFinalStandings(db, { compId: 'c', actor });
  assert.ok(r.categories > 0 && r.athletes > 0);
  const comp = db.store.get('competitions/c');
  const out = R.finalResultsByRegistration(comp);
  assert.ok(out.updated > 0);
  // 與引擎／舊系統預期一致：名次與參賽人數
  const ex = JSON.parse(fs.readFileSync(path.join(__dirname, '../../comp-engine/__fixtures__/expected-comp2.json'), 'utf8'));
  // 同一位報名者出現在多個組別時（換組別），舊系統與新系統都是「後面的組別覆蓋前面」
  const want = {};
  for (const f of Object.values(ex.final)) for (const x of f.results) want[x.id] = { rank: x.rank, participantCount: f.participantCount };
  for (const [id, w] of Object.entries(want)) { const got = out.results[id]; assert.ok(got, id); assert.equal(got.rank, w.rank); assert.equal(got.participantCount, w.participantCount); }
  comp.finalStandingsStale = true;
  assert.match(R.finalResultsByRegistration(comp).error, /重新計算/);
  assert.match(R.finalResultsByRegistration({}).error, /尚未/);
});
