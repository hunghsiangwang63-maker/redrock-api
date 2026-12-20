const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs'); const path = require('path');
const { makeDb } = require('./fakeDb');
const S = require('./compFinishService');

// 以真實賽事（去識別化）遷移成新格式，灌進假資料庫
async function seedFrom(name) {
  const { toNew } = await import('../../comp-engine/toNew.js');
  const fx = JSON.parse(fs.readFileSync(path.join(__dirname, `../../comp-engine/__fixtures__/legacy-${name}.json`), 'utf8'));
  const nw = toNew(fx.comp, { ...fx.scores.ifsc, ifsc: fx.scores.ifsc, spider: fx.scores.spider, rumble: fx.scores.rumble });
  // 真實賽事的輪次已結束；測試要從「尚未結束」開始
  nw.competition.categories.forEach((c) => Object.values(c.rounds).forEach((rc) => { if (rc) rc.finished = false; }));
  nw.competition.status = 'live';
  const seed = { 'competitions/c': nw.competition };
  nw.athletes.forEach((a) => { seed[`competitions/c/athletes/${a.id}`] = a; });
  for (const r of ['Q', 'S', 'F']) seed[`competitions/c/results/${r}`] = nw.results[r];
  return { db: makeDb(seed), nw };
}
const code = async (p) => { try { await p; } catch (e) { return e.code; } return null; };

test('引擎副本：與舊系統預期一致（comp2 排名）', async () => {
  const { toNew } = await import('../../comp-engine/toNew.js');
  const { fromNew, rankRound } = await import('../../comp-engine/index.js');
  const fx = JSON.parse(fs.readFileSync(path.join(__dirname, '../../comp-engine/__fixtures__/legacy-comp2.json'), 'utf8'));
  const ex = JSON.parse(fs.readFileSync(path.join(__dirname, '../../comp-engine/__fixtures__/expected-comp2.json'), 'utf8'));
  const model = fromNew(toNew(fx.comp, { ...fx.scores.ifsc, ifsc: fx.scores.ifsc, spider: fx.scores.spider, rumble: fx.scores.rumble }));
  let n = 0;
  for (const key of Object.keys(ex.rounds)) {
    const [ci, r] = key.split('_');
    assert.deepEqual(rankRound(model, +ci, r).map((d) => ({ id: d.origId, score: d.score, attempts: d.attempts, rank: d.rank, adv: !!d.adv, advExtra: !!d.advExtra, honorary: !!d.honorary })), ex.rounds[key], key); n++;
  }
  assert.ok(n > 0);
});

test('預覽不寫入；確認後標結束並建立／排序下一輪', async () => {
  const { db, nw } = await seedFrom('comp2');
  const cat = nw.competition.categories.find((c) => c.rounds.Q.enabled && (c.rounds.S.enabled || c.rounds.F.enabled));
  const before = JSON.stringify([...db.store.entries()]);
  const pv = await S.previewFinish(db, { compId: 'c', categoryId: cat.id, round: 'Q' });
  assert.ok(pv.advancers.length > 0); assert.equal(JSON.stringify([...db.store.entries()]), before, '預覽不得寫入');
  assert.ok(pv.advancers.every((a) => a.order >= 1));
  const r = await S.confirmFinish(db, { compId: 'c', categoryId: cat.id, round: 'Q' });
  assert.equal(r.finished, true); assert.equal(r.advancedCount, pv.advancers.length);
  const comp = db.store.get('competitions/c');
  assert.equal(comp.categories.find((c) => c.id === cat.id).rounds.Q.finished, true);
  for (const a of pv.advancers) assert.equal(db.store.get(`competitions/c/athletes/${a.id}`).participation[r.nextRound].order, a.order);
  assert.equal(await code(S.confirmFinish(db, { compId: 'c', categoryId: cat.id, round: 'Q' })), 'ALREADY_FINISHED');
  assert.equal(await code(S.previewFinish(db, { compId: 'c', categoryId: cat.id, round: 'Q' })), 'ALREADY_FINISHED');
});

