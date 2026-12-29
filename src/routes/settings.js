/**
 * 系統設定
 * GET  /settings/bank-accounts       取得各館銀行帳號
 * PUT  /settings/bank-accounts/:gymId 更新場館銀行帳號
 */
const express = require('express');
const router = express.Router();
const { authenticate, authenticateAny, checkPermission } = require('../middleware/auth');
const { getDb } = require('../config/firebase');

// GET /settings/bank-accounts
router.get('/bank-accounts', authenticate, async (req, res) => {
  try {
    const db = getDb();
    const snap = await db.collection('systemSettings').doc('bankAccounts').get();
    res.json({ bankAccounts: snap.exists ? snap.data() : {} });
  } catch (err) { res.status(500).json({ error: 'SERVER_ERROR', message: err.message }); }
});

// PUT /settings/bank-accounts/:gymId
router.put('/bank-accounts/:gymId',
  authenticate, checkPermission('settings.manage'),
  async (req, res) => {
    try {
      const db = getDb();
      const { gymId } = req.params;
      const { bankName, accountNumber, accountName, notes } = req.body;
      const ref = db.collection('systemSettings').doc('bankAccounts');
      const snap = await ref.get();
      const current = snap.exists ? snap.data() : {};
      current[gymId] = { bankName, accountNumber, accountName, notes: notes || '', updatedAt: new Date() };
      await ref.set(current);
      res.json({ message: '銀行帳號已更新', data: current[gymId] });
    } catch (err) { res.status(500).json({ error: 'SERVER_ERROR', message: err.message }); }
  }
);

// ── 場館合約基本資料（履約地點/坪數/容納人數/公共意外責任險等，純參考記錄用，
//    比照 bank-accounts 同一套 systemSettings 單一文件、依 gymId 為 key 的存法）─────
const GYM_CONTRACT_FIELDS = [
  'venueName', 'personInCharge', 'contractLocation', 'areaPing', 'maxCapacity',
  'expectedMembers', 'contactPhone', 'contactEmail', 'businessRegistrationNo',
  'liabilityInsurancePeriod', 'perPersonInjuryLiability',
];

// GET /settings/gym-contracts
router.get('/gym-contracts', authenticate, checkPermission('settings.manage'), async (req, res) => {
  try {
    const db = getDb();
    const snap = await db.collection('systemSettings').doc('gymContracts').get();
    res.json({ contracts: snap.exists ? snap.data() : {} });
  } catch (err) { res.status(500).json({ error: 'SERVER_ERROR', message: err.message }); }
});

// PUT /settings/gym-contracts/:gymId
router.put('/gym-contracts/:gymId',
  authenticate, checkPermission('settings.manage'),
  async (req, res) => {
    try {
      const db = getDb();
      const { gymId } = req.params;
      const entry = {};
      GYM_CONTRACT_FIELDS.forEach(k => { entry[k] = req.body[k] || ''; });
      entry.updatedAt = new Date();
      entry.updatedBy = req.staff.id;
      const ref = db.collection('systemSettings').doc('gymContracts');
      const snap = await ref.get();
      const current = snap.exists ? snap.data() : {};
      current[gymId] = entry;
      await ref.set(current);
      res.json({ message: '合約基本資料已更新', data: current[gymId] });
    } catch (err) { res.status(500).json({ error: 'SERVER_ERROR', message: err.message }); }
  }
);

// GET /settings/bank-accounts/member - 會員可以取得（不需要 staff token）
router.get('/bank-accounts/member', async (req, res) => {
  try {
    const db = getDb();
    const snap = await db.collection('systemSettings').doc('bankAccounts').get();
    const data = snap.exists ? snap.data() : {};
    // 只回傳必要欄位
    const safe = {};
    Object.entries(data).forEach(([gymId, info]) => {
      safe[gymId] = {
        bankName: info.bankName,
        accountNumber: info.accountNumber,
        accountName: info.accountName,
        notes: info.notes,
      };
    });
    res.json({ bankAccounts: safe });
  } catch (err) { res.status(500).json({ error: 'SERVER_ERROR', message: err.message }); }
});

// GET /settings/gym-contracts/member - 會員可取得（不需要 staff token），供報名步驟「合約條款」顯示合約
// 基本資料用；只回傳 GYM_CONTRACT_FIELDS 白名單欄位（比照 bank-accounts/member，不外洩 updatedBy 等內部欄位）。
router.get('/gym-contracts/member', async (req, res) => {
  try {
    const db = getDb();
    const snap = await db.collection('systemSettings').doc('gymContracts').get();
    const data = snap.exists ? snap.data() : {};
    const safe = {};
    Object.entries(data).forEach(([gymId, info]) => {
      const entry = {};
      GYM_CONTRACT_FIELDS.forEach(k => { entry[k] = info[k] || ''; });
      safe[gymId] = entry;
    });
    res.json({ contracts: safe });
  } catch (err) { res.status(500).json({ error: 'SERVER_ERROR', message: err.message }); }
});

// ── 合約條款內容（課程/定期票，二館共用，非依 gymId）─────────────────────
// systemSettings/contractTerms = { course: '整段純文字', pass: '整段純文字' }；尚未編輯過時
// 回傳 contractTermsDefaults.js 的預設內容（與現行 courseContractPdf.js/passContractPdf.js 條款
// 文字一致），確保設定頁第一次開啟時看到的就是「目前實際在用」的內容，而非空白。
// 2026-09-07 改版：課程/定期票各自只用「一個大文字框」（純字串），不再是逐條 [{title,body}]
// 管理——員工直接編輯整段條款文字，換行/「・」條列/空白斷段由渲染端（contractPdfShared.js
// termsSections、前端 ContractTermsSections.jsx）依既有排版慣例解析，不需要另外拆欄位維護。
const { DEFAULT_COURSE_TERMS, DEFAULT_PASS_TERMS } = require('../utils/contractTermsDefaults');
const CONTRACT_TERMS_TYPES = ['course', 'pass'];
const CONTRACT_TERMS_MAX_LEN = 20000; // 防呆上限，正常條款文字遠低於此

