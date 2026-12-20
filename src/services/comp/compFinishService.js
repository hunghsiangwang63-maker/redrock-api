/**
 * 結束輪次／晉級（後端權威；用共用引擎計算，不信任前端傳來的名單，只接受「要移除的人」）。
 *   previewFinish：只算不寫，回傳晉級名單、新增者、出場序、同分警示。
 *   confirmFinish：交易內重新計算並寫入（賽事 categories[].rounds[R].finished、下一輪 participation）。
 * 資料位置（新資料庫）：competitions/{id}（categories 為陣列）、competitions/{id}/athletes/{athleteId}、competitions/{id}/results/{round}。
 */
const { loadEngine } = require('./compEngine');

const fail = (code, message) => { const e = new Error(message || code); e.code = code; return e; };

// 賽事管理權限：總管理者／館長，或該賽事 managers 內的員工
function canManage(comp, staff) {
  if (!staff) return false;
  if (staff.role === 'super_admin' || staff.role === 'gym_manager') return true;
  return (comp.managers || []).some((m) => m.staffId === staff.id);
}

async function readAll(reader, db, compId) {
  const compRef = db.collection('competitions').doc(compId);
  const compSnap = await reader.get(compRef);
  if (!compSnap.exists) throw fail('COMP_NOT_FOUND');
  const comp = compSnap.data();
  const aSnap = await reader.get(compRef.collection('athletes'));
  const athletes = aSnap.docs.map((d) => ({ ...d.data(), id: d.id }));
  const results = {};
  for (const r of ['Q', 'S', 'F']) { const s = await reader.get(compRef.collection('results').doc(r)); results[r] = s.exists ? s.data() : { routes: {} }; }
  return { compRef, comp, athletes, results };
}

function locate(comp, categoryId, round) {
  const ci = (comp.categories || []).findIndex((c) => c.id === categoryId);
  if (ci < 0) throw fail('CATEGORY_NOT_FOUND');
  const rc = comp.categories[ci].rounds && comp.categories[ci].rounds[round];
  if (!rc || !rc.enabled) throw fail('ROUND_DISABLED');
  return { ci, rc };
}

const describe = (model, plan, rank) => {
  const byId = new Map(rank.map((d) => [d.id, d]));
  return {
    nextRound: plan.nextRound, error: plan.error, tieWarning: plan.tieWarning,
    advancers: plan.advList.map((id) => { const d = byId.get(id); return { id, name: d.name, bib: d.bib, rank: d.rank, score: d.score, order: plan.orders.get(id) || null, isNew: plan.adds.includes(id) }; }),
    addCount: plan.adds.length,
  };
};

async function previewFinish(db, { compId, categoryId, round, manualAdvIds }) {
  const E = await loadEngine();
  const { comp, athletes, results } = await readAll({ get: (r) => r.get() }, db, compId);
  const { ci, rc } = locate(comp, categoryId, round);
  if (rc.finished) throw fail('ALREADY_FINISHED');
  const model = E.fromNew({ competition: comp, athletes, results });
  const plan = E.planFinish(model, ci, round, manualAdvIds ? { manualAdvIds } : {});
  return { finish: plan.finish, ...describe(model, plan, E.rankRound(model, ci, round)) };
}

