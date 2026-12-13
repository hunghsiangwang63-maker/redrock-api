/**
 * 單一輪次排名。回傳依名次排序的選手清單（含 rank／adv），算法與 2026-12-14 線上版本 getSortedAthletes 完全等價：
 *   排序鍵：有分數者在前 → 分數高者在前 →（決賽 IFSC）前場次名次，由近到遠依序比，名次在前者勝 →
 *            IFSC：頂數↓、頂嘗試↑、區數↓、區嘗試↑ ；Spider／Rumble：嘗試次數少者在前 →
 *            最後比出場序（IFSC 決賽：出場序大者＝較晚爬者勝）／背號。
 *   名次：同分且同分比較條件完全相同才並列（並列後跳號）；榮譽參賽者不給名次（rank=null）、不佔名次序號、不晉級。
 *   晉級：前 quota 名（同名次一起晉級，所以可能超過 quota）；性別保障名額另補。
 */
import { MODE, NO_RANK, cmpBib } from './constants.js';
import { cfg, enabledRounds } from './model.js';
import { athleteResult } from './scoring.js';

const memo = new WeakMap(); // model → { 'ci_R': 結果 }；model 視為不可變，修改後請重新建立 model
export function rankRound(model, ci, round) {
  let m = memo.get(model); if (!m) { m = {}; memo.set(model, m); }
  const k = ci + '_' + round; if (m[k]) return m[k];
  return (m[k] = computeRankRound(model, ci, round));
}

function computeRankRound(model, ci, round) {
  const mode = cfg(model, ci, round).mode;
  const data = [];
  for (const a of model.athletes.values()) {
    if (a.catIdx !== ci || !a.rounds[round]) continue;
    const r = athleteResult(model, ci, a.id, round);
    data.push({ id: a.id, origId: a.origId, bib: a.bib || '', name: a.name, team: a.team || '', gender: a.gender || '', order: a.rounds[round].order || 0, honorary: !!a.honorary, catIdx: ci, round, score: r.score, attempts: r.attempts, ifscSt: r.ifscSt });
  }

  // 決賽 IFSC 同分：依序回溯「決賽之前的各場次」名次（前一場次→更早場次）
  let useBack = false;
  if (round === 'F' && mode === MODE.IFSC) {
    const rl = enabledRounds(model, ci); const fi = rl.indexOf('F');
    const back = fi > 0 ? rl.slice(0, fi).reverse() : [];
    if (back.length) {
      useBack = true;
      const maps = back.map((br) => { const mp = {}; rankRound(model, ci, br).forEach((d) => { mp[d.id] = d.score > 0 && d.rank != null ? d.rank : NO_RANK; }); return mp; });
      data.forEach((d) => { d.qRankArr = maps.map((mp) => (mp[d.id] !== undefined ? mp[d.id] : NO_RANK)); d.qRank = d.qRankArr.join(','); });
    }
  }

  data.sort((a, b) => {
    if (a.score === 0 && b.score === 0) {
      if (mode === MODE.RUMBLE || mode === MODE.SPIDER) {
        const ao = a.order || 0, bo = b.order || 0;
        if (ao === 0 && bo === 0) return cmpBib(a.bib, b.bib);
        if (ao !== bo) return ao - bo;
        return cmpBib(a.bib, b.bib);
      }
      const ao = a.order || 9999, bo = b.order || 9999;
      if (ao !== bo) return ao - bo;
      return cmpBib(a.bib, b.bib);
    }
    if (a.score === 0) return 1;
    if (b.score === 0) return -1;
    if (b.score !== a.score) return b.score - a.score;
    if (useBack && a.qRank !== b.qRank) { for (let i = 0; i < a.qRankArr.length; i++) if (a.qRankArr[i] !== b.qRankArr[i]) return a.qRankArr[i] - b.qRankArr[i]; }
    if (mode === MODE.IFSC && a.ifscSt && b.ifscSt) {
      const as = a.ifscSt, bs = b.ifscSt;
      if (bs.tops !== as.tops) return bs.tops - as.tops;
      if (as.topAtt !== bs.topAtt) return as.topAtt - bs.topAtt;
      if (bs.zones !== as.zones) return bs.zones - as.zones;
      if (as.zoneAtt !== bs.zoneAtt) return as.zoneAtt - bs.zoneAtt;
    }
    if (mode === MODE.RUMBLE || mode === MODE.SPIDER) {
      if (a.attempts !== b.attempts) return a.attempts - b.attempts;
      return cmpBib(a.bib, b.bib);
    }
    if (a.order && b.order) return b.order - a.order;
    return cmpBib(a.bib, b.bib);
  });

  // 名次（榮譽參賽者不給名次、順位遞補）
  let nh = 0, prev = null;
  for (const cur of data) {
    if (cur.honorary) { cur.rank = null; continue; }
    nh++;
    if (!prev) { cur.rank = 1; prev = cur; continue; }
    let same = false;
    if (cur.score > 0 && prev.score > 0 && cur.score === prev.score) {
      if (mode === MODE.IFSC) {
        const as = cur.ifscSt, bs = prev.ifscSt;
        same = !!(as && bs && as.tops === bs.tops && as.topAtt === bs.topAtt && as.zones === bs.zones && as.zoneAtt === bs.zoneAtt);
        if (useBack && cur.qRank !== prev.qRank) same = false;
      } else if (mode === MODE.RUMBLE || mode === MODE.SPIDER) same = cur.attempts === prev.attempts;
      else same = true;
    }
    cur.rank = same ? prev.rank : nh; prev = cur;
  }

  // 晉級
  const q = round !== 'F' ? cfg(model, ci, round).quota : null;
  data._meta = { q, cli: -1, genderQuotaProtected: 0 };
  if (q && data.length > 0) {
    const nhData = data.filter((d) => !d.honorary);
    const cut = nhData[Math.min(q, nhData.length) - 1]; const cutRank = cut ? cut.rank : null;
    data.forEach((d) => { d.adv = !d.honorary && cutRank != null && d.score > 0 && d.rank <= cutRank; d.advExtra = false; });
    const gq = cfg(model, ci, round).genderQuota || { male: 0, female: 0 };
    if ((gq.male || 0) > 0 || (gq.female || 0) > 0) applyGenderQuota(data, q, gq);
    data._meta.cli = data.findIndex((d) => !d.adv);
    data._meta.genderQuotaProtected = data.filter((d) => d.advExtra).length;
  } else data.forEach((d) => { d.adv = false; d.advExtra = false; });
  return data;
}