function validTermsText(v) {
  return typeof v === 'string' && v.length > 0 && v.length <= CONTRACT_TERMS_MAX_LEN;
}

// GET /settings/contract-terms（員工端設定頁用）
router.get('/contract-terms', authenticate, checkPermission('settings.manage'), async (req, res) => {
  try {
    const db = getDb();
    const snap = await db.collection('systemSettings').doc('contractTerms').get();
    const data = snap.exists ? snap.data() : {};
    res.json({
      course: typeof data.course === 'string' && data.course ? data.course : DEFAULT_COURSE_TERMS,
      pass: typeof data.pass === 'string' && data.pass ? data.pass : DEFAULT_PASS_TERMS,
      updatedAt: data.updatedAt || null, updatedBy: data.updatedByName || null,
    });
  } catch (err) { res.status(500).json({ error: 'SERVER_ERROR', message: err.message }); }
});

// PUT /settings/contract-terms（限 super_admin——合約法律文字影響全站，不比照一般 settings.manage 開放場館管理員）
router.put('/contract-terms', authenticate, async (req, res) => {
  try {
    if (req.staff.role !== 'super_admin') return res.status(403).json({ error: 'SUPER_ADMIN_REQUIRED', message: '僅系統管理員可編輯合約條款' });
    const db = getDb();
    const update = { updatedAt: new Date(), updatedBy: req.staff.id, updatedByName: req.staff.name || '' };
    CONTRACT_TERMS_TYPES.forEach(k => {
      if (req.body[k] === undefined) return;
      if (!validTermsText(req.body[k])) throw { code: 'INVALID_TERMS', message: `${k} 條款格式不正確（須為非空字串，長度上限 ${CONTRACT_TERMS_MAX_LEN} 字）` };
      update[k] = String(req.body[k]);
    });
    // 定期票條款英日文閱讀版（選填；空字串＝清除，改回「中文與預設相同才用內建翻譯」的規則）
    ['passEn', 'passJa', 'courseEn', 'courseJa'].forEach(k => {
      if (req.body[k] === undefined) return;
      if (typeof req.body[k] !== 'string' || req.body[k].length > CONTRACT_TERMS_MAX_LEN) throw { code: 'INVALID_TERMS', message: `${k} 格式不正確` };
      update[k] = req.body[k];
    });
    await db.collection('systemSettings').doc('contractTerms').set(update, { merge: true });
    res.json({ message: '合約條款已更新' });
  } catch (err) {
    if (err.code === 'INVALID_TERMS') return res.status(400).json(err);
    res.status(500).json({ error: 'SERVER_ERROR', message: err.message });
  }
});

// GET /settings/contract-terms/member - 會員可取得（不需要 staff token），供報名/購票合約條款檢閱步驟
// 另回 passEn／passJa／courseEn／courseJa（定期票、課程條款英日文閱讀版，簽署與 PDF 仍以中文為準）：文件有存 passEn／passJa 就用；
// 沒有時，只有「中文條款與預設完全相同」才回內建翻譯；中文被改過卻沒有對應翻譯→回空字串（前端退回顯示中文）。
router.get('/contract-terms/member', async (req, res) => {
  try {
    const db = getDb();
    const snap = await db.collection('systemSettings').doc('contractTerms').get();
    const data = snap.exists ? snap.data() : {};
    const pass = typeof data.pass === 'string' && data.pass ? data.pass : DEFAULT_PASS_TERMS;
    const { PASS_TERMS_EN, PASS_TERMS_JA, COURSE_TERMS_EN, COURSE_TERMS_JA } = require('../utils/contractTermsTranslations');
    const course = typeof data.course === 'string' && data.course ? data.course : DEFAULT_COURSE_TERMS;
    const passIsDefault = pass === DEFAULT_PASS_TERMS;
    const courseIsDefault = course === DEFAULT_COURSE_TERMS;
    const pick = (stored, builtin, isDefault) => (typeof stored === 'string' && stored) ? stored : (isDefault ? builtin : '');
    res.json({
      course,
      pass,
      passEn: pick(data.passEn, PASS_TERMS_EN, passIsDefault),
      passJa: pick(data.passJa, PASS_TERMS_JA, passIsDefault),
      courseEn: pick(data.courseEn, COURSE_TERMS_EN, courseIsDefault),
      courseJa: pick(data.courseJa, COURSE_TERMS_JA, courseIsDefault),
    });
  } catch (err) { res.status(500).json({ error: 'SERVER_ERROR', message: err.message }); }
});

// ── GET /settings/entry-types ────────────────────────────────────
router.get('/entry-types', async (req, res) => {
  try {
    const db = getDb();
    const doc = await db.collection('systemSettings').doc('entryTypes').get();
    const types = doc.exists ? (doc.data().types || []) : getDefaultEntryTypes();
    res.json(types);
  } catch (err) { res.status(500).json({ error: 'SERVER_ERROR', message: err.message }); }
});

