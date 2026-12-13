/**
 * 下一輪出場序：上一輪名次反序（最差者第 1 個出場、最好者最後出場）。
 * 以「名次」分組（名次相同＝所有同分比較條件都相同），組內才用：
 *   上一輪為 IFSC：上一輪出場序大者先出場；否則：背號大者先出場。
 * advList：上一輪晉級者（由 rankRound 排好序，名次好→差）。回傳 Map<選手識別, 出場序>。
 */
import { MODE, cmpBib } from './constants.js';
import { cfg } from './model.js';

export function assignNextRoundOrder(model, ci, round, advList) {
  const isIfscPrev = cfg(model, ci, round).mode === MODE.IFSC;
  const groups = []; let cur = null;
  advList.forEach((d) => { if (!cur || d.rank !== cur.rank) { cur = { rank: d.rank, members: [d] }; groups.push(cur); } else cur.members.push(d); });
  groups.forEach((g) => g.members.sort((a, b) => (isIfscPrev ? (b.order || 0) - (a.order || 0) : cmpBib(b.bib, a.bib))));
  const ordered = []; groups.slice().reverse().forEach((g) => g.members.forEach((d) => ordered.push(d)));
  const out = new Map(); ordered.forEach((d, i) => out.set(d.id, i + 1)); return out;
}
