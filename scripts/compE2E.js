/**
 * 新計分系統端到端自動測試（打「正式 API」＋真實 comp 資料庫；會建立 e2e-* 測試賽事，結束後全部刪除，不碰任何真實賽事）。
 *   NODE_PATH=$PWD/node_modules GOOGLE_APPLICATION_CREDENTIALS=<dev 金鑰> API=https://api.redrocktaiwan.com ADMIN_TOKEN_FILE=<員工 JWT 檔> node scripts/compE2E.js [觀眾數=30]
 * 驗證：席位範圍檢查、臨時代碼登入、三種賽制送分、換碼後舊憑證失效、成績更正（原因必填）、觀眾 SSE 延遲、
 *       晉級預覽／逐人移除、榮譽參賽不晉級不計名次、結賽與最終名次、匯出、權限。
 */
const admin = require('firebase-admin'); const { getFirestore } = require('firebase-admin/firestore'); const fs = require('fs');
admin.initializeApp({ projectId: 'redrock-dev-a35c1' });
const store = getFirestore(admin.app(), 'comp');
const API = process.env.API || 'https://api.redrocktaiwan.com'; const ADMIN = fs.readFileSync(process.env.ADMIN_TOKEN_FILE, 'utf8').trim();
const VIEWERS = +(process.argv[2] || 30); const ID = 'e2e-' + new Date().toISOString().slice(0, 10).replace(/-/g, '') + '-' + Math.random().toString(36).slice(2, 6);
const ref = store.collection('competitions').doc(ID);
const pct = (a, p) => { const s = [...a].sort((x, y) => x - y); return s.length ? Math.round(s[Math.min(s.length - 1, Math.floor(s.length * p))]) : null; };
const stats = (a) => ({ n: a.length, p50: pct(a, .5), p95: pct(a, .95), max: pct(a, 1) });
const results = []; const ok = (name, cond, note = '') => { results.push([cond ? '✔' : '✖', name, note]); console.log(cond ? '✔' : '✖', name, note); };
const call = async (method, path, body, token) => {
  const t0 = performance.now(); const r = await fetch(API + path, { method, headers: { 'content-type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  let j = null; try { j = await r.json(); } catch (e) { /* 非 JSON */ } return { status: r.status, body: j, ms: performance.now() - t0 };
};
const adminCall = (m, p, b) => call(m, p, b, ADMIN);

(async () => {
  try {
    // ── 建立測試賽事：A 組 IFSC（資格賽→決賽）、B 組 Rumble、C 組 Spider；每組 8 人，A 組有 1 位榮譽參賽 ──
    const rt = (mode, n, extra = {}) => ({ enabled: true, mode, quota: 4, routes: Array.from({ length: n }, () => ({ ...extra })) });
    await ref.set({ meta: { name: '新系統端到端測試賽', date: new Date().toISOString().slice(0, 10) }, status: 'live', scoringOpen: true, listed: true, seats: [], managers: [],
      categories: [
        { id: 'cA', name: 'A 組 IFSC', rounds: { Q: rt('ifsc', 4), S: { enabled: false }, F: rt('ifsc', 3) } },
        { id: 'cB', name: 'B 組 Rumble', rounds: { Q: rt('rumble', 3), S: { enabled: false }, F: { enabled: false } } },
        { id: 'cC', name: 'C 組 Spider', rounds: { Q: rt('spider', 3, { points: 1000 }), S: { enabled: false }, F: { enabled: false } } },
      ] });
    const mk = (cat, n, honorIdx) => Array.from({ length: n }, (_, i) => ({ id: `${cat}${i + 1}`, data: { registrationId: `${ID}-${cat}${i + 1}`, name: `${cat}選手${i + 1}`, bib: String(100 + i + 1), categoryId: 'c' + cat, ...(i === honorIdx ? { honorary: true } : {}), participation: { Q: { order: i + 1 } } } }));
    const all = [...mk('A', 8, 7), ...mk('B', 8, -1), ...mk('C', 8, -1)];
    const b = store.batch(); all.forEach((a) => b.set(ref.collection('athletes').doc(a.id), a.data)); await b.commit();
    ok('建立測試賽事與 24 位選手', true, ID);
    // 紅石端對應賽事與報名（驗證「算完最終名次自動寫回會員紀錄」）
    const mainDb = admin.firestore(); const RRID = 'e2e-rr-' + ID;
    await mainDb.collection('competitions').doc(RRID).set({ name: 'e2e 紅石賽事', compDocId: ID, scoringSystem: 'competition_management_v2', scoringSyncEnabled: true, e2e: true });
    for (const a of all) await mainDb.collection('competitionRegistrations').doc(`${ID}-${a.id}`).set({ competitionId: RRID, memberName: a.data.name, status: 'confirmed', e2e: true });

    // ── 席位：範圍超過路線數應被拒 ──
    let r = await adminCall('PUT', `/comp/${ID}/seats`, { seats: [{ label: '壞範圍', assignments: [{ categoryId: 'cA', round: 'Q', fromRoute: 1, toRoute: 9 }] }] });
    ok('席位路線範圍超過路線數被拒絕', r.status === 400, `status ${r.status}`);
    r = await adminCall('PUT', `/comp/${ID}/seats`, { seats: [
      { label: 'IFSC-1', assignments: [{ categoryId: 'cA', round: 'Q', fromRoute: 1, toRoute: 2 }, { categoryId: 'cA', round: 'F', fromRoute: 1, toRoute: 3 }] },
      { label: 'IFSC-2', assignments: [{ categoryId: 'cA', round: 'Q', fromRoute: 3, toRoute: 4 }] },
      { label: 'Rumble', assignments: [{ categoryId: 'cB', round: 'Q', fromRoute: 1, toRoute: 3 }] },
      { label: 'Spider', assignments: [{ categoryId: 'cC', round: 'Q', fromRoute: 1, toRoute: 3 }] },
    ] });
    ok('合法席位儲存', r.status === 200, `status ${r.status} ${JSON.stringify(r.body).slice(0, 80)}`);
    const seats = (await adminCall('GET', `/comp/${ID}/seats`)).body; const seatList = (seats && seats.seats) || seats;
    ok('讀回 4 個席位', Array.isArray(seatList) && seatList.length === 4, `n=${seatList && seatList.length}`);
    const tokens = {}; const codes = {};
    for (const s of seatList) {
      const c = await adminCall('POST', `/comp/${ID}/seats/${s.id}/code`, {}); codes[s.label] = c.body && c.body.code;
      const lg = await call('POST', `/comp-judge/${ID}/login-code`, { code: codes[s.label] }); tokens[s.label] = lg.body && lg.body.token;
    }
    ok('四位裁判用臨時代碼登入', Object.values(tokens).every(Boolean));
    const bad = await call('POST', `/comp-judge/${ID}/login-code`, { code: 'AAAAAAAA' });
    ok('錯誤代碼被拒', bad.status >= 400 && bad.status < 500, `status ${bad.status}`);
    const jd = await call('GET', `/comp-judge/${ID}/data`, undefined, tokens['IFSC-1']);
    const jdStr = JSON.stringify(jd.body);
    ok('裁判資料只含被指派的組別輪次、不含個資', jd.status === 200 && jd.body.blocks && jd.body.blocks.every((x) => x.categoryId === 'cA') && !/phone|email|birthday/i.test(jdStr), `blocks ${(jd.body.blocks || []).length}`);
    const wrong = await call('PUT', `/comp-judge/${ID}/result`, { categoryId: 'cB', round: 'Q', routeIndex: 0, athleteId: 'B1', payload: { fails: 1, completed: false } }, tokens['IFSC-1']);
    ok('裁判不能寫非自己範圍（B 組）', [400, 403].includes(wrong.status), `status ${wrong.status} ${wrong.body && wrong.body.error}`);
    const wrongRoute = await call('PUT', `/comp-judge/${ID}/result`, { categoryId: 'cA', round: 'Q', routeIndex: 2, athleteId: 'A1', payload: { top: false, zone: false, topAttempts: 1, zoneAttempts: 1, fails: 1, tried: true } }, tokens['IFSC-1']);
    ok('裁判不能寫範圍外路線（IFSC-1 只有 1～2）', [400, 403].includes(wrongRoute.status), `status ${wrongRoute.status} ${wrongRoute.body && wrongRoute.body.error}`);

    // ── 觀眾 SSE ──
    const sseLag = [], fetchLag = []; let sentAt = 0, ready = 0; const ctls = [];
    for (let i = 0; i < VIEWERS; i++) {
      const ctl = new AbortController(); ctls.push(ctl);
      fetch(`${API}/comp-public/${ID}/stream`, { signal: ctl.signal }).then(async (res) => {
        const reader = res.body.getReader(); const dec = new TextDecoder(); let first = true;
        for (;;) { const { value, done } = await reader.read(); if (done) break; const t1 = performance.now(); const txt = dec.decode(value);
          for (const m of txt.matchAll(/"v":(\d+)/g)) { if (first) { first = false; ready++; continue; } if (sentAt) { sseLag.push(t1 - sentAt); const f0 = performance.now(); fetch(`${API}/comp-public/${ID}?v=${+m[1] - 1}`).then((x) => x.json()).then(() => fetchLag.push(performance.now() - f0)).catch(() => {}); } } }
      }).catch(() => {});
    }
    const t0w = Date.now(); while (ready < VIEWERS && Date.now() - t0w < 20000) await new Promise((x) => setTimeout(x, 100));
    ok(`${VIEWERS} 位觀眾 SSE 連線`, ready >= VIEWERS, `ready ${ready}`);

    // ── 三種賽制送分（逐筆、量測端到端）──
    const sub = async (tok, cat, round, route, ath, payload) => { sentAt = performance.now(); const x = await call('PUT', `/comp-judge/${ID}/result`, { categoryId: cat, round, routeIndex: route, athleteId: ath, payload }, tok); await new Promise((y) => setTimeout(y, 700)); return x; };
    const lat = [];
    // A 組資格賽：選手 A1～A7 依序有不同表現（A8 榮譽）
    const perf = [['top', 1, 1], ['top', 2, 1], ['zone', 3, 2], ['top', 1, 1], ['none', 0, 0], ['zone', 2, 2], ['top', 4, 3], ['top', 1, 1]];
    for (let i = 0; i < 8; i++) {
      const [k, ta, za] = perf[i]; const p = k === 'top' ? { top: true, zone: true, topAttempts: ta, zoneAttempts: za, fails: 0, tried: false } : k === 'zone' ? { top: false, zone: true, topAttempts: ta, zoneAttempts: za, fails: 0, tried: false } : { top: false, zone: false, topAttempts: 1, zoneAttempts: 1, fails: 2, tried: true };
      const x = await sub(tokens['IFSC-1'], 'cA', 'Q', 0, 'A' + (i + 1), p); lat.push(x.ms); if (x.status !== 200) ok('IFSC 送分 A' + (i + 1), false, JSON.stringify(x.body));
      await sub(tokens['IFSC-2'], 'cA', 'Q', 2, 'A' + (i + 1), p);
    }
    const bad2 = await call('PUT', `/comp-judge/${ID}/result`, { categoryId: 'cA', round: 'Q', routeIndex: 0, athleteId: 'A1', payload: { top: true, zone: false, topAttempts: 1, zoneAttempts: 1 } }, tokens['IFSC-1']);
    ok('IFSC 不合理輸入（頂點無區域）被拒', bad2.status === 400, `status ${bad2.status}`);
    for (let i = 1; i <= 8; i++) { const x = await sub(tokens['Rumble'], 'cB', 'Q', 0, 'B' + i, { fails: i % 3, completed: i % 2 === 0 }); lat.push(x.ms); }
    for (let i = 1; i <= 8; i++) { await sub(tokens['Spider'], 'cC', 'Q', 0, 'C' + i, { append: 100 * i }); const x = await sub(tokens['Spider'], 'cC', 'Q', 0, 'C' + i, { append: 50 }); lat.push(x.ms); }
    const undo = await sub(tokens['Spider'], 'cC', 'Q', 0, 'C1', { undoLast: true });
    ok('Spider 附加與復原上一次', undo.status === 200);
    console.log('裁判送出耗時（毫秒，含網路）', stats(lat)); console.log('寫入完成→觀眾 SSE 收到（毫秒，含網路）', stats(sseLag)); console.log('收到通知→讀到新資料（毫秒）', stats(fetchLag));
    ok('觀眾端 SSE 延遲中位數 < 1000 ms、最差 < 2000 ms', pct(sseLag, .5) != null && pct(sseLag, .5) < 1000 && pct(sseLag, 1) < 2000, JSON.stringify(stats(sseLag)));

    // ── 同時送出：4 位裁判各自連續送 20 筆，檢查不漏 ──
    const expectCells = new Set(); const par = [];
    await Promise.all(['IFSC-1', 'IFSC-2'].map(async (lb, j) => { for (let k = 0; k < 20; k++) { const route = j === 0 ? k % 2 : 2 + (k % 2); const ath = 'A' + (1 + (k % 7)); const p = { top: false, zone: false, topAttempts: 1, zoneAttempts: 1, fails: k % 5, tried: true }; expectCells.add(`${route}:${ath}`); par.push((await call('PUT', `/comp-judge/${ID}/result`, { categoryId: 'cA', round: 'Q', routeIndex: route, athleteId: ath, payload: p }, tokens[lb])).status); } }));
    ok('兩位 IFSC 裁判同時各送 20 筆全部成功', par.every((s) => s === 200), `成功 ${par.filter((s) => s === 200).length}/${par.length}`);

    // ── 換碼後舊憑證立即失效 ──
    const seatRumble = seatList.find((s) => s.label === 'Rumble');
    await adminCall('POST', `/comp/${ID}/seats/${seatRumble.id}/code`, {});
    const stale = await call('PUT', `/comp-judge/${ID}/result`, { categoryId: 'cB', round: 'Q', routeIndex: 0, athleteId: 'B1', payload: { fails: 0, completed: true } }, tokens['Rumble']);
    ok('換碼後舊憑證立即失效', stale.status === 401 || stale.status === 403, `status ${stale.status} ${stale.body && stale.body.error}`);
    await adminCall('DELETE', `/comp/${ID}/seats/${seatList.find((s) => s.label === 'Spider').id}/holder`);
    const revoked = await call('GET', `/comp-judge/${ID}/data`, undefined, tokens['Spider']);
    ok('作廢席位後該裁判無法再讀資料', revoked.status === 401 || revoked.status === 403, `status ${revoked.status}`);

    // ── 成績更正：原因必填、寫稽核 ──
    const noReason = await adminCall('PUT', `/comp/${ID}/results/Q`, { categoryId: 'cA', routeIndex: 0, athleteId: 'A1', payload: { top: true, zone: true, topAttempts: 2, zoneAttempts: 1, fails: 0, tried: false } });
    ok('成績更正沒填原因被拒', noReason.status === 400, `status ${noReason.status}`);
    const fixed = await adminCall('PUT', `/comp/${ID}/results/Q`, { categoryId: 'cA', routeIndex: 0, athleteId: 'A1', payload: { top: true, zone: true, topAttempts: 2, zoneAttempts: 1, fails: 0, tried: false }, reason: '端到端測試更正' });
    ok('成績更正成功', fixed.status === 200, `status ${fixed.status}`);
    const aud = await ref.collection('audit').get(); ok('稽核紀錄含裁判送分與更正', aud.docs.some((d) => d.data().type === 'result.judge') && aud.docs.some((d) => /correct/.test(d.data().type || '')), `共 ${aud.size} 筆`);

    // ── 晉級：預覽、逐人移除、榮譽參賽不晉級 ──
    const pv = await adminCall('POST', `/comp/${ID}/categories/cA/rounds/Q/finish-preview`, {});
    const advIds = (pv.body && (pv.body.advIds || pv.body.advList || (pv.body.advancing || []).map((x) => x.id))) || [];
    console.log('預覽晉級名單', JSON.stringify(pv.body).slice(0, 300));
    ok('晉級預覽成功', pv.status === 200, `status ${pv.status}`);
    ok('榮譽參賽（A8）不在晉級名單', !JSON.stringify(pv.body.adv || pv.body.advIds || pv.body.advancing || pv.body).match(/"id":"A8"[^}]*"adv":true/) && !(advIds || []).includes('A8'));
    const fin = await adminCall('POST', `/comp/${ID}/categories/cA/rounds/Q/finish`, advIds.length ? { advIds: advIds.slice(0, Math.max(1, advIds.length - 1)) } : {});
    ok('結束資格賽並晉級（移除一人）', fin.status === 200, `status ${fin.status} ${JSON.stringify(fin.body).slice(0, 120)}`);
    const fAth = (await ref.collection('athletes').get()).docs.filter((d) => d.data().participation && d.data().participation.F);
    ok('決賽名單已建立且不含榮譽參賽者', fAth.length > 0 && !fAth.some((d) => d.id === 'A8'), `決賽 ${fAth.length} 人`);

    // ── 決賽送分、結束、最終名次 ──
    const fIds = fAth.map((d) => d.id);
    for (const [i, id] of fIds.entries()) { const p = { top: i % 2 === 0, zone: true, topAttempts: 1 + (i % 3), zoneAttempts: 1, fails: 0, tried: false }; await call('PUT', `/comp-judge/${ID}/result`, { categoryId: 'cA', round: 'F', routeIndex: 0, athleteId: id, payload: p }, tokens['IFSC-1']); }
    const fin2 = await adminCall('POST', `/comp/${ID}/categories/cA/rounds/F/finish`, {});
    ok('決賽結束', fin2.status === 200, `status ${fin2.status} ${JSON.stringify(fin2.body).slice(0, 100)}`);
    const early = await adminCall('POST', `/comp/${ID}/final-standings`, {});
    ok('賽事未結束時不能算最終名次', early.status === 400 || early.status === 409, `status ${early.status}`);
    const ended = await adminCall('PUT', `/comp/${ID}/settings`, { status: 'ended' }); ok('標記賽事結束', ended.status === 200, `status ${ended.status}`);
    const late = await call('PUT', `/comp-judge/${ID}/result`, { categoryId: 'cC', round: 'Q', routeIndex: 1, athleteId: 'C1', payload: { append: 10 } }, tokens['IFSC-1']);
    ok('賽事結束後裁判不能再寫入', late.status >= 400, `status ${late.status}`);
    const fs2 = await adminCall('POST', `/comp/${ID}/final-standings`, {}); ok('計算最終名次', fs2.status === 200, `status ${fs2.status}`);
    const wb = (fs2.body && fs2.body.writeback) || [];
    ok('算完最終名次自動寫回會員紀錄', wb.length === 1 && wb[0].updated > 0, JSON.stringify(wb).slice(0, 120));
    const reg1 = (await mainDb.collection('competitionRegistrations').doc(`${ID}-A1`).get()).data();
    ok('報名紀錄有名次與參賽人數', !!(reg1 && reg1.result && reg1.result.rank === 1 && reg1.result.participantCount > 0), JSON.stringify(reg1 && reg1.result && { rank: reg1.result.rank, n: reg1.result.participantCount }));
    const rrDoc = (await mainDb.collection('competitions').doc(RRID).get()).data(); ok('紅石賽事標記已完成成績回寫', !!(rrDoc && rrDoc.lastFinalResultsSyncedAt));
    const fsDoc = (await ref.get()).data().finalStandings || {}; const rowsA = (fsDoc.cA && fsDoc.cA.results) || [];
    console.log('A 組最終名次', JSON.stringify(rowsA).slice(0, 400));
    ok('最終名次有資料且榮譽參賽者不佔名次', rowsA.length > 0 && !rowsA.some((x) => (x.athleteId || x.id || x.origId) === 'A8' && x.rank), `共 ${rowsA.length} 列`);

    // ── 觀眾端資料與匯出、權限 ──
    const pub = await call('GET', `/comp-public/${ID}`); const pubStr = JSON.stringify(pub.body);
    ok('觀眾端資料不含席位／管理員／代碼雜湊', pub.status === 200 && !/codeHash|managers|seatPrivate|holder/.test(pubStr));
    for (const k of ['results', 'order']) { const x = await fetch(`${API}/comp-public/${ID}/export/${k}`); ok(`匯出 ${k}`, x.status === 200, `${(await x.arrayBuffer()).byteLength} B`); }
    ok('未登入不能讀管理端', (await call('GET', `/comp/${ID}/overview`)).status === 401);
    ok('裁判憑證不能當員工使用', [401, 403].includes((await call('GET', `/comp/${ID}/overview`, undefined, tokens['IFSC-1'])).status));
    ctls.forEach((c) => c.abort());
  } catch (e) { ok('腳本例外', false, e.stack ? e.stack.split('\n').slice(0, 3).join(' | ') : String(e)); }
  finally {
    require('../src/services/comp/compLiveCache'); 
    try { const mdb = admin.firestore(); const rs = await mdb.collection('competitionRegistrations').where('e2e', '==', true).get(); for (const d of rs.docs) await d.ref.delete(); await mdb.collection('competitions').doc('e2e-rr-' + ID).delete(); } catch (e) { console.log('清理紅石端測試資料失敗', e.message); }
    for (const col of ['athletes', 'results', 'seatPrivate', 'audit']) for (const d of (await ref.collection(col).get()).docs) await d.ref.delete();
    await ref.delete(); console.log('測試賽事已刪除');
    const f = results.filter((x) => x[0] === '✖'); console.log(`\n結果：${results.length - f.length}/${results.length} 通過`); f.forEach((x) => console.log('✖', x[1], x[2]));
    setTimeout(() => process.exit(f.length ? 1 : 0), 300);
  }
})();