// ── GET /settings/entry-pricing（公開；會員 App「入場收費資訊」頁用，2026-11-17）──────────
// 把票價相關設定一次整理成會員頁要的格式，價格與收銀台同一份設定（systemSettings/entryTypes、shoeRental、chalkRental、
// partnerVendor、partnerGymMember、passTypes、paymentMethods）。兩館共用、不依登入身分。回應快取 600 秒（改價後最多 10 分鐘才反映）。
// 優惠折扣券購買價讀 systemSettings/discountCardPrice（預設 600）；使用折數（DISCOUNT_CARD_RATE）、隊員折扣率為程式常數，原樣讀取。
let _pricingCache = { at: 0, data: null };
const PRICING_TTL_MS = 600 * 1000;
router.get('/entry-pricing', async (req, res) => {
  try {
    if (_pricingCache.data && Date.now() - _pricingCache.at < PRICING_TTL_MS) {
      res.set('Cache-Control', 'public, max-age=60');
      return res.json(_pricingCache.data);
    }
    const db = getDb();
    const pricing = require('../services/checkin/pricing');
    const { TEAM_DISCOUNT_RATE, TEAM_DISCOUNT_MIN_AMOUNT } = require('../services/teamMemberService');
    const { CARD_CREDITS } = require('../services/discountCardService');
    const sysDoc = async (id) => { const d = await db.collection('systemSettings').doc(id).get(); return d.exists ? d.data() : null; };
    const [entryTypesDoc, shoe, chalk, bonus, payment, vendor, gymMember, passSnap, rentalCfg] = await Promise.all([
      sysDoc('entryTypes'), sysDoc('shoeRental'), sysDoc('chalkRental'), sysDoc('bonus'), sysDoc('paymentMethods'),
      pricing.getPartnerVendorConfig(), pricing.getPartnerGymMemberConfig(),
      db.collection('passTypes').where('isActive', '==', true).get(),
      sysDoc('rentalItems'),
    ]);
    const types = (entryTypesDoc && entryTypesDoc.types) || getDefaultEntryTypes();
    const single = types.filter(t => t.active !== false && t.id !== 'course_access')
      .map(t => ({ id: t.id, name: t.name, price: t.price, memberTypes: t.memberTypes || [] }));
    const passes = passSnap.docs.map(d => d.data())
      .filter(p => p.credits == null && p.showInPricing !== false)   // 回數票不列（目前也已停用）；票種文件 showInPricing:false 者不列於會員收費資訊頁（2026-11-17 起，半年票）
      .map(p => ({
        id: p.id, name: p.name, price: p.price, scope: p.scope === 'single' ? 'single' : 'shared',
        targetGymId: p.targetGymId || null, durationDays: p.durationDays || null, durationMonths: p.durationMonths || null,
        renewalDiscount: p.renewalDiscount && p.renewalDiscount.value > 0 ? { mode: p.renewalDiscount.mode, value: p.renewalDiscount.value } : null,
      }))
      .sort((a, b) => ((a.durationMonths || 0) * 30 + (a.durationDays || 0)) - ((b.durationMonths || 0) * 30 + (b.durationDays || 0)) || a.price - b.price);
    const payEnabled = { transfer: true, cash: true, taiwanpay: true, linepay: true, jkopay: true, ...((payment && payment.enabled) || {}) };
    const data = {
      single,
      discountCard: { price: await pricing.getDiscountCardPrice(), rate: pricing.DISCOUNT_CARD_RATE, credits: CARD_CREDITS },
      teamDiscount: { rate: TEAM_DISCOUNT_RATE, minAmount: TEAM_DISCOUNT_MIN_AMOUNT },
      partnerGymMember: { enabled: gymMember.enabled, rate: gymMember.rate },
      partnerVendor: { enabled: vendor.enabled, discount: vendor.discount },
      rentals: {
        // 外借器材（抱石墊、岩盔、攀岩吊帶；systemSettings/rentalItems，與會員「器材租借」申請同一份設定）
        items: ['crashPad', 'helmet', 'harness'].filter(k => rentalCfg && rentalCfg[k] && rentalCfg[k].active !== false)
          .map(k => ({ key: k, name: rentalCfg[k].name || k, description: rentalCfg[k].description || '', weekendFee: rentalCfg[k].weekendFee ?? null, sevenDayFee: rentalCfg[k].sevenDayFee ?? null, deposit: rentalCfg[k].deposit ?? 0 })),
        shoe: { price: shoe && Number.isFinite(shoe.price) ? shoe.price : 100, active: !shoe || shoe.active !== false },
        chalk: { price: chalk && Number.isFinite(chalk.price) ? chalk.price : 50, active: !chalk || chalk.active !== false },
      },
      passes,
      bonus: { validityMonths: (bonus && bonus.validityMonths) || 6 },
      payments: Object.keys(payEnabled).filter(k => payEnabled[k]),
      cachedAt: new Date().toISOString(),
    };
    _pricingCache = { at: Date.now(), data };
    res.set('Cache-Control', 'public, max-age=60');
    res.json(data);
  } catch (err) { res.status(500).json({ error: 'SERVER_ERROR', message: err.message }); }
});

// ── POST /settings/entry-types ───────────────────────────────────
router.post('/entry-types', authenticate, async (req, res) => {
  if (!['super_admin', 'admin'].includes(req.staff?.role))
    return res.status(403).json({ error: '權限不足' });
  try {
    const db = getDb();
    const { types } = req.body;
    await db.collection('systemSettings').doc('entryTypes').set({ types, updatedAt: new Date() });
    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: 'SERVER_ERROR', message: err.message }); }
});

function getDefaultEntryTypes() {
  return [
    { id: 'single_ticket',  name: '單次入場', price: 200, active: true },
    { id: 'course_access',  name: '課程學員', price: 0,   active: true },
    { id: 'child_free',     name: '兒童入場', price: 100, active: true },
    { id: 'student_free',   name: '學生入場', price: 250, active: true },
  ];
}

// ── GET /settings/waiver ─────────────────────────────────────────
router.get('/waiver', async (req, res) => {
  try {
    const db = getDb();
    const doc = await db.collection('systemSettings').doc('waiver').get();
    res.json(doc.exists ? doc.data() : { zh: '', en: '', ja: '' });
  } catch (err) { res.status(500).json({ error: 'SERVER_ERROR', message: err.message }); }
});

