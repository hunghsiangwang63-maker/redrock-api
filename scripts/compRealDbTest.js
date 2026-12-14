/**
 * 用「真實的新資料庫 comp」量測延遲與併發（會建立一場測試賽事 loadtest-*，結束後全部刪除；不碰任何正式資料）。
 *   NODE_PATH=$PWD/node_modules GOOGLE_APPLICATION_CREDENTIALS=<dev 金鑰> node scripts/compRealDbTest.js [觀眾數=50] [每位裁判送出次數=40]
 * 量測：①裁判送出（HTTP，後端交易寫入）耗時 ②「寫入完成 → 觀眾端 SSE 收到通知」延遲 ③「收到通知 → 讀到新資料」延遲 ④3 位裁判同時送出後資料是否一筆不漏
 */
const admin = require('firebase-admin'); const { getFirestore } = require('firebase-admin/firestore');
process.env.JWT_SECRET = process.env.JWT_SECRET || 'loadtest-secret'; process.env.COMP_DB_MODE = 'merged';
admin.initializeApp({ projectId: 'redrock-dev-a35c1' });
const store = getFirestore(admin.app(), 'comp');
const compDb = require('../src/services/comp/compDb'); compDb.getCompStore = () => store;
const express = require('express'); const http = require('http');
const T = require('../src/services/comp/compSeatService'); const jwt = require('jsonwebtoken');
const VIEWERS = +(process.argv[2] || 50), PER = +(process.argv[3] || 40);
const ID = 'loadtest-' + Date.now(); const ref = store.collection('competitions').doc(ID);
const pct = (a, p) => { const s = [...a].sort((x, y) => x - y); return s.length ? Math.round(s[Math.min(s.length - 1, Math.floor(s.length * p))]) : null; };
const stats = (a) => ({ n: a.length, p50: pct(a, .5), p95: pct(a, .95), max: pct(a, 1) });

