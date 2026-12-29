// 全系統時間一律台灣時間（Railway 預設 UTC）：影響 dayjs()/new Date() 本地方法/setHours/startOf 等。
// 須在任何 Date/dayjs 使用前設定。明確 +8 補償(Date.now()+8h→toISOString、'T..+08:00')屬 epoch/ISO，與此無關、不會雙重位移。
process.env.TZ = process.env.TZ || 'Asia/Taipei';

require('dotenv').config();
const { taiwanToday } = require('./utils/taiwanDate');
const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const morgan = require('morgan');
const { initFirebase } = require('./config/firebase');

// ── 初始化 Firebase ───────────────────────────────────────────────
initFirebase();

// ── 一次性讀取次數診斷（2026-09-26，見 utils/queryDiag.js 檔頭說明；60 分鐘自動失效）──
const queryDiag = require('./utils/queryDiag');
queryDiag.install();

const app = express();

// ── Middleware ────────────────────────────────────────────────────
app.use(helmet());
app.use(cors({
  origin: [
    'http://localhost:3000', 'http://localhost:5173', 'http://localhost:5174',
    'https://app.redrocktaiwan.com', 'https://staff.redrocktaiwan.com',
    'https://redrock-member.web.app', 'https://redrock-staff.web.app',
    'https://redrock-dev-a35c1.web.app', 'https://redrock-dev-a35c1.firebaseapp.com',
    // 計分系統（redrock-comp，獨立 Firebase 專案）：2026-08-15 起呼叫 /comp-auth 身分驗證橋接
    'https://comp.redrocktaiwan.com', 'https://redrock-comp.web.app', 'https://redrock-comp-viewer.web.app',
    // 測試環境（staging）等額外網域：環境變數 CORS_EXTRA_ORIGINS（逗號分隔）；正式環境不設＝不影響
    ...String(process.env.CORS_EXTRA_ORIGINS || '').split(',').map(x => x.trim()).filter(Boolean),
  ],
  credentials: true,
  exposedHeaders: ['X-Refreshed-Token'],   // 會員登入滑動續期：前端要讀得到新 token
}));
app.use(express.json({ limit: '10mb' })); // 需要較大限制以支援 base64 簽名圖
app.use(express.urlencoded({ extended: true }));
app.use(morgan(process.env.NODE_ENV === 'production' ? 'combined' : 'dev'));

// API 一律不快取：保證瀏覽器/任何中介層絕不快取回應內容（資料改由前端主動重抓解決，見 useRefetchOnFocus）
app.use((req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });

// 讀取次數診斷用的 request context（須放最外層，涵蓋後面所有 middleware/route 內的 Firestore 呼叫）
app.use(queryDiag.requestContextMiddleware);

// Railway 在反向代理後方：信任第一層 proxy 以取得真實 client IP（供限流正確計數）
app.set('trust proxy', 1);

// ── 邊緣防護：只認 Cloudflare 流量（DDoS 防備第二步；預設「關閉」，對現有營運零影響）──
// 啟用條件：環境變數 EDGE_ENFORCE='true' 且設定 EDGE_SECRET。
//   啟用後，未帶正確 X-Edge-Auth header（由 Cloudflare Transform Rule 注入）的請求一律 403，
//   堵住「繞過 Cloudflare、直打 Railway 原始網址」的漏洞。EDGE_ENFORCE 未設＝中介層 no-op。
// ⚠ 上線流程：先把 API 放到 Cloudflare 後面 + 設好 Transform Rule 注入 header → 實測 header 有到 →
//   才在 Railway 設 EDGE_ENFORCE='true'。順序顛倒會擋掉所有正常流量（櫃檯全斷）。
// /health 永遠放行（UptimeRobot 直打健檢、切換期驗證用）。
if (process.env.EDGE_ENFORCE === 'true' && process.env.EDGE_SECRET) {
  const EDGE_SECRET = process.env.EDGE_SECRET;
  const EDGE_HEADER = (process.env.EDGE_HEADER || 'x-edge-auth').toLowerCase();
  app.use((req, res, next) => {
    if (req.path === '/health') return next();               // 健檢直打放行
    if (req.headers[EDGE_HEADER] === EDGE_SECRET) return next();
    return res.status(403).json({ error: 'DIRECT_ACCESS_FORBIDDEN', message: '請透過正式網域存取' });
  });
  console.log('🛡  邊緣防護已啟用（只認 Cloudflare 流量）');
}