// ── PUT /settings/waiver ─────────────────────────────────────────
router.put('/waiver', authenticate, async (req, res) => {
  if (!['super_admin', 'admin'].includes(req.staff?.role))
    return res.status(403).json({ error: '權限不足' });
  try {
    const db = getDb();
    const { zh, en, ja } = req.body;
    await db.collection('systemSettings').doc('waiver').set({ zh, en, ja: ja || '', updatedAt: new Date() });
    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: 'SERVER_ERROR', message: err.message }); }
});

// ── GET /settings/shoe-rental ────────────────────────────────────
router.get('/shoe-rental', async (req, res) => {
  try {
    const db = getDb();
    const doc = await db.collection('systemSettings').doc('shoeRental').get();
    res.json(doc.exists ? doc.data() : { price: 100, active: true });
  } catch (err) { res.status(500).json({ error: 'SERVER_ERROR', message: err.message }); }
});

// ── PUT /settings/shoe-rental ─────────────────────────────────────
router.put('/shoe-rental', authenticate, async (req, res) => {
  if (!['super_admin', 'admin'].includes(req.staff?.role))
    return res.status(403).json({ error: '權限不足' });
  try {
    const db = getDb();
    const { price, active } = req.body;
    await db.collection('systemSettings').doc('shoeRental').set({ price: Number(price) || 100, active: !!active, updatedAt: new Date() });
    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: 'SERVER_ERROR', message: err.message }); }
});

// ── GET /settings/bonus - 紅利（免費入場）使用期限（月）─────────────
router.get('/bonus', async (req, res) => {
  try {
    const db = getDb();
    const doc = await db.collection('systemSettings').doc('bonus').get();
    res.json(doc.exists ? { validityMonths: doc.data().validityMonths ?? 6 } : { validityMonths: 6 });
  } catch (err) { res.status(500).json({ error: 'SERVER_ERROR', message: err.message }); }
});

// ── PUT /settings/bonus（僅 super_admin）─────────────────────────────
router.put('/bonus', authenticate, async (req, res) => {
  if (!['super_admin', 'admin'].includes(req.staff?.role))
    return res.status(403).json({ error: '權限不足' });
  try {
    const db = getDb();
    const n = Math.round(Number(req.body.validityMonths));
    if (!Number.isFinite(n) || n < 1 || n > 60)
      return res.status(400).json({ error: 'INVALID_MONTHS', message: '紅利使用期限請填 1~60 個月' });
    await db.collection('systemSettings').doc('bonus').set({ validityMonths: n, updatedAt: new Date() }, { merge: true });
    res.json({ success: true, validityMonths: n });
  } catch (err) { res.status(500).json({ error: 'SERVER_ERROR', message: err.message }); }
});

// ── GET /settings/discount-card-validity - 新購優惠折扣卡使用期限（月；null=無限期）──
router.get('/discount-card-validity', async (req, res) => {
  try {
    const db = getDb();
    const doc = await db.collection('systemSettings').doc('discountCard').get();
    const n = doc.exists ? Number(doc.data().validityMonths) : NaN;
    res.json({ validityMonths: Number.isFinite(n) && n >= 1 ? n : null }); // null = 無限期
  } catch (err) { res.status(500).json({ error: 'SERVER_ERROR', message: err.message }); }
});

// ── PUT /settings/discount-card-validity（僅 super_admin）；空/0 = 無限期、1~60 = 月數 ──
// 僅影響設定後「之後售出」的卡，不追溯已售出。
router.put('/discount-card-validity', authenticate, async (req, res) => {
  if (!['super_admin', 'admin'].includes(req.staff?.role))
    return res.status(403).json({ error: '權限不足' });
  try {
    const db = getDb();
    const raw = req.body.validityMonths;
    let validityMonths = null; // 預設無限期
    if (raw !== null && raw !== '' && raw !== undefined) {
      const n = Math.round(Number(raw));
      if (!Number.isFinite(n) || n < 0 || n > 60)
        return res.status(400).json({ error: 'INVALID_MONTHS', message: '請填 0（無限期）或 1~60 個月' });
      validityMonths = n >= 1 ? n : null; // 0 → 無限期
    }
    await db.collection('systemSettings').doc('discountCard').set({ validityMonths, updatedAt: new Date() }, { merge: true });
    res.json({ success: true, validityMonths });
  } catch (err) { res.status(500).json({ error: 'SERVER_ERROR', message: err.message }); }
});

// ── GET /settings/card-transfer-limit - 會員自助卡券移轉單次上限（黑卡/優惠卡點數＋單次入場券批次張數共用）──
router.get('/card-transfer-limit', async (req, res) => {
  try {
    const db = getDb();
    const doc = await db.collection('systemSettings').doc('cardTransferLimit').get();
    const n = doc.exists ? Number(doc.data().maxCredits) : NaN;
    res.json({ maxCredits: Number.isFinite(n) && n >= 1 ? n : 10 }); // 預設 10
  } catch (err) { res.status(500).json({ error: 'SERVER_ERROR', message: err.message }); }
});

// ── PUT /settings/card-transfer-limit（僅 super_admin/admin）；1~100 ──
router.put('/card-transfer-limit', authenticate, async (req, res) => {
  if (!['super_admin', 'admin'].includes(req.staff?.role))
    return res.status(403).json({ error: '權限不足' });
  try {
    const db = getDb();
    const n = Math.round(Number(req.body.maxCredits));
    if (!Number.isFinite(n) || n < 1 || n > 100)
      return res.status(400).json({ error: 'INVALID_LIMIT', message: '請填 1~100 之間的數字' });
    await db.collection('systemSettings').doc('cardTransferLimit').set({ maxCredits: n, updatedAt: new Date() }, { merge: true });
    res.json({ success: true, maxCredits: n });
  } catch (err) { res.status(500).json({ error: 'SERVER_ERROR', message: err.message }); }
});

