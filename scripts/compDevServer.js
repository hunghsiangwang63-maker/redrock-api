/**
 * 新版計分系統本機開發伺服器：用「記憶體假資料庫」＋真實遷移資料（去識別化測資）跑 compAdmin／compJudge／compPublic 路由，
 * 供員工端計分管理頁、裁判頁、觀眾頁本機測試。不連任何真實資料庫，不需金鑰。  node scripts/compDevServer.js [埠，預設 3011]
 * 登入一律視為總管理者（開發用）；代碼登入限流照常。賽事 id 固定為 demo。
 */
const path = require('path'); const fs = require('fs');
process.env.JWT_SECRET = process.env.JWT_SECRET || 'dev-secret';
const { makeDb } = require('../src/services/comp/fakeDb');
const db = makeDb();
const stub = (rel, exp) => { const p = require.resolve(rel); require.cache[p] = { id: p, filename: p, loaded: true, exports: exp }; };
stub('../src/services/comp/compDb', { isMerged: () => true, getCompStore: () => db, requireMerged: (q, s, n) => n(), mode: () => 'merged', COMP_DB_ID: 'comp' });
stub('../src/config/firebase', { getDb: () => db });
const pass = (q, s, n) => n();
stub('../src/middleware/auth', { authenticate: (req, res, next) => { req.staff = { id: 'dev', name: '開發管理員', role: 'super_admin' }; next(); }, authenticateMember: (req, res, next) => { req.member = { id: req.headers['x-dev-member'] || 'm1' }; next(); }, auditLog: () => pass });
const express = require('express'); const cors = require('cors');
(async () => {
  const { toNew } = await import('../src/comp-engine/toNew.js');
  const fx = JSON.parse(fs.readFileSync(path.join(__dirname, '../src/comp-engine/__fixtures__/legacy-comp2.json'), 'utf8'));
  const nw = toNew(fx.comp, { ...fx.scores.ifsc, ifsc: fx.scores.ifsc, spider: fx.scores.spider, rumble: fx.scores.rumble });
  nw.competition.categories.forEach((c) => Object.values(c.rounds).forEach((r) => { if (r) r.finished = false; }));
  nw.competition.status = 'live'; nw.competition.scoringOpen = true; nw.competition.seats = []; nw.competition.managers = []; nw.competition.listed = true;
  nw.competition.meta.name = nw.competition.meta.name || '示範賽事'; nw.competition.meta.date = '2026-12-19';
  const s = db.store; s.set('members/m1', { name: '測試裁判會員' }); s.set('competitions/demo', JSON.parse(JSON.stringify(nw.competition)));
  nw.athletes.forEach((a) => s.set(`competitions/demo/athletes/${a.id}`, JSON.parse(JSON.stringify(a))));
  for (const r of ['Q', 'S', 'F']) s.set(`competitions/demo/results/${r}`, JSON.parse(JSON.stringify(nw.results[r])));
  const png = 'data:image/svg+xml;utf8,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="120" height="40"><rect width="120" height="40" fill="#C0392B"/><text x="60" y="26" font-size="16" fill="#fff" text-anchor="middle">SPONSOR</text></svg>');
  const today = new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10);
  s.set('sponsors/_settings', { startDate: '2020-01-01', endDate: '2099-12-31' });
  ['贊助一', '贊助二', '贊助三'].forEach((n, i) => s.set('sponsors/s' + i, { name: n, logo: png, sortOrder: i }));
  const app = express(); app.use(cors()); app.use(express.json());
  app.use('/comp', require('../src/routes/compAdmin')); app.use('/comp-judge', require('../src/routes/compJudge')); app.use('/comp-public', require('../src/routes/compPublic'));
  app.post('/dev/clear-cache', (q, r) => { require('../src/services/comp/compPublicService').clearCache(); r.json({ ok: true }); });
  app.get('/staff', (q, r) => r.json({ staffList: [{ id: 'dev', name: '開發管理員' }, { id: 's9', name: '王小明' }, { id: 's10', name: '李小華' }] }));
  const port = Number(process.argv[2] || 3011); app.listen(port, () => console.log(`compDevServer http://localhost:${port}  賽事 id: demo`));
})();