// ── 限流（僅認證敏感端點，避免影響同一 IP 多員工的正常操作）──────────
const rateLimit = require('express-rate-limit');
const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, max: 30, // 每 IP 每 15 分鐘 30 次登入嘗試（足夠正常櫃檯、擋暴力破解）
  standardHeaders: true, legacyHeaders: false,
  message: { error: 'TOO_MANY_REQUESTS', message: '嘗試次數過多，請稍後再試' },
  handler: require('./services/securityAlertService').limiterHandler('登入'),   // 被限流時通知超級管理員（每 IP 每小時一次）
});
const forgotLimiter = rateLimit({
  windowMs: 60 * 60 * 1000, max: 5, // 每 IP 每小時 5 次（防 Email 枚舉/濫發）
  standardHeaders: true, legacyHeaders: false,
  message: { error: 'TOO_MANY_REQUESTS', message: '請求過於頻繁，請稍後再試' },
  handler: require('./services/securityAlertService').limiterHandler('忘記密碼'),
});
// 全域限流（防單一來源濫打/灌 Firestore 讀取費；分散式 DDoS 靠邊緣層另擋）。
// ⚠ 額度要寬：館內 WiFi 全部會員手機＋站台共用同一對外 IP，會員 QR 頁每 3 秒輪詢一次
//   （50 人同時產 QR ≈ 1000 req/min）→ 設 1200/min，正常尖峰不會踩到、單機 flood 仍被擋。
const globalLimiter = rateLimit({
  windowMs: 60 * 1000, max: 1200,
  // 計分系統觀眾與裁判在場館共用同一個對外 IP（場館 WiFi），觀眾每次更新都會重新讀資料；
  // 這兩組路由改由各自的限流器管理（見 routes/compPublic.js、compJudge.js），不計入全域 1200 次/分（2026-12-20 端到端測試 50 位觀眾時實測會連裁判一起被擋）
  skip: (req) => /^\/(comp-public|comp-judge)(\/|$)/.test(req.path),
  standardHeaders: true, legacyHeaders: false,
  message: { error: 'TOO_MANY_REQUESTS', message: '請求過於頻繁，請稍後再試' },
});
// 會寄信/建資料的公開端點另收緊（同館 WiFi 幫多組家庭現場註冊仍夠用）
const registerLimiter = rateLimit({
  windowMs: 60 * 60 * 1000, max: 30, // 每 IP 每小時 30 次自助註冊
  standardHeaders: true, legacyHeaders: false,
  message: { error: 'TOO_MANY_REQUESTS', message: '註冊過於頻繁，請稍後再試' },
});
const publicBookLimiter = rateLimit({
  windowMs: 60 * 60 * 1000, max: 20, // 每 IP 每小時 20 次公開體驗預約（免登入，防濫填/機器人）
  standardHeaders: true, legacyHeaders: false,
  message: { error: 'TOO_MANY_REQUESTS', message: '預約次數過多，請稍後再試' },
});
const resendLimiter = rateLimit({
  windowMs: 60 * 60 * 1000, max: 20, // 每 IP 每小時 20 次重寄驗證信（防濫發 Email）
  standardHeaders: true, legacyHeaders: false,
  message: { error: 'TOO_MANY_REQUESTS', message: '請求過於頻繁，請稍後再試' },
});
// 前端 crash 回報（見 ErrorBoundary.jsx；免登入才能在任何崩潰狀態下都送得出去，故要另外限流防濫用）
const clientErrorLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, max: 60, // 每 IP 每15分鐘 60 次（真的在崩潰重試也綽綽有餘，擋濫發）
  standardHeaders: true, legacyHeaders: false,
  message: { error: 'TOO_MANY_REQUESTS' },
});
app.use(globalLimiter);
app.use('/members/self-register', registerLimiter);
app.use('/auth/member/resend-verification', resendLimiter);
app.use('/experience-bookings/participants-parse', rateLimit({ windowMs: 60*60*1000, max: 60, standardHeaders: true, legacyHeaders: false, message: { error: 'TOO_MANY_REQUESTS', message: '上傳次數過多，請稍後再試' } })); // 免登入 Excel 解析（防濫用）
app.use('/experience-bookings/public', publicBookLimiter); // 含訪客單次體驗預約與訪客試上預約（trialSessionId 分支）
app.use('/courses/public/:courseId/enroll-all', publicBookLimiter); // 訪客週課整期公開報名
app.use('/courses/public/sessions/:sessionId/enroll', publicBookLimiter); // 訪客單堂工作坊公開報名
app.use('/competitions/public/:id/register', publicBookLimiter); // 訪客比賽公開報名
app.use('/auth/staff/login', authLimiter);
app.use('/auth/member/login', authLimiter);
app.use('/auth/device/verify-otp', authLimiter);
app.use('/stations/login', authLimiter);
app.use('/stations/shift/clockin', authLimiter);
app.use('/auth/member/forgot-password', forgotLimiter);
app.use('/comp-auth/login', authLimiter); // 計分系統密碼驗證，防暴力破解
app.use('/client-errors', clientErrorLimiter);

