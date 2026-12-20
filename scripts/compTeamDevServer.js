/**
 * 新版計分系統雙人隊賽制本機開發伺服器：記憶體假資料庫＋12/19 模擬賽初賽去識別化測資（背號、性別、各路線完攀紀錄，19 隊），跑 compAdmin／compJudge／compPublic 路由，
 * 供員工端計分管理頁、裁判頁、觀眾頁本機測試。不連任何真實資料庫，不需金鑰。  node scripts/compDevServer.js [埠，預設 3011]
 * 登入一律視為總管理者（開發用）；代碼登入限流照常。賽事 id 固定為 team。決賽輪已設定（A/B、I/J、H/K），席位 Danny（B、K）／Bill（A、I）／Dean（J、H），臨時代碼寫在啟動訊息。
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
  const fx = JSON.parse(fs.readFileSync(path.join(__dirname, '../../redrock-web/src/comp/__fixtures__/team-prelim-1219.json'), 'utf8'));
  const s = db.store; s.set('members/m1', { name: '測試裁判會員' });
  const nameOf = (bib) => `選手${bib.replace('b', '')}`;
  const rn = (names) => names.map((name) => ({ name }));
  const qNames = Array.from({ length: 15 }, (_, i) => `Q${i + 1}`);
  s.set('competitions/team', {
    meta: { name: '雙人隊示範賽（12/19 模擬賽資料）', date: '2026-12-19' }, status: 'live', scoringOpen: true, listed: true, managers: [],
    teamMode: { enabled: true, femaleBonus: 1.5, qualifiers: 6, top: 25, zone: 10, penalty: 0.1 },
    categories: [{ id: 'c1', name: '不分組', color: '#4e8ef7', rounds: {
      Q: { enabled: true, mode: 'rumble', defaultPoints: 1000, routes: rn(qNames), quota: 0 },
      S: { enabled: false },
      F: { enabled: true, mode: 'teamfinal', quota: 0, routes: rn(['A', 'B', 'I', 'J', 'H', 'K']), finalRounds: [{ id: 'R1', name: '第一回合', routes: [0, 1] }, { id: 'R2', name: '第二回合', routes: [2, 3] }, { id: 'R3', name: '第三回合', routes: [4, 5] }] },
    } }],
    seats: [
      { id: 's1', label: 'Danny', held: true, assignments: [{ categoryId: 'c1', round: 'F', fromRoute: 2, toRoute: 2 }, { categoryId: 'c1', round: 'F', fromRoute: 6, toRoute: 6 }] },
      { id: 's2', label: 'Bill', held: true, assignments: [{ categoryId: 'c1', round: 'F', fromRoute: 1, toRoute: 1 }, { categoryId: 'c1', round: 'F', fromRoute: 3, toRoute: 3 }] },
      { id: 's3', label: 'Dean', held: true, assignments: [{ categoryId: 'c1', round: 'F', fromRoute: 4, toRoute: 4 }, { categoryId: 'c1', round: 'F', fromRoute: 5, toRoute: 5 }] },
      { id: 's4', label: '初賽-A區', held: true, assignments: [{ categoryId: 'c1', round: 'Q', fromRoute: 1, toRoute: 8 }] },
    ],
  });
  const T = require('../src/services/comp/compSeatService');
  const crypto = require('crypto');
  const codes = {};
  ['s1', 's2', 's3', 's4'].forEach((sid, i) => { const code = ['DANNY222', 'BILLL333', 'DEAN4444', 'QAREA555'][i]; codes[sid] = code; s.set(`competitions/team/seatPrivate/${sid}`, { version: 1, holder: { type: 'code' }, codeHash: T.hashCode('team', code) }); });
  const finalBibs = ['b843', 'b844', 'b869', 'b870', 'b863', 'b864', 'b845', 'b846', 'b859', 'b860', 'b853', 'b854'];
  fx.athletes.forEach((a, i) => s.set(`competitions/team/athletes/${a.id}`, { categoryId: 'c1', name: nameOf(a.id), bib: a.id.replace('b', ''), gender: a.gender, participation: { Q: { order: i + 1 }, ...(finalBibs.includes(a.id) ? { F: { order: finalBibs.indexOf(a.id) + 1 } } : {}) } }));
  const routes = {}; fx.routes.forEach((r, i) => { routes[i] = r; });
  s.set('competitions/team/results/Q', { routes });
  fx.teams.forEach((t) => s.set(`competitions/team/teams/${t.id}`, { name: `${nameOf(t.members[0])}＋${nameOf(t.members[1])}`, members: t.members }));
  const app = express(); app.use(cors()); app.use(express.json());
  app.use('/comp', require('../src/routes/compAdmin')); app.use('/comp-judge', require('../src/routes/compJudge')); app.use('/comp-public', require('../src/routes/compPublic'));
  app.post('/dev/clear-cache', (q, r) => { require('../src/services/comp/compPublicService').clearCache(); r.json({ ok: true }); });
  app.get('/staff', (q, r) => r.json({ staffList: [{ id: 'dev', name: '開發管理員' }] }));
  const port = Number(process.argv[2] || 3012); app.listen(port, () => { console.log(`compTeamDevServer http://localhost:${port}  賽事 id: team`); console.log('席位代碼', JSON.stringify({ Danny: codes.s1, Bill: codes.s2, Dean: codes.s3, 初賽A區: codes.s4 })); });
})();
