/**
 * 計分系統資料遷移（舊 redrock-comp → 新格式）與影子比對。預設只讀、不寫任何資料庫。
 *   node scripts/migrateComp.js                 讀全部賽事，轉成新格式，輸出報告＋用引擎比對「舊格式直算」與「新格式直算」的每一輪排名
 *   node scripts/migrateComp.js --out DIR       另把每場賽事的新格式 JSON（無個資）寫到 DIR
 *   node scripts/migrateComp.js --commit        （需 COMP_DB_MODE=merged 且新資料庫 comp 已建立）寫入新資料庫；未指定 --only 時拒絕執行
 *   --sponsors                                  另把贊助商資料複製到新資料庫（需 merged 模式；已存在不覆蓋）
 *   --only <舊賽事id>                           只處理指定賽事
 * 用法：NODE_PATH=$PWD/node_modules railway run --service redrock-api node scripts/migrateComp.js
 */
const fs = require('fs'); const path = require('path');
const args = process.argv.slice(2); const has = (f) => args.includes(f); const val = (f) => { const i = args.indexOf(f); return i >= 0 ? args[i + 1] : null; };

(async () => {
  const { getCompDb } = require('../src/config/compFirebase');
  require('../src/config/firebase').initFirebase();   // 寫入新資料庫（主專案 comp 具名庫）需要預設 app
  const E = await import('../src/comp-engine/index.js'); const { toNew } = await import('../src/comp-engine/toNew.js');
  const db = getCompDb(); if (!db) { console.error('沒有 COMP_FIREBASE_SA'); process.exit(1); }
  const only = val('--only'); const out = val('--out');
  if (has('--commit') && !only) { console.error('--commit 必須搭配 --only <賽事id>（一次一場，避免誤寫）'); process.exit(1); }
  const snaps = (await db.collection('competitions').get()).docs.filter((d) => !only || d.id === only);
  let diffs = 0;
  for (const d of snaps) {
    const comp = d.data(); const sc = (await d.ref.collection('data').doc('scores').get()).data() || {};
    const scores = { ...(sc.ifsc || {}), ifsc: sc.ifsc || {}, spider: sc.spider || {}, rumble: sc.rumble || {} };
    const nw = toNew(comp, scores);
    const legacy = E.fromLegacy(comp, { ...(sc.ifsc || {}), spider: sc.spider || {}, rumble: sc.rumble || {} });
    const fresh = E.fromNew(nw);
    let rounds = 0, bad = 0;
    (comp.categories || []).forEach((_, ci) => ['Q', 'S', 'F'].forEach((r) => {
      if (!E.cfg(legacy, ci, r).enabled) return; rounds++;
      const f = (m) => JSON.stringify(E.rankRound(m, ci, r).map((x) => [x.origId, x.score, x.attempts, x.rank, !!x.adv]));
      if (f(legacy) !== f(fresh)) { bad++; console.log(`  ✖ 不一致 組${ci} ${r}`); }
    }));
    diffs += bad;
    const rp = nw.report;
    console.log(`${d.id}｜${comp.eventName}｜選手 ${nw.athletes.length}｜比對 ${rounds} 輪，不一致 ${bad}｜未搬個資欄位 ${rp.droppedPii}｜賽制不符殘留 ${rp.droppedOtherModeResults}｜換組別 ${rp.categoryMoves.length}｜無 origId ${rp.noOrigId}｜待人工對應裁判 ${rp.unmatchedJudges.length}／管理員 ${rp.managers.length}`);
    if (out) { fs.mkdirSync(out, { recursive: true }); fs.writeFileSync(path.join(out, `${d.id}.json`), JSON.stringify({ competition: nw.competition, athletes: nw.athletes, results: nw.results, report: { ...rp, unmatchedJudges: rp.unmatchedJudges.map((j) => j.name) } })); }
    if (has('--commit')) {
      const { getCompStore, isMerged } = require('../src/services/comp/compDb'); if (!isMerged()) { console.error('COMP_DB_MODE 不是 merged，拒絕寫入'); process.exit(1); }
      if (bad) { console.error('影子比對有不一致，拒絕寫入'); process.exit(1); }
      const store = getCompStore(); const cref = store.collection('competitions').doc(d.id);
      if ((await cref.get()).exists) { console.error('新資料庫已有同 id 賽事，拒絕覆蓋'); process.exit(1); }
      await cref.set({ ...nw.competition, seats: [], managers: [] });
      for (let i = 0; i < nw.athletes.length; i += 400) { const b = store.batch(); nw.athletes.slice(i, i + 400).forEach((a) => { const { id, ...rest } = a; b.set(cref.collection('athletes').doc(id), rest); }); await b.commit(); }
      for (const r of ['Q', 'S', 'F']) await cref.collection('results').doc(r).set(nw.results[r]);
      console.log('  ✔ 已寫入新資料庫');
    }
  }
  if (has('--sponsors')) { // 贊助商（含 _settings 顯示期間）整批複製到新資料庫；已存在的不覆蓋
    const { getCompStore, isMerged } = require('../src/services/comp/compDb'); if (!isMerged()) { console.error('COMP_DB_MODE 不是 merged，拒絕寫入'); process.exit(1); }
    const store = getCompStore(); const sp = (await db.collection('sponsors').get()).docs; let n = 0;
    for (const d of sp) { const ref = store.collection('sponsors').doc(d.id); if (!(await ref.get()).exists) { await ref.set(d.data()); n++; } }
    console.log(`贊助商：來源 ${sp.length} 筆，新增 ${n} 筆`);
  }
  console.log(diffs ? `\n共 ${diffs} 輪不一致` : '\n全部輪次一致 ✔');
})().catch((e) => { console.error(e); process.exit(1); });