// ── 會員端／員工端流量拆分統計（2026-08-20）──────────────────────────
// GCP 帳單本身只到 SKU/服務層級，看不出「這筆流量是哪邊 App 打的」。前端 client.js／
// memberClient.js 各自送 X-Client-App: staff／member 標頭，這裡統計請求數與回應位元組數。
// ⚠ 不對每個請求各寫一次 Firestore（會自己變成新的寫入費用來源）——先累積在記憶體，
// 每分鐘 flush 一次（FieldValue.increment 累加，不覆蓋），單日最多 ~1440 次寫入、遠低於免費額度。
// Railway 重啟會遺失當下未 flush 的緩衝（至多 1 分鐘資料），可接受。
const usageBuffer = { member: { count: 0, bytes: 0 }, staff: { count: 0, bytes: 0 }, unknown: { count: 0, bytes: 0 } };
app.use((req, res, next) => {
  const hdr = String(req.headers['x-client-app'] || '').toLowerCase();
  const bucket = (hdr === 'member' || hdr === 'staff') ? hdr : 'unknown';
  res.on('finish', () => {
    const bytes = Number(res.getHeader('content-length')) || 0;
    usageBuffer[bucket].count += 1;
    usageBuffer[bucket].bytes += bytes;
  });
  next();
});
setInterval(async () => {
  const snapshot = { member: { ...usageBuffer.member }, staff: { ...usageBuffer.staff }, unknown: { ...usageBuffer.unknown } };
  if (!snapshot.member.count && !snapshot.staff.count && !snapshot.unknown.count) return;
  usageBuffer.member = { count: 0, bytes: 0 };
  usageBuffer.staff = { count: 0, bytes: 0 };
  usageBuffer.unknown = { count: 0, bytes: 0 };
  try {
    const admin = require('firebase-admin');
    const { getDb } = require('./config/firebase');
    const db = getDb();
    // ⚠ 用巢狀物件（非 'member.count' 這種點號字串 key）——點號字串 key 只有 .update() 才會
    //   解析成欄位路徑，.set(...,{merge:true}) 會把它當成字面上帶點的欄位名稱直接存成扁平
    //   key（曾實測踩雷：Firestore 真的存出 "member.count" 這個奇怪的欄位名，巢狀物件才會被
    //   正確合併進 member:{count,bytes}）。
    const update = {};
    Object.entries(snapshot).forEach(([bucket, v]) => {
      if (v.count > 0) {
        update[bucket] = {
          count: admin.firestore.FieldValue.increment(v.count),
          bytes: admin.firestore.FieldValue.increment(v.bytes),
        };
      }
    });
    await db.collection('apiUsageStats').doc(taiwanToday()).set(update, { merge: true });
  } catch (e) { console.error('[usage-stats flush]', e.message); }
}, 60 * 1000);