// ── GET /settings/payment-methods - 付款方式開關（公開；各付款頁讀取）──────
// 現金/轉帳預設開放；LinePay/街口/台灣Pay 待金流 API 對接後由管理員開啟。
const PAYMENT_DEFAULTS = { cash: true, transfer: true, linepay: false, jkopay: false, taiwanpay: false };
// 各流程「是否開放線上支付入口」（見 docs/payment-integration-plan.md §11）；
// 刻意不含 product(POS)——POS 行動支付走實體收款QR+店員目視確認，不經 paymentService/gateway。
// installment 獨立一個開關，不隨其來源（pass/course/rental）——見文件說明。
const ONLINE_FLOW_DEFAULTS = { entry: false, course: false, experience: false, competition: false, rental: false, pass: false, installment: false };
router.get('/payment-methods', async (req, res) => {
  try {
    const db = getDb();
    const doc = await db.collection('systemSettings').doc('paymentMethods').get();
    const data = doc.exists ? doc.data() : {};
    const enabled = { ...PAYMENT_DEFAULTS, ...(data.enabled || {}) };
    const onlineFlows = { ...ONLINE_FLOW_DEFAULTS, ...(data.onlineFlows || {}) };
    // 正式環境實測名單（testMemberIds）：帶會員登入憑證且在名單內者，街口與各線上流程入口對「他自己」顯示開放，其他人看到的不變
    try {
      const ids = Array.isArray(data.testMemberIds) ? data.testMemberIds : [];
      const auth = req.headers.authorization || '';
      if (ids.length && auth.startsWith('Bearer ')) {
        const dec = require('jsonwebtoken').verify(auth.slice(7), process.env.JWT_SECRET);
        if (dec.type === 'member' && ids.includes(dec.memberId)) {
          enabled.jkopay = true;
          for (const k of Object.keys(onlineFlows)) onlineFlows[k] = true;
        }
      }
    } catch (e) { /* 憑證無效就當一般人 */ }
    res.json({ enabled, onlineFlows });
  } catch (err) { res.status(500).json({ error: 'SERVER_ERROR', message: err.message }); }
});

// ── PUT /settings/payment-methods（僅 super_admin）───────────────────────
// 可只送 enabled、只送 onlineFlows、或兩者都送；省略的那個沿用資料庫既有值（向下相容舊呼叫端）。
router.put('/payment-methods', authenticate, async (req, res) => {
  if (!['super_admin', 'admin'].includes(req.staff?.role))
    return res.status(403).json({ error: '權限不足' });
  try {
    const db = getDb();
    const ref = db.collection('systemSettings').doc('paymentMethods');
    const cur = await ref.get();
    const curData = cur.exists ? cur.data() : {};
    const updates = { updatedAt: new Date() };

    if (req.body.enabled !== undefined) {
      const body = req.body.enabled || {};
      const enabled = {};
      for (const k of Object.keys(PAYMENT_DEFAULTS)) enabled[k] = body[k] === true;
      if (!Object.values(enabled).some(Boolean))
        return res.status(400).json({ error: 'NO_METHOD', message: '至少須開放一種付款方式' });
      updates.enabled = enabled;
    }

    if (req.body.onlineFlows !== undefined) {
      const body = req.body.onlineFlows || {};
      const onlineFlows = {};
      for (const k of Object.keys(ONLINE_FLOW_DEFAULTS)) onlineFlows[k] = body[k] === true;
      updates.onlineFlows = onlineFlows;
    }

    if (updates.enabled === undefined && updates.onlineFlows === undefined)
      return res.status(400).json({ error: 'NO_UPDATE', message: '未提供任何更新內容' });

    await ref.set(updates, { merge: true });
    const enabled = { ...PAYMENT_DEFAULTS, ...(updates.enabled || curData.enabled || {}) };
    const onlineFlows = { ...ONLINE_FLOW_DEFAULTS, ...(updates.onlineFlows || curData.onlineFlows || {}) };
    res.json({ success: true, enabled, onlineFlows });
  } catch (err) { res.status(500).json({ error: 'SERVER_ERROR', message: err.message }); }
});

// ── GET /settings/partner-vendor - 特約廠商入場優惠（啟用 + 折扣金額）──────
router.get('/partner-vendor', async (req, res) => {
  try {
    const db = getDb();
    const doc = await db.collection('systemSettings').doc('partnerVendor').get();
    const d = doc.exists ? doc.data() : {};
    res.json({ enabled: d.enabled !== false, discount: Number.isFinite(d.discount) ? d.discount : 20, vendors: Array.isArray(d.vendors) ? d.vendors : [] });
  } catch (err) { res.status(500).json({ error: 'SERVER_ERROR', message: err.message }); }
});

// ── GET /settings/discount-card-price - 優惠折扣券購買價（公開）────────
router.get('/discount-card-price', async (req, res) => {
  try { res.json({ price: await require('../services/checkin/pricing').getDiscountCardPrice() }); }
  catch (err) { res.status(500).json({ error: 'SERVER_ERROR', message: err.message }); }
});

// ── PUT /settings/discount-card-price（僅 super_admin/admin）─────────────
router.put('/discount-card-price', authenticate, async (req, res) => {
  if (!['super_admin', 'admin'].includes(req.staff?.role))
    return res.status(403).json({ error: '權限不足' });
  try {
    const n = Math.round(Number(req.body.price));
    if (!Number.isFinite(n) || n < 1 || n > 100000)
      return res.status(400).json({ error: 'INVALID_PRICE', message: '優惠折扣券價格請填 1~100000 元' });
    await getDb().collection('systemSettings').doc('discountCardPrice').set({ price: n, updatedAt: new Date(), updatedBy: req.staff.id }, { merge: true });
    require('../services/checkin/pricing').clearDiscountCardPriceCache();
    _pricingCache = { at: 0, data: null };   // 會員「入場收費資訊」頁的快取也一併清掉
    res.json({ success: true, price: n });
  } catch (err) { res.status(500).json({ error: 'SERVER_ERROR', message: err.message }); }
});

