/**
 * 組別最終排名（跨輪次）：已晉級者以最深輪次成績排序、未晉級者以自己那輪的名次墊底；榮譽參賽者不給名次。
 * computeCategoryStandings / computeFinalStandings 的等價實作。
 */
import { RK, MODE, NO_RANK, cmpBib } from './constants.js';
import { cfg, enabledRounds } from './model.js';
import { athleteResult } from './scoring.js';
import { rankRound } from './rank.js';

export function categoryStandings(model, ci) {
  const enabled = enabledRounds(model, ci);
  if (!enabled.length) return { athletes: [], activeRound: null, lowestRound: null };
  const hasScore = (rr) => { for (const a of model.athletes.values()) { if (a.catIdx !== ci || !a.rounds[rr]) continue; if (athleteResult(model, ci, a.id, rr).score > 0) return true; } return false; };
  let activeRound = null;
  for (let i = RK.length - 1; i >= 0; i--) { const rr = RK[i]; if (!cfg(model, ci, rr).enabled) continue; if (hasScore(rr)) { activeRound = rr; break; } }
  if (!activeRound) activeRound = enabled[0];
  const lowestRound = enabled[0];
  const prio = { F: 2, S: 1, Q: 0 };

  const uniq = [];
  for (const a of model.athletes.values()) {
    if (a.catIdx !== ci) continue;
    const rs = Object.keys(a.rounds); if (!rs.length) continue;
    const top = rs.reduce((x, y) => (prio[y] > prio[x] ? y : x));
    uniq.push({ id: a.id, origId: a.origId, round: top, bib: a.bib, name: a.name, team: a.team, gender: a.gender, honorary: a.honorary });
  }
  const entryOf = (ath, r) => rankRound(model, ci, r).find((d) => d.id === ath.id) || null;

  const prevRoundRank = {}; uniq.forEach((a) => { const e = entryOf(a, a.round); prevRoundRank[a.id] = e && e.score > 0 ? e.rank : NO_RANK; });
  const ai = enabled.indexOf(activeRound); const prevActive = ai > 0 ? enabled[ai - 1] : null;
  const qualRank = {};
  if (prevActive) uniq.forEach((a) => { if (a.round !== activeRound) return; const e = entryOf(a, prevActive); qualRank[a.id] = e && e.score > 0 ? e.rank : NO_RANK; });
  const awaiting = (a) => !!prevActive && a.round === activeRound;

  const activeSorted = rankRound(model, ci, activeRound); const pos = {}; activeSorted.forEach((d, i) => { pos[d.id] = i; });
  uniq.sort((a, b) => {
    const ae = entryOf(a, activeRound), be = entryOf(b, activeRound);
    const as = ae ? ae.score : 0, bs = be ? be.score : 0;
    if (as > 0 && bs === 0) return -1; if (bs > 0 && as === 0) return 1;
    if (as > 0 && bs > 0) return (ae ? pos[ae.id] : 999) - (be ? pos[be.id] : 999);
    const af = awaiting(a), bf = awaiting(b);
    if (af && !bf) return -1; if (bf && !af) return 1;
    if (af && bf) { const aq = qualRank[a.id] || NO_RANK, bq = qualRank[b.id] || NO_RANK; if (aq !== bq) return aq - bq; return String(a.bib || 'zzz').localeCompare(String(b.bib || 'zzz'), undefined, { numeric: true }); }
    return (prevRoundRank[a.id] || NO_RANK) - (prevRoundRank[b.id] || NO_RANK);
  });

  const activeMode = cfg(model, ci, activeRound).mode;
  let lastScore = null, lastAtt = null, lastStart = 1, lastQ = null;
  uniq.forEach((a, i) => {
    const e = entryOf(a, activeRound);
    const score = e && e.score > 0 ? e.score : 0; const atts = e ? (e.attempts || 0) : 0;
    const qr = activeRound === 'F' && activeMode === MODE.IFSC && e && e.qRank !== undefined ? e.qRank : null;
    if (score > 0) {
      const same = lastScore !== null && score === lastScore && ((activeMode !== MODE.RUMBLE && activeMode !== MODE.SPIDER) || atts === lastAtt) && qr === lastQ;
      if (!same) { lastScore = score; lastAtt = atts; lastQ = qr; lastStart = i + 1; }
      a._rank = lastStart;
    } else if (awaiting(a)) a._rank = i + 1; else a._rank = null;
  });
  return { athletes: uniq, activeRound, lowestRound };
}

export function finalStandings(model, ci) {
  const std = categoryStandings(model, ci);
  const list = std.athletes.filter((a) => !a.honorary);
  if (!list.length) return { participantCount: 0, results: [] };
  let maxFinal = 0; list.forEach((a) => { if (a._rank && a._rank > maxFinal) maxFinal = a._rank; });
  let next = maxFinal + 1, lastKey = null, lastRank = null;
  const results = list.map((a) => {
    let rank;
    if (a._rank) rank = a._rank;
    else {
      const e = rankRound(model, ci, a.round).find((d) => d.id === a.id);
      const own = e && e.score > 0 ? e.rank : null;
      const key = a.round + '__' + (own == null ? 'noscore' : own);
      if (key === lastKey) rank = lastRank; else { rank = next; lastKey = key; lastRank = rank; next++; }
    }
    return { id: a.id, origId: a.origId, bib: a.bib || null, name: a.name || '', rank };
  });
  return { participantCount: list.length, results };
}