// ── Routes ────────────────────────────────────────────────────────
app.use('/auth',         require('./routes/auth'));
app.use('/members',      require('./routes/members'));
app.use('/checkin',      require('./routes/checkin'));
app.use('/passes',       require('./routes/passes'));
app.use('/installments', require('./routes/installments'));
app.use('/schedule',     require('./routes/schedule'));
app.use('/competitions', require('./routes/competitions'));
app.use('/staff',        require('./routes/staff'));
app.use('/pass-adjustments', require('./routes/passAdjustments'));
app.use('/paper-tickets', require('./routes/paperTickets'));
app.use('/payment-corrections', require('./routes/paymentCorrections'));
app.use('/uniforms', require('./routes/uniforms'));
app.use('/course-adjustments', require('./routes/courseAdjustments'));
app.use('/team', require('./routes/teamMembers'));
app.use('/rentals', require('./routes/rentals'));
app.use('/pending-tasks', require('./routes/pendingTasks'));
app.use('/member-inquiries', require('./routes/memberInquiries'));
app.use('/comp-auth', require('./routes/compAuth'));
// 計分系統併入（2026-12）：COMP_DB_MODE 未設定＝legacy，下列三個路由一律回 503，不影響舊流程；設成 merged 才啟用
app.use('/comp', require('./routes/compAdmin'));
app.use('/comp-judge', require('./routes/compJudge'));
app.use('/comp-public', require('./routes/compPublic'));
app.use('/experience-bookings', require('./routes/experienceBookings'));
app.use('/staff-entry', require('./routes/staffEntry'));
app.use('/simulate', require('./routes/simulateRegistration'));
app.use('/cards',        require('./routes/cards'));
app.use('/team-members', require('./routes/teamMembers'));
app.use('/gyms',         require('./routes/gyms'));
app.use('/climbing-routes', require('./routes/climbingRoutes'));
app.use('/courses',      require('./routes/courses'));
app.use('/course-contract-sign', require('./routes/courseContractSign'));
app.use('/vip',          require('./routes/vip'));
app.use('/course-categories', require('./routes/courseCategories'));
app.use('/climb-levels', require('./routes/climbLevels'));
app.use('/stamp-card', require('./routes/stampCard'));
app.use('/products',      require('./routes/products'));
app.use('/settings',       require('./routes/settings'));
app.use('/stations',       require('./routes/stations'));
app.use('/transfers',      require('./routes/transfers'));
app.use('/notifications', require('./routes/notifications'));
app.use('/payments',      require('./routes/payments'));
app.use('/invoices',      require('./routes/invoices'));
app.use('/payouts',       require('./routes/payouts'));
app.use('/member-reminders', require('./routes/memberReminders'));
app.use('/thanks-cards', require('./routes/thanksCards')); // 感恩節感謝卡片（2026-11-22～11-29）

// Phase 2 以後的路由（預留）
// app.use('/courses',   require('./routes/courses'));
// app.use('/waivers',   require('./routes/waivers'));
app.use('/revenue',      require('./routes/revenue'));
app.use('/ticket-transfers', require('./routes/ticketTransfers'));
app.use('/daily-settlements', require('./routes/dailySettlements'));
app.use('/fall-tests',   require('./routes/fallTests'));
app.use('/fall-test-bookings', require('./routes/fallTestBookings'));
// app.use('/gyms',      require('./routes/gyms'));
// app.use('/staff',     require('./routes/staff'));
// app.use('/notifications', require('./routes/notifications'));
// app.use('/competitions',  require('./routes/competitions'));
// app.use('/permissions',   require('./routes/permissions'));

// ── Health Check ──────────────────────────────────────────────────
app.get('/health', (req, res) => {
  res.json({
    status: 'ok',
    timestamp: new Date().toISOString(),
    tz: process.env.TZ,
    serverTime: new Date().toString(),   // 應顯示 GMT+0800（台灣）
    env: process.env.NODE_ENV,
    version: '3.640.0-team-apply-year',
    // 邊緣密鑰驗證輔助（供啟用 EDGE_ENFORCE 前確認 Transform Rule 有正確注入 header；不外洩密鑰值）
    edge: {
      header: (process.env.EDGE_HEADER || 'x-edge-auth').toLowerCase(),
      seen: !!req.headers[(process.env.EDGE_HEADER || 'x-edge-auth').toLowerCase()],
      match: process.env.EDGE_SECRET
        ? req.headers[(process.env.EDGE_HEADER || 'x-edge-auth').toLowerCase()] === process.env.EDGE_SECRET
        : null,
      enforce: process.env.EDGE_ENFORCE === 'true',
    },
  });
});