// ── 友館清單（比賽/講座友館折扣用；管理員可增刪）────────────────────────
// GET 公開（會員報名頁讀清單顯示）；PUT 限管理員。結構 { gyms:[{id,name}] }。
router.get('/partner-gyms', async (req, res) => {
  try {
    const db = getDb();
    const doc = await db.collection('systemSettings').doc('partnerGyms').get();
    const gyms = doc.exists && Array.isArray(doc.data().gyms) ? doc.data().gyms : [];
    res.json({ gyms });
  } catch (err) { res.status(500).json({ error: 'SERVER_ERROR', message: err.message }); }
});
router.put('/partner-gyms', authenticate, async (req, res) => {
  if (!['super_admin', 'admin', 'gym_manager'].includes(req.staff?.role))
    return res.status(403).json({ error: '權限不足' });
  try {
    const db = getDb();
    const { v4: uuidv4 } = require('uuid');
    const raw = Array.isArray(req.body.gyms) ? req.body.gyms : [];
    // 正規化：每筆需 name；補 id；去空白與空名
    const gyms = raw.map(g => ({ id: g.id || uuidv4(), name: String(g.name || '').trim() }))
      .filter(g => g.name);
    await db.collection('systemSettings').doc('partnerGyms').set({ gyms, updatedAt: new Date() }, { merge: true });
    res.json({ success: true, gyms });
  } catch (err) { res.status(500).json({ error: 'SERVER_ERROR', message: err.message }); }
});

// ── PUT /settings/partner-vendor（僅 super_admin/admin）──────────────────
router.put('/partner-vendor', authenticate, async (req, res) => {
  if (!['super_admin', 'admin'].includes(req.staff?.role))
    return res.status(403).json({ error: '權限不足' });
  try {
    const db = getDb();
    const n = Math.round(Number(req.body.discount));
    if (!Number.isFinite(n) || n < 0 || n > 1000)
      return res.status(400).json({ error: 'INVALID_DISCOUNT', message: '特約折扣金額請填 0~1000 元' });
    const enabled = !!req.body.enabled;
    const upd = { enabled, discount: n, updatedAt: new Date() };
    if (req.body.vendors !== undefined) {
      const raw = Array.isArray(req.body.vendors) ? req.body.vendors : [];
      if (raw.length > 50) return res.status(400).json({ error: 'TOO_MANY_VENDORS', message: '特約廠商最多 50 家' });
      upd.vendors = raw.map(v => ({ id: v.id || require('uuid').v4(), name: String(v.name || '').trim().slice(0, 40), description: String(v.description || '').trim().slice(0, 300) })).filter(v => v.name);
    }
    await db.collection('systemSettings').doc('partnerVendor').set(upd, { merge: true });
    res.json({ success: true, enabled, discount: n, vendors: upd.vendors });
  } catch (err) { res.status(500).json({ error: 'SERVER_ERROR', message: err.message }); }
});

// ── 比賽保險名冊「承保範圍」固定文字（可從後台調整，不需改程式碼）────────────
// 結構：ageLabelUnder/ageLabelOver＝年齡分界兩欄標題；rows＝每項保險名稱＋兩欄金額文字。
const DEFAULT_COMP_INSURANCE = {
  ageLabelUnder: '限15足歲以下',
  ageLabelOver: '滿15足歲以上~未滿80歲',
  rows: [
    { label: '特定活動死亡及失能保險', under: '無', over: '100萬' },
    { label: '特定活動醫療保險(實支實付型)', under: '10萬', over: '10萬' },
    { label: '特定活動緊急救援費用保險', under: '50萬', over: '50萬' },
  ],
};
router.get('/competition-insurance', async (req, res) => {
  try {
    const db = getDb();
    const doc = await db.collection('systemSettings').doc('competitionInsurance').get();
    const d = doc.exists ? doc.data() : {};
    res.json({
      ageLabelUnder: d.ageLabelUnder || DEFAULT_COMP_INSURANCE.ageLabelUnder,
      ageLabelOver: d.ageLabelOver || DEFAULT_COMP_INSURANCE.ageLabelOver,
      rows: Array.isArray(d.rows) && d.rows.length ? d.rows : DEFAULT_COMP_INSURANCE.rows,
    });
  } catch (err) { res.status(500).json({ error: 'SERVER_ERROR', message: err.message }); }
});
router.put('/competition-insurance', authenticate, async (req, res) => {
  if (!['super_admin', 'admin'].includes(req.staff?.role))
    return res.status(403).json({ error: '權限不足' });
  try {
    const db = getDb();
    const ageLabelUnder = String(req.body.ageLabelUnder || '').trim() || DEFAULT_COMP_INSURANCE.ageLabelUnder;
    const ageLabelOver = String(req.body.ageLabelOver || '').trim() || DEFAULT_COMP_INSURANCE.ageLabelOver;
    const rows = Array.isArray(req.body.rows)
      ? req.body.rows.map(r => ({ label: String(r.label || '').trim(), under: String(r.under || '').trim(), over: String(r.over || '').trim() })).filter(r => r.label)
      : DEFAULT_COMP_INSURANCE.rows;
    if (!rows.length) return res.status(400).json({ error: 'MISSING_ROWS', message: '請至少填寫一項保險內容' });
    await db.collection('systemSettings').doc('competitionInsurance').set({ ageLabelUnder, ageLabelOver, rows, updatedAt: new Date() }, { merge: true });
    res.json({ success: true, ageLabelUnder, ageLabelOver, rows });
  } catch (err) { res.status(500).json({ error: 'SERVER_ERROR', message: err.message }); }
});

