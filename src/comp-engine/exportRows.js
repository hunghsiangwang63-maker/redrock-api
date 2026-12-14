/**
 * Excel 匯出的「表格內容」（純函式；回傳 [{ name, rows }]，由呼叫端寫成 xlsx）。欄位與舊系統
 * exportOrderExcel／exportIfscOrderExcel／exportResultsExcel 完全相同。
 */
import { RK, MODE, cmpBib } from './constants.js';
import { cfg, enabledRounds, normalizeIfscProblems } from './model.js';
import { rankRound } from './rank.js';
import { spiderRouteScore, spiderRouteAttemptCount, spiderAttempts, rumbleCompleters, rumbleRouteScore } from './scoring.js';

const RN = { Q: '資格賽', S: '準決賽', F: '決賽' };
const sheetName = (s) => s.substring(0, 31);
const orderSort = (list) => list.sort((a, b) => { const ao = a.order || 9999, bo = b.order || 9999; if (ao !== bo) return ao - bo; return cmpBib(a.bib || 'zzz', b.bib || 'zzz'); });
const routeLabel = (model, ci, r, pi) => { const c = cfg(model, ci, r); return c.probNames && c.probNames[pi] ? c.probNames[pi] : 'B' + (pi + 1); };
const entries = (model, ci, r) => [...model.athletes.values()].filter((a) => a.catIdx === ci && a.rounds[r]).map((a) => ({ ...a, order: a.rounds[r].order || 0 }));
const rankText = (d) => (d.honorary ? '榮譽' : d.score > 0 ? d.rank : '');

/** 全部組別、輪次的出場序（一個輪次一張表）。 */
export function orderSheets(model, categoryNames) {
  const out = [];
  model.categories.forEach((cat, ci) => RK.forEach((r) => {
    if (!cfg(model, ci, r).enabled) return;
    const list = orderSort(entries(model, ci, r)); if (!list.length) return;
    const name = categoryNames ? categoryNames[ci] : cat.name;
    out.push({ name: sheetName(name + RN[r]), rows: [['出場序', '背號', '姓名', '所屬團體', '性別', '組別', '輪次'], ...list.map((a) => [a.order || '', a.bib || '', a.name, a.team || '', a.gender || '', name, RN[r]])] });
  }));
  return out;
}

/** 單一組別輪次的出場序（含上一輪名次）。 */
export function ifscOrderSheet(model, ci, r) {
  if (!cfg(model, ci, r).enabled) return null;
  const list = orderSort(entries(model, ci, r)); if (!list.length) return null;
  const rounds = enabledRounds(model, ci); const prev = rounds.slice(0, rounds.indexOf(r)).pop() || null;
  const header = ['出場序', '背號', '姓名', '所屬團體']; if (prev) header.push(RN[prev] + '名次');
  const prevRank = prev ? new Map(rankRound(model, ci, prev).map((d) => [d.id, d])) : null;
  const rows = [header, ...list.map((a) => { const row = [a.order || '', a.bib || '', a.name, a.team || '']; if (prev) { const e = prevRank.get(a.id); row.push(a.rounds[prev] && e && e.score > 0 ? (e.honorary ? '榮譽' : e.rank) : ''); } return row; })];
  return { name: sheetName(model.categories[ci].name + RN[r] + '出場序'), rows };
}

/** 全部組別、輪次的成績。 */
export function resultSheets(model) {
  const out = [];
  model.categories.forEach((cat, ci) => RK.forEach((r) => {
    if (!cfg(model, ci, r).enabled) return;
    const data = rankRound(model, ci, r); if (!data.length) return;
    const mode = cfg(model, ci, r).mode; const n = cfg(model, ci, r).problems || 4; const rows = [];
    if (mode === MODE.IFSC) {
      const header = ['名次', '出場序', '背號', '姓名', '所屬團體', '性別'];
      for (let i = 0; i < n; i++) header.push(routeLabel(model, ci, r, i) + ' Top嘗試', routeLabel(model, ci, r, i) + ' Zone嘗試', routeLabel(model, ci, r, i) + ' 未達成失敗次數');
      header.push('總分'); const showQ = r !== 'Q' && cfg(model, ci, 'Q').enabled; if (showQ) header.push('資格賽成績'); rows.push(header);
      const q = showQ ? new Map(rankRound(model, ci, 'Q').map((d) => [d.id, d])) : null;
      data.forEach((d) => {
        const ps = normalizeIfscProblems(model.results.ifsc?.[r]?.[d.id]);
        const row = [rankText(d), d.order || '', d.bib, d.name, d.team || '', d.gender || ''];
        for (let i = 0; i < n; i++) { const p = ps[i] || { top: false, zone: false, topAttempts: 1, zoneAttempts: 1, fails: 0 }; const zr = p.zone || p.top; row.push(p.top ? p.topAttempts : '', zr ? p.zoneAttempts : '', !p.top && p.fails > 0 ? p.fails : ''); }
        row.push(d.score || '');
        if (showQ) { const e = q.get(d.id); row.push(e && e.score > 0 ? e.score : ''); }
        rows.push(row);
      });
    } else {
      const header = ['名次', '背號', '姓名', '所屬團體', '性別', '總分', '總嘗試次數'];
      for (let i = 0; i < n; i++) header.push(routeLabel(model, ci, r, i) + ' 分數', routeLabel(model, ci, r, i) + ' 嘗試次數');
      rows.push(header);
      data.forEach((d) => {
        const row = [rankText(d), d.bib, d.name, d.team || '', d.gender || '', d.score || '', d.attempts || ''];
        for (let i = 0; i < n; i++) {
          if (mode === MODE.RUMBLE) {
            const done = rumbleCompleters(model, r, i).includes(d.id); const e = model.results.rumble?.[r]?.[i]?.[d.id];
            row.push(done ? rumbleRouteScore(model, ci, r, i) : '', done ? e.fails + 1 : '');
          } else {
            const arr = spiderAttempts(model, d.id, r, i); row.push(spiderRouteScore(model, d.id, r, i) || '', arr.length ? spiderRouteAttemptCount(model, d.id, r, i) : '');
          }
        }
        rows.push(row);
      });
    }
    out.push({ name: sheetName(cat.name + RN[r]), rows });
  }));
  return out;
}