// ── 前端 crash 回報（2026-09-26）───────────────────────────────────
// 回報「顯示QR時內容全黑、像卡在頁面轉場的空白畫面、等待也不會恢復」——查證全站沒有任何
// React Error Boundary，任何未捕捉的 render 例外都會讓 React 把整棵樹卸載、只剩空的 #root，
// 而 html/body/#root 皆無明確背景色、系統深色模式下會落回接近全黑的 CSS 變數，看起來就像
// 「卡死的黑屏」。新增 ErrorBoundary.jsx（前端）+ 這個端點：崩潰當下用 sendBeacon 盡力回報
// 錯誤訊息，純寫 log（不進 Firestore，避免又變成新的讀寫費用來源），供下次真的發生時能看到
// 實際的錯誤內容而非只能用猜的。免登入（崩潰當下不能假設還有有效 session）、限流防濫用、
// 欄位長度上限防灌爆 log。
app.post('/client-errors', (req, res) => {
  try {
    const b = req.body || {};
    const cut = (s, n) => String(s || '').slice(0, n);
    console.error('[client-error]', JSON.stringify({
      message: cut(b.message, 500),
      stack: cut(b.stack, 3000),
      componentStack: cut(b.componentStack, 3000),
      url: cut(b.url, 500),
      userAgent: cut(b.userAgent, 300),
      memberId: cut(b.memberId, 100),
      buildId: cut(b.buildId, 100),
      at: new Date().toISOString(),
    }));
  } catch (e) { /* 回報本身絕不能再拋錯 */ }
  res.status(204).end();
});

// ── 一次性讀取次數診斷端點（2026-09-26，見 utils/queryDiag.js；限 super_admin，60分鐘自動失效）──
app.get('/_diag/query-stats', require('./middleware/auth').authenticate, (req, res) => {
  if (req.staff?.role !== 'super_admin') return res.status(403).json({ error: 'FORBIDDEN' });
  res.json(queryDiag.getStats());
});

// ── 診斷：Railway→Firestore 往返延遲（2026-10-14 起保留；限 super_admin，只讀 staff＋courseSessions 少量文件）──
// 用法：管理員 token GET /_diag/latency；doc_get 約 50ms＝正常、約 500ms＝這個實例落在慢主機（見 CLAUDE.md 2026-10-14 續）
app.get('/_diag/latency', require('./middleware/auth').authenticate, async (req, res) => {
  if (req.staff?.role !== 'super_admin') return res.status(403).json({ error: 'FORBIDDEN' });
  const db = require('./config/firebase').getDb();
  const T = () => Number(process.hrtime.bigint() / 1000000n);
  const out = {};
  const time = async (label, fn) => { const t = T(); await fn(); out[label] = T() - t; };
  const ref = db.collection('staff').doc(req.staff.id);
  await time('doc_get_1st', () => ref.get());
  await time('doc_get_2nd', () => ref.get());
  await time('doc_get_3rd', () => ref.get());
  await time('doc_get_x5_sequential', async () => { for (let i = 0; i < 5; i++) await ref.get(); });
  await time('doc_get_x5_parallel', () => Promise.all([1, 2, 3, 4, 5].map(() => ref.get())));
  await time('query_limit1', () => db.collection('courseSessions').where('gymId', '==', 'gym-hsinchu').limit(1).get());
  await time('query_month_138docs', () => db.collection('courseSessions').where('gymId', '==', 'gym-hsinchu').where('date', '>=', '2026-10-01').where('date', '<=', '2026-10-31').get());
  await time('query_month_again', () => db.collection('courseSessions').where('gymId', '==', 'gym-hsinchu').where('date', '>=', '2026-10-01').where('date', '<=', '2026-10-31').get());
  // 網路分層：DNS / TCP / TLS（到 Firestore API 主機，判斷延遲卡在哪一層）
  try {
    const dns = require('dns'), net = require('net'), tls = require('tls');
    const host = 'firestore.googleapis.com';
    let t = T(); const addrs = await dns.promises.lookup(host, { all: true }); out.dns_ms = T() - t; out.dns_addrs = addrs.map(a => a.address).slice(0, 4);
    for (const n of [1, 2, 3]) {
      t = T();
      await new Promise((resolve, reject) => { const so = net.connect({ host: addrs[0].address, port: 443 }, () => { out['tcp_connect_' + n] = T() - t; so.destroy(); resolve(); }); so.on('error', reject); so.setTimeout(8000, () => { so.destroy(); reject(new Error('tcp timeout')); }); });
    }
    t = T();
    await new Promise((resolve, reject) => { const so = tls.connect({ host, port: 443, servername: host, ALPNProtocols: ['h2'] }, () => { out.tls_handshake_total = T() - t; so.destroy(); resolve(); }); so.on('error', reject); so.setTimeout(8000, () => { so.destroy(); reject(new Error('tls timeout')); }); });
  } catch (e) { out.net_error = e.message; }
  out.monitor = require('./services/latencyMonitor').getState();
  // 換金鑰後確認「這台伺服器實際在用哪一把」：只回前 10 碼金鑰編號（非金鑰本身），僅 super_admin 看得到
  const compKeyId = (() => { try { return JSON.parse(process.env.COMP_FIREBASE_SA || '{}').private_key_id || null; } catch (e) { return 'unparseable'; } })();
  out.keyIds = { firebase: (process.env.FIREBASE_PRIVATE_KEY_ID || '').slice(0, 10) || null, comp: compKeyId ? String(compKeyId).slice(0, 10) : null, resend: (process.env.RESEND_API_KEY || '').slice(0, 7) || null };
  out.env = { node: process.version, region: process.env.RAILWAY_REPLICA_REGION || null, grpcPreferRest: process.env.FIRESTORE_PREFER_REST || null, cpuCount: require('os').cpus().length, loadavg: require('os').loadavg() };
  res.json(out);
});