// ── GET /settings/partner-gym-member - 友館隊員入場優惠（啟用 + 折扣率，預設9折）──────
router.get('/partner-gym-member', async (req, res) => {
  try {
    const db = getDb();
    const doc = await db.collection('systemSettings').doc('partnerGymMember').get();
    const d = doc.exists ? doc.data() : {};
    res.json({ enabled: d.enabled !== false, rate: (Number.isFinite(d.rate) && d.rate > 0 && d.rate < 1) ? d.rate : 0.9 });
  } catch (err) { res.status(500).json({ error: 'SERVER_ERROR', message: err.message }); }
});

// ── PUT /settings/partner-gym-member（僅 super_admin/admin）──────────────────
router.put('/partner-gym-member', authenticate, async (req, res) => {
  if (!['super_admin', 'admin'].includes(req.staff?.role))
    return res.status(403).json({ error: '權限不足' });
  try {
    const db = getDb();
    const r = Number(req.body.rate);
    if (!Number.isFinite(r) || r <= 0 || r >= 1)
      return res.status(400).json({ error: 'INVALID_RATE', message: '友館隊員折扣率請填 0~1 之間（如 0.9＝九折）' });
    const enabled = !!req.body.enabled;
    await db.collection('systemSettings').doc('partnerGymMember').set({ enabled, rate: r, updatedAt: new Date() }, { merge: true });
    res.json({ success: true, enabled, rate: r });
  } catch (err) { res.status(500).json({ error: 'SERVER_ERROR', message: err.message }); }
});

// ── GET /settings/chalk-rental ────────────────────────────────────
router.get('/chalk-rental', async (req, res) => {
  try {
    const db = getDb();
    const doc = await db.collection('systemSettings').doc('chalkRental').get();
    res.json(doc.exists ? doc.data() : { price: 50, active: true });
  } catch (err) { res.status(500).json({ error: 'SERVER_ERROR', message: err.message }); }
});

// ── PUT /settings/chalk-rental ─────────────────────────────────────
router.put('/chalk-rental', authenticate, async (req, res) => {
  if (!['super_admin', 'admin'].includes(req.staff?.role))
    return res.status(403).json({ error: '權限不足' });
  try {
    const db = getDb();
    const { price, active } = req.body;
    await db.collection('systemSettings').doc('chalkRental').set({ price: Number(price) || 50, active: !!active, updatedAt: new Date() });
    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: 'SERVER_ERROR', message: err.message }); }
});

// ── 系統轉換期設定（結帳手動輸入並列、入場已付費）──────────────
// GET：任何登入員工/站台可讀（結算頁、入場頁需依此切換）
router.get('/transition', authenticate, async (req, res) => {
  try {
    const db = getDb();
    const doc = await db.collection('systemSettings').doc('transitionSettings').get();
    res.json(doc.exists ? doc.data() : {
      settlementManualInput: false,          // 結帳：收入（六大類）手動輸入與系統值並列
      settlementPaymentManualInput: false,   // 結帳：付款方式（LinePay/街口/台灣Pay/轉帳）手動輸入與系統值並列
      // 2026-08-15 拆分自 settlementManualInput——原本收入/付款方式共用一顆開關，因付款方式相關
      // 的多個既有計算 bug（無來源發票漏記付款方式、體驗改期未同步認列日等）已修復，使用者確認
      // 系統計算的付款方式可信、要求「一切以系統為準」單獨關掉付款方式手動輸入，收入手動輸入維持不動。
      checkinAlreadyPaid: false,        // 入場電話搜尋：『已付費』直接放行選項
      checkinLegacyDiscountCard: false, // 入場電話搜尋：可手動套『舊折扣卡 8 折』（持實體舊卡未轉入者）
    });
  } catch (err) { res.status(500).json({ error: 'SERVER_ERROR', message: err.message }); }
});

// PUT：管理員設定
router.put('/transition', authenticate, async (req, res) => {
  if (!['super_admin', 'admin', 'gym_manager'].includes(req.staff?.role))
    return res.status(403).json({ error: '權限不足' });
  try {
    const db = getDb();
    const { settlementManualInput, settlementPaymentManualInput, checkinAlreadyPaid, checkinLegacyDiscountCard } = req.body;
    await db.collection('systemSettings').doc('transitionSettings').set({
      settlementManualInput: !!settlementManualInput,
      settlementPaymentManualInput: !!settlementPaymentManualInput,
      checkinAlreadyPaid: !!checkinAlreadyPaid,
      checkinLegacyDiscountCard: !!checkinLegacyDiscountCard,
      updatedAt: new Date(),
    });
    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: 'SERVER_ERROR', message: err.message }); }
});

// ── 裝置綁定總開關（systemSettings/security.deviceBindingEnabled）──
// GET：目前狀態（預設啟用；僅明確設 false 才停用）
router.get('/device-binding', authenticate, async (req, res) => {
  try {
    const db = getDb();
    const doc = await db.collection('systemSettings').doc('security').get();
    const enabled = !(doc.exists && doc.data().deviceBindingEnabled === false);
    res.json({ enabled });
  } catch (err) { res.status(500).json({ error: 'SERVER_ERROR', message: err.message }); }
});
// PUT：開啟/關閉（僅 super_admin；控制 staff/station 登入是否強制裝置驗證）
router.put('/device-binding', authenticate, async (req, res) => {
  if (req.staff?.role !== 'super_admin')
    return res.status(403).json({ error: '權限不足', message: '僅系統管理員可調整裝置綁定' });
  try {
    const db = getDb();
    const enabled = !!req.body.enabled;
    await db.collection('systemSettings').doc('security').set({
      deviceBindingEnabled: enabled,
      updatedAt: new Date(),
      updatedBy: req.staff.id,
    }, { merge: true });
    res.json({ success: true, enabled });
  } catch (err) { res.status(500).json({ error: 'SERVER_ERROR', message: err.message }); }
});