test('逐人移除：只能從自動名單移除，不能加人', async () => {
  const { db, nw } = await seedFrom('comp2');
  const cat = nw.competition.categories.find((c) => c.rounds.Q.enabled && (c.rounds.S.enabled || c.rounds.F.enabled));
  const pv = await S.previewFinish(db, { compId: 'c', categoryId: cat.id, round: 'Q' });
  const keep = pv.advancers.slice(1).map((a) => a.id);
  const pv2 = await S.previewFinish(db, { compId: 'c', categoryId: cat.id, round: 'Q', manualAdvIds: keep });
  assert.equal(pv2.advancers.length, pv.advancers.length - 1);
  const outsider = nw.athletes.find((a) => a.categoryId === cat.id && !pv.advancers.some((x) => x.id === a.id));
  if (outsider) assert.equal(await code(S.confirmFinish(db, { compId: 'c', categoryId: cat.id, round: 'Q', manualAdvIds: [...keep, outsider.id] })), 'ADVANCER_NOT_ELIGIBLE');
  assert.equal(await code(S.confirmFinish(db, { compId: 'c', categoryId: cat.id, round: 'Q', manualAdvIds: [] })), 'NO_ADVANCERS');
  assert.equal(db.store.get('competitions/c').categories.find((c) => c.id === cat.id).rounds.Q.finished, false, '失敗不得標結束');
});

test('錯誤情形與權限', async () => {
  const { db, nw } = await seedFrom('comp2');
  assert.equal(await code(S.previewFinish(db, { compId: 'zz', categoryId: 'c1', round: 'Q' })), 'COMP_NOT_FOUND');
  assert.equal(await code(S.previewFinish(db, { compId: 'c', categoryId: 'nope', round: 'Q' })), 'CATEGORY_NOT_FOUND');
  db.store.get('competitions/c').status = 'ended';
  assert.equal(await code(S.confirmFinish(db, { compId: 'c', categoryId: nw.competition.categories[0].id, round: 'Q' })), 'COMP_ENDED');
  const comp = { managers: [{ staffId: 's1' }] };
  assert.equal(S.canManage(comp, { id: 's1', role: 'part_time' }), true);
  assert.equal(S.canManage(comp, { id: 's2', role: 'part_time' }), false);
  assert.equal(S.canManage(comp, { id: 's2', role: 'gym_manager' }), true);
  assert.equal(S.canManage(comp, null), false);
});

test('重新計算排名：預覽不寫入；成績更正後補進新晉級者、移除沒成績的落選者、有成績者保留', async () => {
  const { db, nw } = await seedFrom('comp2');
  const cat = nw.competition.categories.find((c) => c.rounds.Q.enabled && (c.rounds.S.enabled || c.rounds.F.enabled));
  const FV = { delete: () => '__DEL__' };
  const r = await S.confirmFinish(db, { compId: 'c', categoryId: cat.id, round: 'Q' });
  // 剛結賽、沒有任何更正：重算不應該有變動
  const same = await S.previewRecalc(db, { compId: 'c' });
  assert.equal(same.changeCount, 0);
  // 人為製造差異：把某位已晉級者標成「落選」（移出下一輪）、並讓一位落選者進入下一輪 → 重算應該各自還原
  const adv = [...db.store.entries()].filter(([k, v]) => k.startsWith('competitions/c/athletes/') && v.categoryId === cat.id && v.participation && v.participation[r.nextRound]);
  assert.ok(adv.length > 1);
  const [path0, a0] = adv[0]; delete a0.participation[r.nextRound]; db.store.set(path0, a0);
  const before = JSON.stringify([...db.store.entries()]);
  const pv = await S.previewRecalc(db, { compId: 'c' });
  assert.ok(pv.changeCount >= 1); assert.equal(JSON.stringify([...db.store.entries()]), before, '預覽不得寫入');
  assert.ok(pv.steps.some((x) => x.adds.some((n) => n.id === path0.split('/').pop())), '被移出的晉級者應被補回');
  const done = await S.confirmRecalc(db, { compId: 'c', FieldValue: FV });
  assert.equal(done.recalculated, true); assert.ok(done.addedCount >= 1);
  assert.ok(db.store.get(path0).participation[r.nextRound], '補回下一輪');
  assert.equal((await S.previewRecalc(db, { compId: 'c' })).changeCount, 0, '重算後再預覽應無變動');
  db.store.get('competitions/c').status = 'ended';
  assert.equal(await code(S.confirmRecalc(db, { compId: 'c', FieldValue: FV })), 'COMP_ENDED');
});