(async () => {
  const app = express(); app.use(express.json());
  app.use('/comp-judge', require('../src/routes/compJudge')); app.use('/comp-public', require('../src/routes/compPublic'));
  const srv = http.createServer(app).listen(0); const base = `http://127.0.0.1:${srv.address().port}`;
  const actor = { id: 'lt', name: '測試', role: 'super_admin' };
  try {
    // 建立測試賽事（30 位選手、1 組、資格賽 IFSC 4 條路線，3 個席位各負責 1～4 條）
    await ref.set({ meta: { name: '延遲測試', date: '2026-12-14' }, status: 'live', scoringOpen: true, listed: true, seats: [], managers: [], categories: [{ id: 'c1', name: 'A', rounds: { Q: { enabled: true, mode: 'ifsc', quota: 10, routes: [{}, {}, {}, {}] }, S: { enabled: false }, F: { enabled: false } } }] });
    const b = store.batch(); for (let i = 1; i <= 30; i++) b.set(ref.collection('athletes').doc('a' + i), { name: '選手' + i, bib: String(100 + i), categoryId: 'c1', participation: { Q: { order: i } } }); await b.commit();
    await T.saveSeats(store, { compId: ID, seats: [1, 2, 3].map((n) => ({ label: '裁判' + n, assignments: [{ categoryId: 'c1', round: 'Q', fromRoute: 1, toRoute: 4 }] })), actor });
    const tokens = []; for (const s of ['s1', 's2', 's3']) { const r = await T.issueCode(store, { compId: ID, seatId: s, actor }); tokens.push((await T.loginCode(store, jwt, { compId: ID, code: r.code })).token); }

    // 觀眾：VIEWERS 條 SSE 連線，收到通知後立刻讀資料
    const sseLag = [], fetchLag = []; const sentAt = new Map(); let ready = 0; const ctls = [];
    for (let i = 0; i < VIEWERS; i++) {
      const ctl = new AbortController(); ctls.push(ctl);
      fetch(`${base}/comp-public/${ID}/stream`, { signal: ctl.signal }).then(async (res) => {
        const reader = res.body.getReader(); const dec = new TextDecoder(); let first = true;
        for (;;) { const { value, done } = await reader.read(); if (done) break; const txt = dec.decode(value); const t1 = performance.now();
          for (const m of txt.matchAll(/"v":(\d+)/g)) { if (first) { first = false; ready++; continue; }
            const t0 = sentAt.get('last'); if (t0) { sseLag.push(t1 - t0); const f0 = performance.now(); fetch(`${base}/comp-public/${ID}?v=${+m[1] - 1}`).then((r) => r.json()).then(() => fetchLag.push(performance.now() - f0)).catch(() => {}); } } }
      }).catch(() => {});
    }
    while (ready < VIEWERS) await new Promise((r) => setTimeout(r, 50));
    console.log(`觀眾 ${VIEWERS} 條 SSE 已連線`);

    // 單一裁判逐筆送出（量測端到端）
    const submit = async (tok, route, ath, payload) => { const t0 = performance.now(); const r = await fetch(`${base}/comp-judge/${ID}/result`, { method: 'PUT', headers: { 'content-type': 'application/json', Authorization: 'Bearer ' + tok }, body: JSON.stringify({ categoryId: 'c1', round: 'Q', routeIndex: route, athleteId: ath, payload }) }); const ms = performance.now() - t0; if (!r.ok) throw new Error('submit ' + r.status + ' ' + (await r.text())); return ms; };
    const expect = new Set(); const single = []; for (let i = 0; i < 10; i++) { expect.add('0:a' + (i + 1)); sentAt.set('last', performance.now()); const ms = await submit(tokens[0], 0, 'a' + (i + 1), { top: true, zone: true, topAttempts: 1, zoneAttempts: 1 }); sentAt.set('last', performance.now() - 0); single.push(ms); await new Promise((r) => setTimeout(r, 800)); }
    console.log('①裁判送出耗時（毫秒，含交易寫入）', stats(single));
    console.log('②寫入完成→觀眾 SSE 收到（毫秒）', stats(sseLag)); console.log('③收到通知→讀到新資料（毫秒）', stats(fetchLag));

    // 併發：3 位裁判同時、各自對不同路線＋重疊選手連續送出
    const par = []; const t0 = performance.now();
    await Promise.all(tokens.map(async (tok, j) => { for (let k = 0; k < PER; k++) { expect.add(`${(j + k) % 4}:a${1 + ((k * 7 + j) % 30)}`); } for (let k = 0; k < PER; k++) par.push(await submit(tok, (j + k) % 4, 'a' + (1 + ((k * 7 + j) % 30)), { top: k % 2 === 0, zone: true, topAttempts: 1 + (k % 3), zoneAttempts: 1 }).catch((e) => { par.errors = (par.errors || 0) + 1; return null; })); }));
    const wall = performance.now() - t0; const okPar = par.filter((x) => x != null);
    console.log(`④3 位裁判同時送出各 ${PER} 筆：成功 ${okPar.length}/${3 * PER}，耗時`, stats(okPar), `總時間 ${Math.round(wall)}ms`);
    // 檢查資料：每筆最後一次寫入都在（以各裁判最後寫的欄位為準）
    const res = (await ref.collection('results').doc('Q').get()).data().routes; let cells = 0; Object.values(res).forEach((m) => { cells += Object.keys(m).length; });
    console.log(`結果文件內的成績格數 ${cells}，預期 ${expect.size}`, cells === expect.size ? '✔ 一筆不漏' : '✖ 有遺漏或多出');
    ctls.forEach((c) => c.abort());
  } finally {
    require('../src/services/comp/compLiveCache').stopAll();
    for (const col of ['athletes', 'results', 'seatPrivate', 'audit']) for (const d of (await ref.collection(col).get()).docs) await d.ref.delete();
    await ref.delete(); console.log('測試資料已刪除'); srv.closeAllConnections(); srv.close(); setTimeout(() => process.exit(0), 300);
  }
})().catch((e) => { console.error('失敗', e); process.exit(1); });