// ── Email 認證總開關（systemSettings/security.emailVerificationEnabled）──
// GET：目前狀態（預設啟用；僅明確設 false 才停用）
router.get('/email-verification', authenticate, async (req, res) => {
  try {
    const db = getDb();
    const doc = await db.collection('systemSettings').doc('security').get();
    const enabled = !(doc.exists && doc.data().emailVerificationEnabled === false);
    res.json({ enabled });
  } catch (err) { res.status(500).json({ error: 'SERVER_ERROR', message: err.message }); }
});
// PUT：開啟/關閉（僅 super_admin；控制自助註冊會員是否須驗證 Email 才能登入）
router.put('/email-verification', authenticate, async (req, res) => {
  if (req.staff?.role !== 'super_admin')
    return res.status(403).json({ error: '權限不足', message: '僅系統管理員可調整 Email 認證' });
  try {
    const db = getDb();
    const enabled = !!req.body.enabled;
    await db.collection('systemSettings').doc('security').set({
      emailVerificationEnabled: enabled,
      updatedAt: new Date(),
      updatedBy: req.staff.id,
    }, { merge: true });
    res.json({ success: true, enabled });
  } catch (err) { res.status(500).json({ error: 'SERVER_ERROR', message: err.message }); }
});

// ── GET /settings/team-fees ─────────────────────────────────────────
router.get('/team-fees', authenticateAny, async (req, res) => {
  try {
    const db = getDb();
    const doc = await db.collection('systemSettings').doc('teamFees').get();
    res.json(doc.exists ? doc.data() : {
      fullYearFee: 3000,      // 年費（3/15前加入）
      midYearFee: 2000,       // 3/15後加入
      lateYearFee: 1000,      // 9/15後加入
      midYearCutoff: '03-15', // MM-DD
      lateYearCutoff: '09-15',
      jerseyDiscount: 300,    // 舊隊員不拿隊服減免
    });
  } catch (err) { res.status(500).json({ error: 'SERVER_ERROR', message: err.message }); }
});

// ── PUT /settings/team-fees ─────────────────────────────────────────
router.put('/team-fees', authenticate, async (req, res) => {
  if (!['super_admin', 'admin', 'gym_manager'].includes(req.staff?.role))
    return res.status(403).json({ error: '權限不足' });
  try {
    const db = getDb();
    const { fullYearFee, midYearFee, lateYearFee, midYearCutoff, lateYearCutoff, jerseyDiscount, applyYear } = req.body;
    const ay = parseInt(applyYear);
    const prev = (await db.collection('systemSettings').doc('teamFees').get()).data() || {};
    await db.collection('systemSettings').doc('teamFees').set({
      fullYearFee: Number(fullYearFee) || 3000,
      midYearFee: Number(midYearFee) || 2000,
      lateYearFee: Number(lateYearFee) || 1000,
      midYearCutoff: midYearCutoff || '03-15',
      lateYearCutoff: lateYearCutoff || '09-15',
      jerseyDiscount: Number(jerseyDiscount) || 300,
      // 開放申請年度：有帶就用（2000～2100），沒帶沿用原值（避免儲存費率時把它洗掉）；空字串＝清除（回今年）
      ...(applyYear === '' || applyYear === null ? {} : (ay >= 2000 && ay <= 2100 ? { applyYear: ay } : (prev.applyYear ? { applyYear: prev.applyYear } : {}))),
      updatedAt: new Date(),
    });
    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: 'SERVER_ERROR', message: err.message }); }
});

// ── GET /settings/usage-stats?days=N - 會員端／員工端流量拆分統計（super_admin，技術診斷用）──
// 讀 index.js 全域中介層每分鐘 flush 的 apiUsageStats/{date} 逐日彙總；用來回答
// 「流量/傳輸費用大概是會員端還是員工端在用」，不用每次都手動查腳本。
router.get('/usage-stats', authenticate, async (req, res) => {
  if (req.staff?.role !== 'super_admin') return res.status(403).json({ error: 'FORBIDDEN', message: '僅系統管理員可查看' });
  try {
    const db = getDb();
    const dayjs = require('dayjs');
    const days = Math.min(Math.max(parseInt(req.query.days) || 7, 1), 60);
    const dates = Array.from({ length: days }, (_, i) => dayjs().subtract(days - 1 - i, 'day').format('YYYY-MM-DD'));
    const docs = await db.getAll(...dates.map(d => db.collection('apiUsageStats').doc(d)));
    const daily = docs.map((doc, i) => {
      const d = doc.exists ? doc.data() : {};
      return {
        date: dates[i],
        member: { count: d.member?.count || 0, bytes: d.member?.bytes || 0 },
        staff: { count: d.staff?.count || 0, bytes: d.staff?.bytes || 0 },
        unknown: { count: d.unknown?.count || 0, bytes: d.unknown?.bytes || 0 },
      };
    });
    const total = daily.reduce((acc, d) => {
      ['member', 'staff', 'unknown'].forEach(k => { acc[k].count += d[k].count; acc[k].bytes += d[k].bytes; });
      return acc;
    }, { member: { count: 0, bytes: 0 }, staff: { count: 0, bytes: 0 }, unknown: { count: 0, bytes: 0 } });
    const totalBytes = total.member.bytes + total.staff.bytes + total.unknown.bytes;
    const pct = (b) => totalBytes > 0 ? Math.round(b / totalBytes * 1000) / 10 : 0;
    res.json({
      daily,
      total,
      summary: {
        memberBytesPct: pct(total.member.bytes),
        staffBytesPct: pct(total.staff.bytes),
        unknownBytesPct: pct(total.unknown.bytes),
        note: 'unknown＝尚未帶 X-Client-App 標頭的呼叫（多為部署前的舊前端快取），會隨時間降到接近0。此為回應給前端的位元組數，非 Firestore 本身讀取的位元組數（兩者高度相關但非完全相同）。',
      },
    });
  } catch (err) { res.status(500).json({ error: 'SERVER_ERROR', message: err.message }); }
});

module.exports = router;