// 性別保障名額：某性別晉級人數不足時，從該性別名次最好者遞補；超出 quota 時整群移除名次最差者（不得跌破任一性別保障）
function applyGenderQuota(data, q, gq) {
  const eligible = data.filter((d) => d.score > 0 && !d.honorary);
  let advList = eligible.filter((d) => d.adv);
  const cnt = (list, g) => list.filter((d) => d.gender === g).length;
  [['男', gq.male || 0], ['女', gq.female || 0]].forEach(([g, need]) => {
    if (!need) return; const have = cnt(advList, g); if (have >= need) return;
    const candidates = eligible.filter((d) => d.gender === g && !advList.includes(d)).sort((a, b) => a.rank - b.rank).slice(0, need - have);
    candidates.forEach((c) => { c.advExtra = true; c.adv = true; advList.push(c); });
  });
  while (advList.length > q) {
    const removable = advList.filter((c) => !c.advExtra); if (!removable.length) break;
    const worst = Math.max(...removable.map((d) => d.rank));
    const group = removable.filter((d) => d.rank === worst);
    let breaches = false;
    ['男', '女'].forEach((g) => {
      const req = g === '男' ? (gq.male || 0) : (gq.female || 0); if (!req) return;
      const inGroup = group.filter((d) => d.gender === g).length;
      if (inGroup > 0 && cnt(advList, g) - inGroup < req) breaches = true;
    });
    if (breaches) break;
    group.forEach((w) => { w.adv = false; });
    advList = advList.filter((d) => !group.includes(d));
  }
}
