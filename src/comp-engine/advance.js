/**
 * 結賽／晉級的流程規則（純函式，產出「要做哪些變更」的計畫，不直接改資料）。
 * 對照舊系統 confirmFinish（確認結束並晉級）與 recalcAllRankings（重新計算排名）。
 *
 *  planFinish(model, ci, round, {manualAdvIds})
 *    決賽（或沒有下一輪）→ 只標結束。其餘：晉級名單＝該輪 rank 結果中 adv 者（可由管理者在確認前逐人移除＝manualAdvIds）；
 *    晉級名單為空 → 拒絕（NO_ADVANCERS，不標結束）；下一輪還沒有該選手 → 新增參賽；全部晉級者依 assignNextRoundOrder 排出場序。
 *    同分超過名額 → tieWarning（同分全部晉級）。
 *  planRecalc(model)
 *    只處理「已結束」的非決賽輪次，依序（Q→S）逐輪：補進新晉級者、移除「不再晉級且下一輪尚無成績（分數、嘗試皆 0）」者
 *    （有分數或嘗試者一律保留）、重排出場序；目前無人晉級的輪次不動。
 *  applyPlan(model, plan) → 新 model（不改原物件），供逐輪套用或畫面預覽。
 */
import { cfg, nextRound, enabledRounds } from './model.js';
import { rankRound } from './rank.js';
import { assignNextRoundOrder } from './order.js';

const cloneModel = (model) => {
  const athletes = new Map();
  for (const [k, a] of model.athletes) athletes.set(k, { ...a, rounds: Object.fromEntries(Object.entries(a.rounds).map(([r, v]) => [r, { ...v }])) });
  return { ...model, athletes, finishedRounds: { ...model.finishedRounds } };
};

export function planFinish(model, ci, round, opts = {}) {
  const nxt = round === 'F' ? null : nextRound(model, ci, round);
  const sorted = rankRound(model, ci, round);
  const quota = cfg(model, ci, round).quota;
  const autoAdv = sorted.filter((d) => d.adv);
  const tieWarning = round !== 'F' && quota && autoAdv.length > quota ? { quota, actual: autoAdv.length } : null;
  const plan = { ci, round, nextRound: nxt, finish: true, adds: [], removes: [], orders: new Map(), advList: [], tieWarning, error: null };
  if (!nxt) return plan;
  const advList = opts.manualAdvIds ? opts.manualAdvIds.map((id) => sorted.find((d) => d.id === id)).filter(Boolean) : autoAdv;
  if (!advList.length) { plan.finish = false; plan.error = 'NO_ADVANCERS'; return plan; }
  plan.advList = advList.map((d) => d.id);
  for (const d of advList) if (!model.athletes.get(d.id).rounds[nxt]) plan.adds.push(d.id);
  plan.orders = assignNextRoundOrder(model, ci, round, advList);
  return plan;
}

export function applyPlan(model, plan) {
  const m = cloneModel(model);
  if (plan.finish) m.finishedRounds[`${plan.ci}_${plan.round}`] = true;
  if (plan.nextRound) {
    for (const id of plan.adds) m.athletes.get(id).rounds[plan.nextRound] = { order: 0 };
    for (const id of plan.removes) delete m.athletes.get(id).rounds[plan.nextRound];
    for (const [id, order] of plan.orders) { const a = m.athletes.get(id); if (a && a.rounds[plan.nextRound]) a.rounds[plan.nextRound].order = order; }
  }
  return m;
}

export function planRecalc(model) {
  let cur = cloneModel(model);
  const steps = [];
  model.categories.forEach((_, ci) => {
    for (const round of enabledRounds(cur, ci)) {
      if (round === 'F') continue;
      if (!cur.finishedRounds[`${ci}_${round}`]) continue;
      const nxt = nextRound(cur, ci, round); if (!nxt) continue;
      const advList = rankRound(cur, ci, round).filter((d) => d.adv);
      if (!advList.length) continue; // 目前無人晉級 → 不動下一輪
      const plan = { ci, round, nextRound: nxt, finish: false, adds: [], removes: [], orders: new Map(), advList: advList.map((d) => d.id), tieWarning: null, error: null };
      for (const d of advList) if (!cur.athletes.get(d.id).rounds[nxt]) plan.adds.push(d.id);
      const keep = new Set(plan.advList);
      const nxtRank = rankRound(cur, ci, nxt); // 下一輪現況（尚未加入新晉級者；新晉級者沒有成績本來就不會被移除）
      const score = new Map(nxtRank.map((d) => [d.id, d]));
      for (const a of cur.athletes.values()) {
        if (a.catIdx !== ci || !a.rounds[nxt] || keep.has(a.id)) continue;
        const s = score.get(a.id);
        if (s && (s.score > 0 || s.attempts > 0)) continue; // 已有成績 → 保留
        plan.removes.push(a.id);
      }
      // 出場序：在「加入新晉級者、移除落選者」之後的名單上重排（與舊系統相同順序）
      plan.orders = assignNextRoundOrder(applyPlan(cur, { ...plan, orders: new Map() }), ci, round, advList);
      cur = applyPlan(cur, plan);
      steps.push(plan);
    }
  });
  return { steps, model: cur };
}
