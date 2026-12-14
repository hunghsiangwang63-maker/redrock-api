/**
 * 三種計分模式的「單一選手、單一輪次」算分。純函式：只讀 model。
 *   IFSC   ：每條路線 頂 25／區 10，每多一次嘗試扣 0.1；總分四捨五入到 0.1；同分比 頂數、頂嘗試、區數、區嘗試。
 *   Spider ：每條路線取所有嘗試中的最高分；嘗試次數＝第一次拿到該最高分的次序；有分數的路線才計嘗試。
 *   Rumble ：每條路線的總分池由「同組完攀者」均分（四捨五入），選手分數＝完攀路線得分合計；嘗試次數＝完攀路線 (失敗數+1) 合計。
 */
import { MODE } from './constants.js';
import { cfg, normalizeIfscProblems } from './model.js';

const calcP = (p) => {
  if (p && p.top) return 25 - Math.max(0, p.topAttempts - 1) * 0.1;
  if (p && p.zone) return 10 - Math.max(0, p.zoneAttempts - 1) * 0.1;
  return 0;
};

export function ifscStats(model, athleteId, round) {
  const ps = normalizeIfscProblems(model.results.ifsc?.[round]?.[athleteId]);
  let tops = 0, topAtt = 0, zones = 0, zoneAtt = 0, total = 0;
  ps.forEach((p) => { total += calcP(p); if (p.top) { tops++; topAtt += p.topAttempts; } if (p.zone) { zones++; zoneAtt += p.zoneAttempts; } });
  return { score: Math.round(total * 10) / 10, tops, topAtt, zones, zoneAtt };
}

// ── Spider ──
export const spiderAttempts = (model, id, r, pi) => model.results.spider?.[r]?.[pi]?.[id] || [];
export const spiderRouteScore = (model, id, r, pi) => { const a = spiderAttempts(model, id, r, pi); return a.length ? Math.max(...a) : 0; };
export const spiderRouteAttemptCount = (model, id, r, pi) => {
  const a = spiderAttempts(model, id, r, pi); if (!a.length) return 0;
  const max = Math.max(...a); for (let i = 0; i < a.length; i++) if (a[i] === max) return i + 1; return a.length;
};
export const spiderTotals = (model, ci, id, r) => {
  const n = cfg(model, ci, r).problems || 15; let score = 0, attempts = 0;
  for (let i = 0; i < n; i++) { const s = spiderRouteScore(model, id, r, i); score += s; if (s > 0) attempts += spiderRouteAttemptCount(model, id, r, i); }
  return { score, attempts };
};

// ── Rumble ──
const rumbleEntry = (model, id, r, pi) => model.results.rumble?.[r]?.[pi]?.[id] || { fails: 0, completed: false };
// ci 有給：只算該組別的完攀者（均分分母依組別分開）
export const rumbleCompleters = (model, r, pi, ci) => {
  const node = model.results.rumble?.[r]?.[pi]; if (!node) return [];
  const ids = Object.keys(node).filter((id) => node[id] && node[id].completed);
  if (ci == null) return ids;
  return ids.filter((id) => model.athletes.get(id)?.catIdx === ci);
};
const rumbleRoutePoints = (model, ci, r, pi) => {
  const cf = cfg(model, ci, r);
  if (cf.probPoints && cf.probPoints[pi] != null && cf.probPoints[pi] !== '') return cf.probPoints[pi];
  return cf.pointsPerProblem || 1000;
};
export const rumbleRouteScore = (model, ci, r, pi) => {
  const total = rumbleRoutePoints(model, ci, r, pi); const c = rumbleCompleters(model, r, pi, ci);
  return c.length ? Math.round(total / c.length) : 0;
};
export const rumbleTotals = (model, ci, id, r) => {
  const n = cfg(model, ci, r).problems || 15; let score = 0, attempts = 0;
  for (let i = 0; i < n; i++) {
    if (rumbleCompleters(model, r, i).includes(id)) {
      score += rumbleRouteScore(model, ci, r, i);
      const e = rumbleEntry(model, id, r, i); attempts += e.completed ? e.fails + 1 : e.fails;
    }
  }
  return { score: Math.round(score), attempts };
};

// 單一選手在某輪次的 {score, attempts, ifscSt}
export function athleteResult(model, ci, id, r) {
  const mode = cfg(model, ci, r).mode;
  if (mode === MODE.RUMBLE) return { ...rumbleTotals(model, ci, id, r), ifscSt: null };
  if (mode === MODE.SPIDER) return { ...spiderTotals(model, ci, id, r), ifscSt: null };
  const st = ifscStats(model, id, r); return { score: st.score, attempts: 0, ifscSt: st };
}
