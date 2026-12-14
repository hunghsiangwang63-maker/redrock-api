/**
 * 統一資料模型 ＋ 舊格式轉換。
 *
 * 計分引擎只吃「統一模型」（model），不碰 Firestore 與畫面：
 *   model = {
 *     categories: [{ name, color, rounds: { Q|S|F: 輪次設定 } }],
 *     finishedRounds: { '0_Q': true, ... },
 *     athletes: Map<選手識別, {
 *        id, bib, name, gender, team, catIdx, honorary,
 *        rounds: { Q|S|F: { order } }            // 該選手參加了哪些輪次（一人一份，不再每輪一份文件）
 *     }>,
 *     results: {
 *        ifsc:   { [round]: { [athleteId]: [ {top,zone,topAttempts,zoneAttempts,tried,fails} × 路線數 ] } },
 *        spider: { [round]: { [routeIdx]: { [athleteId]: [各次嘗試分數] } } },
 *        rumble: { [round]: { [routeIdx]: { [athleteId]: { fails, completed } } } },
 *     }
 *   }
 * 選手識別 id：「報名的 origId（跨輪次穩定；現場手動加的選手沒有 origId 時用「組別＋背號＋姓名」）＋@組別」。
 * origId 另存一欄，供回寫會員紀錄使用。
 */
import { RK } from './constants.js';

const toArr = (v) => (Array.isArray(v) ? v : v && typeof v === 'object' ? Object.keys(v).sort((a, b) => a - b).map((k) => v[k]) : []);

// 舊資料的 Firestore dot-path 寫入會把陣列變成 { "0": {...} }，這裡統一轉回陣列
export const normalizeIfscProblems = (v) => toArr(v);

export function fromLegacy(comp, scores = {}) {
  const categories = (comp.categories || []).map((c) => ({ name: c.name, color: c.color, rounds: c.rounds || {} }));
  const athletes = new Map();
  const docToKey = {}; const docRound = {};
  // 識別＝「選手＋組別」：真實賽事中有選手在資格賽與決賽之間換過組別（8/30 賽事），舊資料把他們各存在兩個組別，這裡保持各組別獨立計算
  const baseOf = (a) => a.origId || `k:${a.catIdx}|${a.bib || ''}|${a.name || ''}`;
  const keyOf = (a) => `${baseOf(a)}@${a.catIdx}`;
  const prio = { Q: 0, S: 1, F: 2 };
  for (const [docId, a] of Object.entries(comp.athletes || {})) {
    const k = keyOf(a); docToKey[docId] = k; docRound[docId] = a.round;
    let p = athletes.get(k);
    if (!p) { p = { id: k, origId: baseOf(a), bib: '', name: '', gender: '', team: '', catIdx: a.catIdx, honorary: false, rounds: {}, _p: -1 }; athletes.set(k, p); }
    if (a.honorary) p.honorary = true;
    p.rounds[a.round] = { order: a.order || 0 };
    // 基本資料以「最後一輪」的那份為準（性別／隊伍：後面輪次的文件若是空的，保留前面輪次已有的值）
    if ((prio[a.round] ?? 0) >= p._p) { p._p = prio[a.round] ?? 0; p.bib = a.bib || ''; p.name = a.name || ''; p.gender = a.gender || p.gender; p.team = a.team || p.team; }
  }
  for (const p of athletes.values()) delete p._p;

  const results = { ifsc: {}, spider: {}, rumble: {} };
  // IFSC：scores[docId][round]
  for (const [docId, a] of Object.entries(comp.athletes || {})) {
    const s = scores[docId]; if (!s || !s[a.round]) continue;
    (results.ifsc[a.round] ||= {})[docToKey[docId]] = normalizeIfscProblems(s[a.round]);
  }
  // Spider：scores.spider[round][route][docId] = [嘗試分數] 或 舊格式單一數字
  for (const r of RK) {
    const sp = scores.spider?.[r]; if (sp) {
      for (const pi of Object.keys(sp)) {
        for (const docId of Object.keys(sp[pi] || {})) {
          if (docRound[docId] !== r) continue;
          const v = sp[pi][docId]; const arr = v == null ? [] : Array.isArray(v) ? v : (v > 0 ? [v] : []);
          ((results.spider[r] ||= {})[pi] ||= {})[docToKey[docId]] = arr;
        }
      }
    }
    const ru = scores.rumble?.[r]; if (ru) {
      for (const pi of Object.keys(ru)) {
        const node = ru[pi]; const out = ((results.rumble[r] ||= {})[pi] ||= {});
        if (Array.isArray(node)) node.forEach((docId) => { if (docToKey[docId]) out[docToKey[docId]] = { fails: 0, completed: true }; });
        else for (const docId of Object.keys(node || {})) { if (!docToKey[docId]) continue; const e = node[docId]; out[docToKey[docId]] = { fails: (e && e.fails) || 0, completed: !!(e && e.completed) }; }
      }
    }
  }
  return { categories, finishedRounds: comp.finishedRounds || {}, athletes, results };
}

// 設定讀取（與舊版 cfg() 相同的預設值）
export const cfg = (model, ci, r) => {
  const c = model.categories[ci];
  if (!c || !c.rounds || !c.rounds[r]) return { enabled: false, mode: 'ifsc', problems: 4, quota: 8, pointsPerProblem: 1000 };
  return c.rounds[r];
};
export const enabledRounds = (model, ci) => RK.filter((r) => cfg(model, ci, r).enabled);
export const nextRound = (model, ci, r) => { const i = RK.indexOf(r); return RK.slice(i + 1).find((rr) => cfg(model, ci, rr).enabled) || null; };