async function confirmFinish(db, { compId, categoryId, round, manualAdvIds, FieldValue }) {
  const E = await loadEngine();
  return db.runTransaction(async (tx) => {
    const { compRef, comp, athletes, results } = await readAll({ get: (r) => tx.get(r) }, db, compId);
    if (comp.status === 'ended') throw fail('COMP_ENDED');
    const { ci, rc } = locate(comp, categoryId, round);
    if (rc.finished) throw fail('ALREADY_FINISHED');
    const model = E.fromNew({ competition: comp, athletes, results });
    const plan = E.planFinish(model, ci, round, manualAdvIds ? { manualAdvIds } : {});
    if (plan.error) throw fail(plan.error, '沒有晉級選手，請確認是否已設定晉級人數並有成績');
    // 只信任伺服器算出的名單：manualAdvIds 必須是自動名單的子集（只能「移除」，不能加人）
    if (manualAdvIds) { const auto = new Set(E.planFinish(model, ci, round).advList); if (manualAdvIds.some((id) => !auto.has(id))) throw fail('ADVANCER_NOT_ELIGIBLE'); }
    const categories = comp.categories.map((c, i) => (i !== ci ? c : { ...c, rounds: { ...c.rounds, [round]: { ...c.rounds[round], finished: true } } }));
    tx.update(compRef, { categories });
    if (plan.nextRound) {
      for (const [id, order] of plan.orders) tx.update(compRef.collection('athletes').doc(id), { [`participation.${plan.nextRound}`]: { order } });
    }
    return { finished: true, nextRound: plan.nextRound, advancedCount: plan.advList.length, addedCount: plan.adds.length, tieWarning: plan.tieWarning };
  });
}

// ── 重新計算排名（舊系統「重新計算排名」）：已結束輪次之後，成績被更正或名單有變時，依目前成績重算各組各輪的晉級名單 ──
//   補進新晉級者、移除「不再晉級且尚無成績（沒有分數也沒有嘗試）」的人（有成績者一律保留）、重排下一輪出場序。決賽不處理。
const stepSummary = (model, plan) => {
  const nm = (id) => { const a = model.athletes.get(id); return a ? { id, name: a.name, bib: a.bib } : { id }; };
  return { categoryId: model.categories[plan.ci] && (model.categories[plan.ci].id || null), categoryName: model.categories[plan.ci] && model.categories[plan.ci].name, round: plan.round, nextRound: plan.nextRound,
    advancerCount: plan.advList.length, adds: plan.adds.map(nm), removes: plan.removes.map(nm) };
};

async function previewRecalc(db, { compId }) {
  const E = await loadEngine();
  const { comp, athletes, results } = await readAll({ get: (r) => r.get() }, db, compId);
  const model = E.fromNew({ competition: comp, athletes, results });
  const { steps } = E.planRecalc(model);
  const out = steps.map((p) => stepSummary(model, p));
  return { steps: out, changeCount: out.reduce((n, x) => n + x.adds.length + x.removes.length, 0), orderChanged: steps.some((p) => p.orders && p.orders.size) };
}

async function confirmRecalc(db, { compId, FieldValue }) {
  const E = await loadEngine();
  return db.runTransaction(async (tx) => {
    const { compRef, comp, athletes, results } = await readAll({ get: (r) => tx.get(r) }, db, compId);
    if (comp.status === 'ended') throw fail('COMP_ENDED');
    const model = E.fromNew({ competition: comp, athletes, results });
    const { steps } = E.planRecalc(model);
    // 依步驟順序累積每位選手各輪的最終狀態：order 數字＝存在並排序；null＝移出該輪
    const want = new Map();
    const put = (id, round, v) => { if (!want.has(id)) want.set(id, {}); want.get(id)[round] = v; };
    for (const p of steps) {
      for (const id of p.removes) put(id, p.nextRound, null);
      for (const id of p.adds) put(id, p.nextRound, 0);
      for (const [id, order] of p.orders) put(id, p.nextRound, order);
    }
    let added = 0, removed = 0;
    for (const p of steps) { added += p.adds.length; removed += p.removes.length; }
    for (const [id, rounds] of want) {
      const upd = {};
      for (const [round, v] of Object.entries(rounds)) upd[`participation.${round}`] = v === null ? FieldValue.delete() : { order: v };
      tx.update(compRef.collection('athletes').doc(id), upd);
    }
    return { recalculated: true, stepCount: steps.length, addedCount: added, removedCount: removed };
  });
}

module.exports = { canManage, previewFinish, confirmFinish, previewRecalc, confirmRecalc };