// ── 404 Handler ───────────────────────────────────────────────────
app.use((req, res) => {
  res.status(404).json({ error: 'NOT_FOUND', path: req.path });
});

// ── Error Handler ─────────────────────────────────────────────────
app.use((err, req, res, next) => {
  console.error('❌ Unhandled error:', err);
  res.status(err.status || 500).json({
    error: err.code || 'SERVER_ERROR',
    message: process.env.NODE_ENV === 'production' ? '伺服器發生錯誤' : err.message,
  });
});

// ── Start Server ──────────────────────────────────────────────────
const PORT = process.env.PORT || 3001;
if (require.main === module) {
  app.listen(PORT, () => {
    console.log(`🏔  RedRock API Server running on port ${PORT}`);
  });

  // 後端讀取延遲自我監測：啟動後 10 秒量一次、之後每 30 分鐘；偏慢時通知超級管理員（見 services/latencyMonitor.js）
  try { require('./services/latencyMonitor').start(); } catch (e) { console.error('[延遲監測] 啟動略過:', e.message); }

  // 啟動後 20 秒預熱公開班別頁快取（背景、依序；失敗只記 log，不影響服務）
  setTimeout(() => { try { require('./routes/courses').warmPublicCategories(); } catch (e) { console.error('[預熱略過]', e.message); } }, 20000);

  // ── 每日排程（台灣 09:00）：分期逾期檢查 + 到期/逾期提醒 ──
  // 無外部 cron：每小時檢查一次，以台灣日期防重複（單一 instance 假設）。TZ=Asia/Taipei 故 getHours()=台灣時。
  let lastInstallmentRunDate = null;
  const runDailyInstallmentJobs = async () => {
    try {
      const installmentService = require('./services/installmentService');
      const ov = await installmentService.runOverdueCheck();
      const rm = await installmentService.sendInstallmentReminders();
      console.log(`[分期排程] 逾期 ${ov.overdueCount} 筆；會員提醒 ${rm.reminderSent || 0}、逾期通知 ${rm.overdueSent || 0}、管理員預警 ${rm.adminNotified || 0}`);
    } catch (e) { console.error('[分期排程] 失敗', e.message); }
    // 過期紅利清除（標記 inactive，保留文件）
    try {
      const { expiredCount } = await require('./services/bonusService').sweepExpiredBonuses();
      if (expiredCount > 0) console.log(`[紅利排程] 過期停用 ${expiredCount} 筆`);
    } catch (e) { console.error('[紅利排程] 過期清除失敗', e.message); }
    // 政策（2026-07-27）：課程轉帳逾期自動取消排程已移除——曾誤傷已上傳證明只是櫃檯忘記確認的
    // 會員（整期報名被自動取消）。改為一律人工：待收款頁由管理員/值班「確認」或「退回」，
    // sweepExpiredCoursePayments 函式與手動觸發端點 POST /courses/sweep-expired-payments 保留但不排程。
    // 政策（2026-09-09）：比賽報名逾期自動取消排程一併移除——陳君秀試上案例發現同一種誤傷風險
    // （會員已在期限內填妥匯款資訊，只是館方沒點確認）在比賽這邊雖有「已填匯款資料不剔除」的
    // 安全閥，使用者仍決定與課程政策看齊、全面改人工，不倚賴任何自動取消。sweepExpiredCompetitionPayments
    // 函式本體保留，只是不再排程呼叫（如需手動清可另補觸發端點，比照課程 sweep-expired-payments）。
    // 墜落測驗到期時自動延長（2026-11-17 規則）：有效期內入場滿 2 次者，到期後補延長 1 年並重算封鎖狀態（每日 09:00 掃描；入場閘門遇過期也會即時處理）
    try {
      const r = await require('./services/checkinService').sweepFallTestExtensions();
      if (r.extendedMembers > 0) console.log(`[墜測延長] 掃描 ${r.scanned}、延長 ${r.extendedMembers} 位：${r.detail.map(d => d.memberId.slice(0, 8) + '→' + d.newExpiresAt).join('、')}`);
    } catch (e) { console.error('[墜測延長] 失敗', e.message); }
    // 線上付款每日彙整：昨天會員線上付款成功的課程費／比賽報名費／體驗預約，彙整成一則通知給館長與超級管理員（無則不發）
    try {
      const r = await require('./services/onlinePaymentDigestService').sendOnlinePaymentDigest();
      if (r.count > 0) console.log(`[線上付款彙整] ${r.date} 共 ${r.count} 筆、NT$${r.total}`);
    } catch (e) { console.error('[線上付款彙整] 失敗', e.message); }
    // 漏結帳提醒：近 7 天內有營業跡象（入場／草稿／營收）卻沒完成結帳的日子，通知超級管理員（每館每天只通知一次）
    try {
      const r = await require('./services/settlementReminderService').remindMissedSettlements();
      if (r.notified > 0) console.log(`[漏結帳提醒] 發現 ${r.missed} 筆、新通知 ${r.notified} 筆`);
    } catch (e) { console.error('[漏結帳提醒] 失敗', e.message); }
    // 結帳暫存檔（draft）清理：只保留今天與最近三天，刪更舊的未結帳暫存（settled 永不刪）
    try {
      await require('./services/settlementService').sweepStaleSettlementDrafts();
    } catch (e) { console.error('[結帳暫存清理] 失敗', e.message); }
    // 幽靈帳號清除：自助註冊滿 15 天仍未完成入場前置（waiver 或 墜測同意書任一未完成）
    // 且名下無任何資料（子女/入場/交易/票券/報名/租借…）→ 刪除空帳號。每日檢查、15 天寬限期。
    try {
      const g = await require('./services/ghostAccountService').sweepGhostAccounts();
      if (g.deleted > 0) console.log(`[幽靈帳號] 刪除 ${g.deleted} 筆（掃描 ${g.scanned}、有資料保留 ${g.skippedWithValue}）`);
    } catch (e) { console.error('[幽靈帳號清除] 失敗', e.message); }
    // 路線攻略：預計下架日期到了 → 自動下架（成績保留，重新上架可恢復）
    try {
      const r = await require('./routes/climbingRoutes').sweepPlannedRouteRemovals();
      if (r.archivedCount > 0) console.log(`[路線攻略] 自動下架 ${r.archivedCount} 條（已達預計下架日期）`);
    } catch (e) { console.error('[路線攻略] 自動下架失敗', e.message); }
    // 計分系統(redrock-comp)每日備份鏡射：該專案未啟用付費方案、無法用 Firestore 原生排定備份
    // （2026-09-19 已查證+使用者拍板不為此開通計費），改由本專案既有跨專案連線把賽事/成績/贊助商
    // 資料鏡射進本專案自己的 Firestore，搭本專案已開啟的每日自動備份順風車。見 compBackupService.js。
    try {
      const b = await require('./services/compBackupService').backupCompFirestore();
      if (!b.skipped) console.log(`[計分系統備份] competitions ${b.competitionsCount}、scores ${b.scoresCount}、sponsors ${b.sponsorsCount}${b.deletedStale ? `、清除已刪除 ${b.deletedStale}` : ''}`);
    } catch (e) { console.error('[計分系統備份] 失敗', e.message); }
  };
  // 卡片移轉逾期回沖：每小時掃描（24h 未接收 → 次數回沖來源）
  const runCardTransferExpiry = async () => {
    try {
      const n = await require('./services/cardTransferService').revertExpired();
      if (n > 0) console.log(`[卡片移轉] 逾期自動回沖 ${n} 筆`);
    } catch (e) { console.error('[卡片移轉] 回沖失敗', e.message); }
  };
  // 值班前 2 天提醒（每日 9 點，冪等：已送過的班略過）
  const runShiftReminderJob = async () => {
    try {
      const r = await require('./services/scheduleService').runShiftReminders();
      console.log(`[值班提醒] 目標日 ${r.targetDate}：發送 ${r.sent}、略過(已送) ${r.skipped}、共 ${r.total} 班`);
    } catch (e) { console.error('[值班提醒] 失敗', e.message); }
  };
  // 賽前 10 分鐘自動開啟計分系統「計分中」（每 5 分鐘檢查；見 competitionSyncService）
  try { require('./services/competitionSyncService').startAutoScoringTimer(); } catch (e) { console.error('[自動開計分] 啟動失敗:', e.message); }
  // 街口付款補查：每 3 分鐘問一次「最近 2 小時內仍待付款」的街口付款單（回呼沒送到時救回；沒有待付款單時只讀極少文件）
  setInterval(() => {
    require('./services/paymentService').sweepPendingJkopayPayments()
      .then(r => { if (r.recovered > 0) console.log(`[街口補查] 救回 ${r.recovered} 筆（檢查 ${r.checked}）`); })
      .catch(e => console.error('[街口補查] 失敗', e.message));
  }, 3 * 60 * 1000);

  setInterval(() => {
    const dateStr = taiwanToday();
    if (new Date().getHours() === 9 && lastInstallmentRunDate !== dateStr) {
      lastInstallmentRunDate = dateStr;
      runDailyInstallmentJobs();
      runShiftReminderJob();
    }
    runCardTransferExpiry(); // 每小時掃一次逾期移轉
    // 暫停餘額收尾：原課程結束的 paused 餘額 → awaiting_resume（待安排下期回課；冪等）
    require('./services/coursePauseService').sweepPauseCredits()
      .then(r => { if (r.closed > 0) console.log(`[暫停餘額] 原課程結束收尾 ${r.closed} 筆`); })
      .catch(e => console.error('[暫停餘額] 收尾失敗', e.message));
    // 政策（2026-09-09）：試上逾期未繳費自動釋放排程已移除——陳君秀案例：她在 48 小時期限內已
    // 提交轉帳資訊（末五碼、金額全額吻合），只是館方沒點確認收款，就被排程自動取消整筆試上。
    // 比照 2026-07-27 課程政策改為一律人工：待收款頁由管理員/值班「確認」或處理，不再自動取消。
    // sweepExpiredTrialPayments 函式本體保留，只是不再排程呼叫。
    // 單次入場券逾時未審核自動取消（每小時；取代已刪除的 Firebase Cloud Function autoExpireSingleEntryTickets）
    require('./routes/passes').sweepExpiredTicketApprovals()
      .then(r => { if (r.cancelled > 0) console.log(`[單次券逾期] 自動取消 ${r.cancelled} 筆未審核票券`); })
      .catch(e => console.error('[單次券逾期] 失敗', e.message));
  }, 60 * 60 * 1000);
}

module.exports = app;
