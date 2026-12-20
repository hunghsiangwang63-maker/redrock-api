/** 新統一格式 → 計分引擎的 model（與 engine/model.js 的 fromLegacy 產出相同結構）。 */
import { RK } from './constants.js';

export function fromNew({ competition, athletes, results }) {
  const catIdxOf = {}; competition.categories.forEach((c, i) => { catIdxOf[c.id] = i; });
  const categories = competition.categories.map((c) => {
    const rounds = {};
    for (const r of RK) {
      const x = c.rounds[r] || { enabled: false };
      if (!x.enabled && x.mode === undefined) { rounds[r] = { enabled: false }; continue; }
      const probPoints = {}, probNames = {}, probTiers = {}; (x.routes || []).forEach((rt, i) => { if (rt && rt.points != null) probPoints[i] = rt.points; if (rt && rt.name) probNames[i] = rt.name; const t = (rt && rt.tiers) || x.defaultTiers; if (Array.isArray(t) && t.length) probTiers[i] = t; });
      rounds[r] = { enabled: !!x.enabled, mode: x.mode, quota: x.quota, genderQuota: x.genderQuota, problems: (x.routes || []).length, pointsPerProblem: x.defaultPoints, probPoints, probNames, probTiers };
    }
    return { name: c.name, color: c.color, rounds };
  });
  const map = new Map();
  for (const a of athletes) {
    map.set(a.id, { id: a.id, origId: a.registrationId || a.id.replace(/_c\d+$/, ''), bib: a.bib, name: a.name, gender: a.gender, team: a.team, catIdx: catIdxOf[a.categoryId], honorary: !!a.honorary, rounds: { ...a.participation } });
  }
  const finishedRounds = {}; competition.categories.forEach((c, ci) => RK.forEach((r) => { if (c.rounds[r]?.finished) finishedRounds[`${ci}_${r}`] = true; }));
  // results[輪次].routes[路線序][選手代號] → 引擎格式（依選手所屬組別該輪的賽制分派）
  const res = { ifsc: {}, spider: {}, rumble: {} };
  for (const r of RK) { res.ifsc[r] = {}; res.spider[r] = {}; res.rumble[r] = {}; }
  for (const r of RK) {
    const routes = results[r]?.routes || {};
    for (const pi of Object.keys(routes)) for (const [aid, v] of Object.entries(routes[pi])) {
      const a = map.get(aid); if (!a) continue;
      const mode = categories[a.catIdx]?.rounds?.[r]?.mode || 'ifsc';
      if (mode === 'ifsc') { const arr = (res.ifsc[r][aid] ||= []); arr[+pi] = v; }
      else (res[mode][r][pi] ||= {})[aid] = v;
    }
  }
  for (const r of RK) for (const arr of Object.values(res.ifsc[r])) for (let i = 0; i < arr.length; i++) if (arr[i] === undefined) arr[i] = {};
  return { categories, finishedRounds, athletes: map, results: res };
}
