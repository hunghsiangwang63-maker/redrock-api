/**
 * 入場登記路由 v2
 */
const { taiwanToday } = require('../utils/taiwanDate');
const express = require('express');
const router = express.Router();
const { body, validationResult } = require('express-validator');
const { authenticate, authenticateAny, authenticateMember, checkPermission, requireManagerOrStation, requireManager } = require('../middleware/auth');
const checkinService = require('../services/checkinService');
const memberService = require('../services/memberService');
const { checkMemberOwnership } = require('../utils/memberOwnership');
const { getDb, COLLECTIONS } = require('../config/firebase');
const dayjs = require('dayjs');
const { isManagerRole } = require('../utils/roles');

const { validate } = require('../middleware/validate');

// ── POST /checkin/verify ─────────────────────────────────────────
// 會員端或工作人員端皆可呼叫
router.post('/verify',
  authenticateAny,
  [
    body('identifier').notEmpty().withMessage('請輸入 QR Code ID 或手機號碼'),
    body('gymId').notEmpty().withMessage('請指定場館'),
  ],
  validate,
  async (req, res) => {
    try {
      const { identifier, gymId, targetMemberId } = req.body;
      const effectiveGymId = req.staff?.role === 'super_admin' ? gymId : (req.staff?.gymId || gymId);

      // 會員自助驗票一律以登入身分(token)為準，不用電話反查，
      // 避免家長與子會員共用同一支電話時被誤判為對方（電話非唯一，反查不可靠）
      // 親子帳號：家長可帶 targetMemberId 為「自己的子會員」驗票
      let member;
      if (req.member) {
        let targetId = req.member.id;
        if (targetMemberId && targetMemberId !== req.member.id) {
          const deny = await checkMemberOwnership(req.member, targetMemberId, { onMissing: 403, message: '只能查詢自己或自己子會員的入場資格' });
          if (deny) return res.status(deny.status).json(deny.body);
          targetId = targetMemberId;
        }
        member = await memberService.getMember(targetId);
      } else if (identifier.startsWith('RR-')) {
        member = await memberService.getMemberByQRCode(identifier);
      } else {
        member = await memberService.getMemberByPhone(identifier);
      }

      const result = await checkinService.verifyEntry(member.id, effectiveGymId);
      res.json(result);
    } catch (err) {
      if (err.code === 'MEMBER_NOT_FOUND') return res.status(404).json(err);
      res.status(500).json({ error: 'SERVER_ERROR', message: err.message });
    }
  }
);

// ── POST /checkin/qr/create ──────────────────────────────────────
// 會員端或工作人員端皆可呼叫
router.post('/qr/create',
  authenticateAny,
  [
    body('memberId').notEmpty(),
    body('gymId').notEmpty(),
    body('entryType').notEmpty(),
  ],
  validate,
  async (req, res) => {
    try {
      const {
        memberId, gymId, entryType, baseEntryType,
        passId, discountCardId, blackCardId, singleEntryTicketId, bonusId, buyPassTypeId,
        paymentMethod, amount, originalAmount, isTeamDiscount, legacyDiscountCard, partnerVendor, partnerVendorId, partnerGymMember, partnerGymId, paymentPlan,
        rentShoes, shoesPrice, rentChalk, chalkPrice,
        renewPassId, renewPaymentPlan,
        passContractPortraitSignature, passContractGuardianSignature,
      } = req.body;

      // 親子帳號：家長可為「自己的子會員」產生入場 QR（需驗證擁有權）
      let effectiveMemberId;
      if (req.member) {
        effectiveMemberId = req.member.id;
        if (memberId && memberId !== req.member.id) {
          const deny = await checkMemberOwnership(req.member, memberId, { onMissing: 403, message: '只能為自己或自己子會員產生入場 QR' });
          if (deny) return res.status(deny.status).json(deny.body);
          effectiveMemberId = memberId;
        }
      } else {
        effectiveMemberId = memberId;
      }
      const effectiveGymId = req.staff?.role === 'super_admin' ? gymId : (req.staff?.gymId || gymId);

      const result = await checkinService.createPendingCheckIn({
        memberId: effectiveMemberId,
        gymId: effectiveGymId,
        entryType, baseEntryType, passId, discountCardId, blackCardId, singleEntryTicketId, bonusId, buyPassTypeId,
        paymentMethod, amount, originalAmount, isTeamDiscount, legacyDiscountCard, partnerVendor, partnerVendorId, partnerGymMember, partnerGymId, paymentPlan,
        rentShoes, shoesPrice, rentChalk, chalkPrice,
        renewPassId, renewPaymentPlan,
        passContractPortraitSignature, passContractGuardianSignature,
      });

      res.status(201).json(result);
    } catch (err) {
      if (err.code) return res.status(400).json(err);
      res.status(500).json({ error: 'SERVER_ERROR', message: err.message });
    }
  }
);

// ── POST /checkin/qr/scan ────────────────────────────────────────
router.post('/qr/scan',
  authenticate,
  requireManagerOrStation,   // 入場動作限值班(operator)/管理員（比照發券；個人 full/part 未值班不可）
  [body('qrToken').notEmpty()],
  validate,
  async (req, res) => {
    try {
      const result = await checkinService.scanQrCode(
        req.body.qrToken, req.staff?.gymId || null, req.staff?.role === 'super_admin');
      res.json(result);
    } catch (err) {
      if (err.code) return res.status(400).json(err);
      res.status(500).json({ error: 'SERVER_ERROR', message: err.message });
    }
  }
);

// ── POST /checkin/qr/confirm ─────────────────────────────────────
router.post('/qr/confirm',
  authenticate,
  requireManagerOrStation,   // 入場動作限值班(operator)/管理員
  [body('qrToken').notEmpty()],
  validate,
  async (req, res) => {
    try {
      const result = await checkinService.confirmCheckIn(
        req.body.qrToken, req.staff.id, req.staff.name,
        req.staff?.gymId || null, req.staff?.role === 'super_admin');
      res.status(201).json({ ...result, message: '入場登記成功' });
    } catch (err) {
      if (err.code) return res.status(400).json(err);
      res.status(500).json({ error: 'SERVER_ERROR', message: err.message });
    }
  }
);

// ── GET /checkin/qr/status/:qrToken - 會員輪詢自己 QR 的入場狀態 ──
// 會員產 QR 後輪詢：pending→confirmed（店員已確認）/cancelled/expired。驗擁有權（本人或子女）。
router.get('/qr/status/:qrToken', authenticateAny, async (req, res) => {
  try {
    const db = getDb();
    const doc = await db.collection(COLLECTIONS.PENDING_CHECK_INS).doc(req.params.qrToken).get();
    if (!doc.exists) return res.json({ status: 'expired' }); // QR 逾時後 pending 可能已清；視為過期
    const p = doc.data();
    // 擁有權：會員只能查自己或子女的 QR（員工 token 放行）
    if (req.member) {
      const deny = await checkMemberOwnership(req.member, p.memberId, { onMissing: 'allow' });
      if (deny) return res.status(deny.status).json(deny.body);
    }
    let status = p.status;
    // 仍 pending 但已過 expiresAt（30 分）→ 視為過期，讓前端停止輪詢
    if (status === 'pending' && p.expiresAt) {
      const exp = p.expiresAt.toDate ? p.expiresAt.toDate() : new Date(p.expiresAt);
      if (dayjs().isAfter(dayjs(exp))) status = 'expired';
    }
    res.json({ status, gymId: p.gymId || null, checkInId: p.checkInId || null });
  } catch (err) { res.status(500).json({ error: 'SERVER_ERROR', message: err.message }); }
});

// ── GET /checkin/my-today - 會員首頁橫幅：今日是否已入場（台灣日、未取消）──
router.get('/my-today', authenticateMember, async (req, res) => {
  try {
    const db = getDb();
    const todayStart = new Date(taiwanToday() + 'T00:00:00+08:00');
    // 單欄位等值查（memberId），記憶體過濾今日/未取消（避免 memberId+checkedInAt 複合索引）
    const snap = await db.collection(COLLECTIONS.CHECK_INS).where('memberId', '==', req.member.id).get();
    const rows = snap.docs.map(d => ({ id: d.id, ...d.data() }))
      .filter(c => c.isCancelled !== true && c.checkedInAt && (c.checkedInAt.toDate ? c.checkedInAt.toDate() : new Date(c.checkedInAt)) >= todayStart)
      .sort((a, b) => (b.checkedInAt?.toMillis?.() || 0) - (a.checkedInAt?.toMillis?.() || 0));
    if (rows.length === 0) return res.json({ checkedIn: false });
    const latest = rows[0];
    res.json({
      checkedIn: true, gymId: latest.gymId || null, checkedInAt: latest.checkedInAt, checkInId: latest.id,
      rentShoes: !!latest.rentShoes, rentChalk: !!latest.rentChalk, // 供會員端「補租器材」判斷已租過哪些
    });
  } catch (err) { res.status(500).json({ error: 'SERVER_ERROR', message: err.message }); }
});

// ── GET /checkin/:checkInId/online-payment ───────────────────────
// 取消入場前查：這筆入場是不是用「線上付款開出的入場券」入場（是 → 取消時可選擇同時退款）。
router.get('/:checkInId/online-payment', authenticate, checkPermission('checkin.create'), async (req, res) => {
  try {
    const db = getDb();
    const ci = await db.collection(COLLECTIONS.CHECK_INS).doc(req.params.checkInId).get();
    if (!ci.exists) return res.status(404).json({ error: 'NOT_FOUND', message: '入場紀錄不存在' });
    const c = ci.data();
    const items = [];
    if (c.entryType === 'single_entry_ticket' && c.singleEntryTicketId) {
      const tk = await db.collection(COLLECTIONS.SINGLE_ENTRY_TICKETS).doc(c.singleEntryTicketId).get();
      if (tk.exists && tk.data().paymentId && tk.data().source === 'online-entry') {
        const p = await db.collection('payments').doc(tk.data().paymentId).get();
        if (p.exists && p.data().status === 'paid') items.push({ kind: 'ticket', provider: p.data().provider, amount: p.data().amount, paymentId: p.id });
      }
    }
    // 線上付款的補租（會一併處理，見 cancelCheckIn）
    const rp = await db.collection('payments').where('relatedId', '==', req.params.checkInId).get();
    rp.docs.filter(d => d.data().orderType === 'rental_addon' && d.data().status === 'paid')
      .forEach(d => items.push({ kind: 'rental', provider: d.data().provider, amount: d.data().amount, paymentId: d.id }));
    if (!items.length) return res.json({ online: false });
    res.json({ online: true, provider: items[0].provider, amount: items.reduce((s, x) => s + Number(x.amount || 0), 0), items });
  } catch (err) { res.status(500).json({ error: 'SERVER_ERROR', message: err.message }); }
});

// ── POST /checkin/cancel ─────────────────────────────────────────
router.post('/cancel',
  authenticate,
  checkPermission('checkin.create'),
  [body('checkInId').notEmpty()],
  validate,
  async (req, res) => {
    try {
      const force = req.body.force === true && req.staff.role === 'super_admin';
      const refundMode = ['auto', 'manual'].includes(req.body.refundMode) ? req.body.refundMode : null;
      const result = await checkinService.cancelCheckIn(req.body.checkInId, req.staff.id, force, req.staff.name, { refundMode });
      res.json(result);
    } catch (err) {
      if (err.code) return res.status(400).json(err);
      res.status(500).json({ error: 'SERVER_ERROR', message: err.message });
    }
  }
);

// ── 會員自助「補租器材」QR 流程（已入場後在 App 選補租項目+付款方式 → 產生 QR → 店員掃碼確認才真正扣費）──
// 比照入場 QR 同一套模式；親子帳號家長可代子會員的入場紀錄操作（checkMemberOwnership）。

// POST /checkin/:checkInId/add-rental/request（會員端，authenticateAny）
router.post('/:checkInId/add-rental/request', authenticateAny, async (req, res) => {
  try {
    const db = getDb();
    const ciDoc = await db.collection(COLLECTIONS.CHECK_INS).doc(req.params.checkInId).get();
    if (!ciDoc.exists) return res.status(404).json({ error: 'NOT_FOUND', message: '找不到此入場紀錄' });
    const ci = ciDoc.data();
    if (req.member) {
      const deny = await checkMemberOwnership(req.member, ci.memberId, { onMissing: 403, message: '只能為自己或自己子會員的入場紀錄補租器材' });
      if (deny) return res.status(deny.status).json(deny.body);
    }
    const result = await checkinService.requestRentalAddon(req.params.checkInId, ci.memberId, {
      addShoes: !!req.body.addShoes, addChalk: !!req.body.addChalk, paymentMethod: req.body.paymentMethod,
    });
    res.status(201).json(result);
  } catch (err) {
    if (err.code) return res.status(400).json(err);
    res.status(500).json({ error: 'SERVER_ERROR', message: err.message });
  }
});

// GET /checkin/add-rental/status/:token（會員輪詢；token 可能帶 rentaladd: 前綴）
router.get('/add-rental/status/:token', authenticateAny, async (req, res) => {
  try {
    const p = await checkinService.getRentalAddonDoc(req.params.token.replace(/^rentaladd:/, ''));
    if (!p) return res.json({ status: 'expired' });
    if (req.member) {
      const deny = await checkMemberOwnership(req.member, p.memberId, { onMissing: 'allow' });
      if (deny) return res.status(deny.status).json(deny.body);
    }
    let status = p.status;
    if (status === 'pending' && p.expiresAt) {
      const exp = p.expiresAt.toDate ? p.expiresAt.toDate() : new Date(p.expiresAt);
      if (dayjs().isAfter(dayjs(exp))) status = 'expired';
    }
    res.json({ status });
  } catch (err) { res.status(500).json({ error: 'SERVER_ERROR', message: err.message }); }
});

// POST /checkin/add-rental/scan（店員掃碼預覽；token 帶 rentaladd: 前綴）
router.post('/add-rental/scan', authenticate, requireManagerOrStation, async (req, res) => {
  try {
    const token = String(req.body.token || '').replace(/^rentaladd:/, '');
    const result = await checkinService.scanRentalAddon(token, req.staff?.gymId || null, req.staff?.role === 'super_admin');
    res.json(result);
  } catch (err) {
    if (err.code) return res.status(400).json(err);
    res.status(500).json({ error: 'SERVER_ERROR', message: err.message });
  }
});

// POST /checkin/add-rental/confirm（店員確認，真正扣費；token 帶 rentaladd: 前綴）
router.post('/add-rental/confirm', authenticate, requireManagerOrStation, async (req, res) => {
  try {
    const token = String(req.body.token || '').replace(/^rentaladd:/, '');
    const result = await checkinService.confirmRentalAddon(token, req.staff.id, req.staff.name, req.staff?.gymId || null, req.staff?.role === 'super_admin');
    res.json({ success: true, ...result });
  } catch (err) {
    if (err.code) return res.status(400).json(err);
    res.status(500).json({ error: 'SERVER_ERROR', message: err.message });
  }
});

// ── 入場開立發票（預先建立，待日後發票機串接；手動記帳版，比照課程/比賽同一套）──
// 底層共用 invoiceService（sourceType:'checkin'，refId=checkInId）。
router.get('/:checkInId/invoices', authenticate, requireManagerOrStation, async (req, res) => {
  try {
    const db = getDb();
    const snap = await db.collection('invoiceRecords')
      .where('sourceType', '==', 'checkin').where('refId', '==', req.params.checkInId).get();
    const invoices = snap.docs.map(d => ({ id: d.id, ...d.data() }))
      .sort((a, b) => (b.issuedAt?._seconds || 0) - (a.issuedAt?._seconds || 0));
    res.json({ invoices });
  } catch (err) { res.status(500).json({ error: 'SERVER_ERROR', message: err.message }); }
});

router.post('/:checkInId/invoices', authenticate, requireManagerOrStation, async (req, res) => {
  try {
    const db = getDb();
    const checkInDoc = await db.collection(COLLECTIONS.CHECK_INS).doc(req.params.checkInId).get();
    if (!checkInDoc.exists) return res.status(404).json({ error: 'NOT_FOUND', message: '找不到入場紀錄' });
    const ci = checkInDoc.data();
    const { itemName, amount, taxId, note, issuedAt, track, number } = req.body;
    const invoiceService = require('../services/invoiceService');
    const record = await invoiceService.createInvoice(db, {
      sourceType: 'checkin', refId: req.params.checkInId,
      memberId: ci.memberId, memberName: ci.memberName || '',
      itemName: itemName || '入場費', amount, taxId, note, gymId: ci.gymId, issuedAt, track, number,
      staffId: req.staff.id, staffName: req.staff.name || '',
      meta: { checkInId: req.params.checkInId, entryType: ci.entryType || '' },
      paymentMethod: ci.paymentMethod,
    });
    res.json({ success: true, invoice: record });
  } catch (err) {
    const map = { INVALID_AMOUNT: 400, MISSING_FIELDS: 400, ALREADY_INVOICED: 400, INVALID_TRACK: 400, INVALID_NUMBER: 400, INVALID_TAX_ID: 400 };
    if (err.code && map[err.code]) return res.status(map[err.code]).json({ error: err.code, message: err.message });
    res.status(500).json({ error: 'SERVER_ERROR', message: err.message });
  }
});

// ── 現場續約開立發票（2026-10-04）：到館現場在產生入場 QR 時勾選續約（checkIns.renewalAmount>0），
// 續約款不併入入場費（入場實收 amountPaid 常為 0，見 confirmCheckIn 續約處理），原本入場發票按鈕
// 因「實收 0」而隱藏，導致這筆續約款沒有任何開發票入口（黃永豪案例）。sourceType:'checkin_renewal'、
// refId=checkInId（同一次入場最多一張續約發票）；續約款已在確認當下記為 type:'pass' 交易，故與
// rental_addon/pass_renewal 同屬「不另記現金加減項」（invoiceService DOUBLE_COUNTED_SOURCE_TYPES）。
router.get('/:checkInId/renewal-invoices', authenticate, requireManagerOrStation, async (req, res) => {
  try {
    const db = getDb();
    const snap = await db.collection('invoiceRecords')
      .where('sourceType', '==', 'checkin_renewal').where('refId', '==', req.params.checkInId).get();
    const invoices = snap.docs.map(d => ({ id: d.id, ...d.data() }))
      .sort((a, b) => (b.issuedAt?._seconds || 0) - (a.issuedAt?._seconds || 0));
    res.json({ invoices });
  } catch (err) { res.status(500).json({ error: 'SERVER_ERROR', message: err.message }); }
});

router.post('/:checkInId/renewal-invoices', authenticate, requireManagerOrStation, async (req, res) => {
  try {
    const db = getDb();
    const checkInDoc = await db.collection(COLLECTIONS.CHECK_INS).doc(req.params.checkInId).get();
    if (!checkInDoc.exists) return res.status(404).json({ error: 'NOT_FOUND', message: '找不到入場紀錄' });
    const ci = checkInDoc.data();
    if (ci.isCancelled) return res.status(400).json({ error: 'CHECKIN_CANCELLED', message: '此入場已取消，續約款已沖銷，無法開立發票' });
    if (!(Number(ci.renewalAmount) > 0)) return res.status(400).json({ error: 'NO_RENEWAL', message: '此入場沒有續約款' });
    const { itemName, amount, taxId, note, issuedAt, track, number } = req.body;
    const invoiceService = require('../services/invoiceService');
    const record = await invoiceService.createInvoice(db, {
      sourceType: 'checkin_renewal', refId: req.params.checkInId,
      memberId: ci.memberId, memberName: ci.memberName || '',
      itemName: itemName || '定期票續約', amount, taxId, note, gymId: ci.gymId, issuedAt, track, number,
      staffId: req.staff.id, staffName: req.staff.name || '',
      meta: { checkInId: req.params.checkInId, passId: ci.renewPassId || null },
      paymentMethod: ci.paymentMethod,
    });
    res.json({ success: true, invoice: record });
  } catch (err) {
    const map = { INVALID_AMOUNT: 400, MISSING_FIELDS: 400, ALREADY_INVOICED: 400, INVALID_TRACK: 400, INVALID_NUMBER: 400, INVALID_TAX_ID: 400 };
    if (err.code && map[err.code]) return res.status(map[err.code]).json({ error: err.code, message: err.message });
    res.status(500).json({ error: 'SERVER_ERROR', message: err.message });
  }
});

// ── 更正入場付款方式（2026-09-04）：已確認入場後才發現付款方式選錯，一次同步 checkIn／對應
// 交易記錄／已開立發票（若有），並在「今天」的正式結帳快照仍為 settled 時精確回補現金/電子支付
// 分類（見 checkin/flow.js correctPaymentMethod 完整說明）。僅限管理員（現金結帳敏感動作，
// 比照轉帳確認付款方式更正 3.398.1 同一收斂範圍）。
router.put('/:checkInId/payment-method', authenticate, requireManager,
  [body('paymentMethod').isIn(checkinService.CHECKIN_PAYMENT_METHODS).withMessage('付款方式不正確')],
  validate,
  async (req, res) => {
    try {
      const result = await checkinService.correctPaymentMethod(req.params.checkInId, req.body.paymentMethod, {
        staffId: req.staff.id, staffName: req.staff.name, reason: req.body.reason,
      });
      res.json({ success: true, ...result });
    } catch (err) {
      const map = { NOT_FOUND: 404, ALREADY_CANCELLED: 400, NOTHING_TO_CORRECT: 400, INVALID_PAYMENT_METHOD: 400 };
      if (err.code && map[err.code]) return res.status(map[err.code]).json({ error: err.code, message: err.message });
      res.status(500).json({ error: 'SERVER_ERROR', message: err.message });
    }
  }
);

// ── 補租器材開立發票（手動記帳版，比照上面入場開立發票同一套；作廢共用下方 /invoices/:id/void，
//    該端點不分 sourceType，不用另外寫）。底層共用 invoiceService（sourceType:'rental_addon'，
//    refId=補租請求自己的 id，非原入場的 checkInId——同一入場可能已經開過另一張入場費發票，見
//    checkin/flow.js confirmRentalAddon 的說明；此處與 P2/P3 真列印那邊（invoices.js/routes 的
//    'rental_addon' sourceType）用同一套命名，只是 §9 手動記帳版走 invoiceRecords 集合、
//    P2/P3 真列印版走 invoices 集合，兩邊各自獨立、互不影響（見 invoiceService.js 檔頭說明）。
router.get('/add-rental/:addonId/invoices', authenticate, requireManagerOrStation, async (req, res) => {
  try {
    const db = getDb();
    const snap = await db.collection('invoiceRecords')
      .where('sourceType', '==', 'rental_addon').where('refId', '==', req.params.addonId).get();
    const invoices = snap.docs.map(d => ({ id: d.id, ...d.data() }))
      .sort((a, b) => (b.issuedAt?._seconds || 0) - (a.issuedAt?._seconds || 0));
    res.json({ invoices });
  } catch (err) { res.status(500).json({ error: 'SERVER_ERROR', message: err.message }); }
});

router.post('/add-rental/:addonId/invoices', authenticate, requireManagerOrStation, async (req, res) => {
  try {
    const db = getDb();
    const addonDoc = await db.collection('pendingRentalAddons').doc(req.params.addonId).get();
    if (!addonDoc.exists) return res.status(404).json({ error: 'NOT_FOUND', message: '找不到補租紀錄' });
    const a = addonDoc.data();
    const { itemName, amount, taxId, note, issuedAt, track, number } = req.body;
    const invoiceService = require('../services/invoiceService');
    const record = await invoiceService.createInvoice(db, {
      sourceType: 'rental_addon', refId: req.params.addonId,
      memberId: a.memberId, memberName: a.memberName || '',
      itemName: itemName || '補租器材', amount, taxId, note, gymId: a.gymId, issuedAt, track, number,
      staffId: req.staff.id, staffName: req.staff.name || '',
      meta: { checkInId: a.checkInId || '', addShoes: !!a.addShoes, addChalk: !!a.addChalk },
      // 補租金額本就存在對應 checkIns 文件的 amountPaid/paymentMethod，結帳頁 GET /today 直接重新
      // 掃描 checkIns 算出來、不看這裡有沒有開發票——再讓 addCashAdjustment 多記一筆會重複計算。
      skipCashAdjustment: true,
    });
    res.json({ success: true, invoice: record });
  } catch (err) {
    const map = { INVALID_AMOUNT: 400, MISSING_FIELDS: 400, ALREADY_INVOICED: 400, INVALID_TRACK: 400, INVALID_NUMBER: 400, INVALID_TAX_ID: 400 };
    if (err.code && map[err.code]) return res.status(map[err.code]).json({ error: err.code, message: err.message });
    res.status(500).json({ error: 'SERVER_ERROR', message: err.message });
  }
});

router.post('/invoices/:id/void', authenticate, requireManagerOrStation, async (req, res) => {
  try {
    const db = getDb();
    const invoiceService = require('../services/invoiceService');
    await invoiceService.voidInvoice(db, req.params.id, req.staff.id, req.staff.name, req.body.voidReason);
    res.json({ success: true });
  } catch (err) {
    const map = { NOT_FOUND: 404, ALREADY_VOIDED: 400 };
    if (err.code && map[err.code]) return res.status(map[err.code]).json({ error: err.code, message: err.message });
    res.status(500).json({ error: 'SERVER_ERROR', message: err.message });
  }
});

// ── GET /checkin/eligibility/:memberId - 查詢會員入場類型資格（手機入場篩選用）──
router.get('/eligibility/:memberId', authenticate, requireManagerOrStation, async (req, res) => {
  try {
    const db = getDb();
    const memberDoc = await db.collection('members').doc(req.params.memberId).get();
    if (!memberDoc.exists) return res.status(404).json({ message: '會員不存在' });
    const member = memberDoc.data();
    const hasCourseAccess = (await checkinService.getCourseAccess(req.params.memberId)).length > 0;
    // Waiver 狀態（與 verifyEntry 同源 checkWaiver，不另外自寫）
    const waiverSigned = (await checkinService.checkWaiver(req.params.memberId)).complete === true;

    // 查詢 VIP 狀態（先查 vipMembers collection，再查 memberType 欄位）
    const { checkVip } = require('../services/checkinService');
    const vipFromCollection = await checkVip(req.params.memberId);
    const vipFromMemberType = member.memberType === 'vip';
    const isVip = !!(vipFromCollection || vipFromMemberType);
    const vip = vipFromCollection || (vipFromMemberType ? { note: member.vipNote || '' } : null);

    // 查詢有效定期票——與會員自助 verifyEntry 同源 getValidPasses（場館限制 shared/targetGymId
    // + 臨時休館補償後到期日 + credits），避免與權威版欄位不一致（原用 scope==='all'/gymId 為 bug：
    // 'all' 永不成立→雙館票被誤判無效；gymId 是售出館≠限制館 targetGymId）
    const today = taiwanToday();
    const hasValidPass = (await checkinService.getValidPasses(req.params.memberId, req.query.gymId || '')).length > 0;

    // 墜落測驗狀態（櫃檯入場閘門用，與會員自助 verifyEntry 一致）
    const fallTest = await checkinService.checkFallTest(req.params.memberId);
    // 小蜘蛛人正式學員：未過墜測仍可入場的醒目提醒（供櫃檯確認前預覽，與 verifyEntry/runEntryGates 同一套判斷）
    let fallTestWarning = null;
    if (!fallTest.passed && req.query.gymId) {
      const isSpiderStudent = await checkinService.hasSpiderCourseAccess(req.params.memberId, req.query.gymId);
      if (isSpiderStudent) fallTestWarning = { reason: 'fall_test_incomplete', message: '尚未完成墜落測驗同意書或測驗' };
    }

    // 可用票券（櫃檯兩段流程：選身分後可選用優惠券/黑卡/紅利/單次券）
    const discountCards = await require('../services/discountCardService').getValidDiscountCards(req.params.memberId);
    const blackCards = await require('../services/legacyCardService').getMemberBlackCards(req.params.memberId);
    const bonuses = await require('../services/bonusService').getMemberBonuses(req.params.memberId);
    // 與入場 confirmCheckIn 權威一致：體驗券限當日 validDate、一般單次券不受限
    // （改用 getValidSingleEntryTickets，避免電話搜尋列出不可用的票券／漏列當日體驗券）
    const validTickets = await checkinService.getValidSingleEntryTickets(req.params.memberId);
    // 兒童以出生日期 age<13 判定（非 raw memberType）——與 verifyEntry 的 getMemberType 一致，
    // 否則子帳號 memberType=undefined→'general'，兒童入場(memberTypes:['child']) 被前端過濾掉不顯示
    const { getMemberType } = require('../services/checkin/pricing');
    const memberType = getMemberType(member);
    // 電話入場「友館隊員／特約廠商」勾選用：是否有效隊員（隊員已有 9 折，不再適用）＋兩項優惠的啟用狀態與折扣（與 verifyEntry 同一份設定）
    const _pricing = require('../services/checkin/pricing');
    const [_pv, _pgm] = await Promise.all([_pricing.getPartnerVendorConfig(), _pricing.getPartnerGymMemberConfig()]);
    const _isTeam = require('../services/teamMemberService').isActiveTeamMember(member);

    res.json({
      memberType,
      isTeam: _isTeam,
      partnerVendor: { enabled: _pv.enabled && _pv.discount > 0, discount: _pv.discount },
      partnerGymMember: { enabled: _pgm.enabled && _pgm.rate > 0 && _pgm.rate < 1, rate: _pgm.rate, gyms: (_pgm.gyms || []).map(g => ({ id: g.id, name: g.name })) },
      hasCourseAccess,
      waiverSigned,
      hasValidPass,
      isVip,
      vipNote: vip?.note || null,
      fallTestPassed: fallTest.passed,
      fallTestReason: fallTest.passed ? null : fallTest.reason, // 'never_tested' | 'expired'
      fallTestWarning, // 小蜘蛛人正式學員未過墜測仍可入場時的醒目提醒（見上）
      // 票券（兒童不適用折扣券）
      instruments: {
        discountCard: {
          available: memberType !== 'child' && discountCards.length > 0,
          // 有效隊員：優惠券 8 折再疊加隊員 9 折＝0.72（前端以 basePrice×rate 顯示，與後端實收一致）
          rate: require('../services/teamMemberService').isActiveTeamMember(member) ? 0.72 : 0.8,
          teamStacked: require('../services/teamMemberService').isActiveTeamMember(member),
          cards: discountCards.map(c => ({ id: c.id, remainingCredits: c.remainingCredits })),
        },
        blackCard: { available: blackCards.length > 0, cards: blackCards.map(c => ({ id: c.id, remainingCredits: c.remainingCredits })) },
        bonus: { available: bonuses.length > 0, bonuses: bonuses.map(b => ({ id: b.id, expiresAt: b.expiresAtFormatted })) },
        singleEntryTicket: { available: validTickets.length > 0, tickets: validTickets.map(t => ({ id: t.id, ticketType: t.ticketType || null, validDate: t.validDate || null, source: t.source || null, amount: t.amount ?? null, paymentMethod: t.paymentMethod || null, expiresAt: t.expiresAt || null })) },
      },
    });
  } catch (err) {
    res.status(500).json({ error: 'SERVER_ERROR', message: err.message });
  }
});

// ── POST /checkin/direct - 員工端直接入場（兩段流程：身分＋票券）──────
// 重用 createPendingCheckIn + confirmCheckIn 的結算邏輯（金額後端權威、票券扣除、營收、墜測遞延）
router.post('/direct', authenticate, requireManagerOrStation, async (req, res) => {
  try {
    const {
      memberId, gymId, entryType, baseEntryType,
      discountCardId, blackCardId, singleEntryTicketId, bonusId, buyPassTypeId,
      paymentMethod, rentShoes, rentChalk, legacyDiscountCard, paymentPlan,
    } = req.body;
    if (!memberId || !entryType) return res.status(400).json({ message: '缺少會員或入場類型' });
    const effGym = req.staff?.role === 'super_admin' ? gymId : (req.staff?.gymId || gymId);

    // 同日重複、Waiver、墜測、分期逾期關卡由 createPendingCheckIn 的 runEntryGates 統一處理（避免多份實作漂移）
    const { qrToken } = await checkinService.createPendingCheckIn({
      memberId, gymId: effGym, entryType, baseEntryType,
      discountCardId, blackCardId, singleEntryTicketId, bonusId, buyPassTypeId,
      paymentMethod: paymentMethod || 'cash', rentShoes, rentChalk, legacyDiscountCard, paymentPlan,
    });
    const result = await checkinService.confirmCheckIn(
      qrToken, req.staff.id, req.staff.name,
      req.staff?.gymId || null, req.staff?.role === 'super_admin');
    res.status(201).json(result);
  } catch (err) {
    if (err.code) return res.status(400).json(err);
    res.status(500).json({ error: 'SERVER_ERROR', message: err.message });
  }
});

// ── 共用：今日「課程最後一堂」開發票資料（today-course-students 與 /today 今日入場清單皆用）──
// 回傳 { sessions, courseEndDateMap, byCourseAndMember, byMember }：
//   byCourseAndMember：`${courseId}_${memberId}` -> 發票欄位（today-course-students 逐堂比對用）
//   byMember：memberId -> 發票欄位（今日入場清單只有 memberId、無 courseId 可比對，取第一筆命中）
// 與 invoices.js checkInvoiceIssuanceTiming 課程發票「須等 course.endDate」用同一份欄位、同一套定義。
async function getLastSessionCourseInvoiceData(db, gymId, today) {
  const empty = { sessions: [], courseEndDateMap: {}, byCourseAndMember: new Map(), byMember: new Map() };
  const sessionsSnap = await db.collection('courseSessions')
    .where('gymId', '==', gymId)
    .where('date', '==', today)
    .where('status', '==', 'scheduled')
    .get();
  let sessions = sessionsSnap.docs.map(d => ({ id: d.id, ...d.data() }));
  if (sessions.length === 0) return empty;

  const courseIds = [...new Set(sessions.map(s => s.courseId).filter(Boolean))];
  const courseEndDateMap = {};
  if (courseIds.length) {
    const courseDocs = await db.getAll(...courseIds.map(id => db.collection('courses').doc(id)));
    const workshopIds = new Set(courseDocs.filter(d => d.exists && d.data().type === 'workshop').map(d => d.id));
    courseDocs.forEach(d => { if (d.exists) courseEndDateMap[d.id] = d.data().endDate || null; });
    if (workshopIds.size) sessions = sessions.filter(s => !workshopIds.has(s.courseId));
    if (sessions.length === 0) return empty;
  }

  const sessionIds = sessions.map(s => s.id);
  const chunks = [];
  for (let i = 0; i < sessionIds.length; i += 30) chunks.push(sessionIds.slice(i, i + 30));
  const courseIdChunks = [];
  for (let i = 0; i < courseIds.length; i += 30) courseIdChunks.push(courseIds.slice(i, i + 30));

  // ⚠️ .select() 排除內嵌簽名圖等大欄位——今日結帳/入場儀表板熱路徑，見 courseService.getCourses 同型註解
  const [enrollSnaps, regSnaps] = await Promise.all([
    Promise.all(chunks.map(chunk => db.collection('courseEnrollments')
      .where('sessionId', 'in', chunk).where('status', '==', 'confirmed')
      .select('sessionId', 'memberId', 'isMakeup', 'isTrial', 'courseName').get())),
    courseIdChunks.length
      ? Promise.all(courseIdChunks.map(chunk => db.collection('courseRegistrations')
          .where('courseId', 'in', chunk).where('status', '==', 'confirmed')
          // header 也內嵌兩張簽名圖（createRegistrationHeader），只取發票資料需要的欄位（2026-08-27 補投影）
          .select('courseId', 'memberId', 'payEnrollmentId', 'fee', 'paymentMethod', 'memberPaidAmount', 'receivedAmountOverride')
          .get()))
      : Promise.resolve([]),
  ]);
  const enrollments = [];
  enrollSnaps.forEach(snap => snap.docs.forEach(d => enrollments.push({ id: d.id, ...d.data() })));

  // 課程報名 header（enrollmentId＝發票 refId、費用/付款方式的權威來源，見 members.js
  // buildCourseMemberList 同一套邏輯——場次副本欄位可能不同步，不可信）
  const regMap = {}; // `${courseId}_${memberId}` -> header 資料
  regSnaps.forEach(snap => snap.docs.forEach(d => {
    const h = d.data();
    regMap[`${h.courseId}_${h.memberId}`] = {
      enrollmentId: h.payEnrollmentId || null,
      fee: h.fee ?? 0,
      paymentMethod: h.paymentMethod || '',
      memberPaidAmount: h.memberPaidAmount ?? null,
      receivedAmountOverride: h.receivedAmountOverride ?? null,
    };
  }));
  // 店員核對金額（transferRecords 最新一筆 confirmed），與 members.js/courses.js 課程學員實收金額
  // 共用同一份權威來源（2026-09-12 收斂）。
  const { getTransferConfirmationData, resolveReceivedAmount } = require('../services/courseRegistrationService');
  const { confirmedMap } = await getTransferConfirmationData(db, Object.values(regMap).map(r => r.enrollmentId));

  const sessionMap = {};
  sessions.forEach(s => { sessionMap[s.id] = s; });

  const byCourseAndMember = new Map();
  const byMember = new Map();
  enrollments.forEach(e => {
    const s = sessionMap[e.sessionId];
    if (!s) return;
    const isRegular = e.isMakeup !== true && e.isTrial !== true; // 補課/試上非整期報名，不適用課程發票
    if (!isRegular || courseEndDateMap[s.courseId] !== today) return;
    const reg = regMap[`${s.courseId}_${e.memberId}`];
    if (!reg) return;
    const receivedAmount = resolveReceivedAmount({
      receivedAmountOverride: reg.receivedAmountOverride,
      confirmedAmount: reg.enrollmentId ? confirmedMap[reg.enrollmentId]?.amount : null,
      memberPaidAmount: reg.memberPaidAmount, fee: reg.fee,
    });
    const entry = { courseId: s.courseId, courseName: s.courseName || e.courseName || '', enrollmentId: reg.enrollmentId, paymentMethod: reg.paymentMethod, receivedAmount };
    byCourseAndMember.set(`${s.courseId}_${e.memberId}`, entry);
    if (!byMember.has(e.memberId)) byMember.set(e.memberId, entry); // 同會員多堂最後一堂只取第一筆（罕見邊界）
  });

  return { sessions, courseEndDateMap, byCourseAndMember, byMember };
}

// ── GET /checkin/today-course-students - 今日課程學員名單（手機入場頁快速入場用）──
router.get('/today-course-students', authenticate, requireManagerOrStation, async (req, res) => {
  try {
    const { gymId } = req.query;
    if (!gymId) return res.status(400).json({ message: '缺少場館資訊' });
    const db = getDb();
    const today = dayjs().format('YYYY-MM-DD');

    const { sessions: sessionsAfterFilter, byCourseAndMember } = await getLastSessionCourseInvoiceData(db, gymId, today);
    let sessions = sessionsAfterFilter;
    if (sessions.length === 0) return res.json({ students: [] });

    // 各場次報名者（正取，含補課/試上供完整名單）+ 今日已入場 + 跨期補課 → 平行查詢
    const sessionIds = sessions.map(s => s.id);
    const chunks = [];
    for (let i = 0; i < sessionIds.length; i += 30) chunks.push(sessionIds.slice(i, i + 30));
    const todayStr0 = taiwanToday();
    const todayStart = new Date(todayStr0 + 'T00:00:00+08:00');
    const [enrollSnaps, checkedInSnap, xmSnap, leaveSnaps, attSnaps] = await Promise.all([
      Promise.all(chunks.map(chunk => db.collection('courseEnrollments')
        .where('sessionId', 'in', chunk).where('status', '==', 'confirmed')
        .select('sessionId', 'memberId', 'memberName', 'isMakeup', 'isTrial', 'paymentStatus', 'courseName', 'pauseStatus', 'makeupId', 'pauseResume', 'refundPending', 'pausePending').get())),
      db.collection('checkIns')
        .where('gymId', '==', gymId).where('isCancelled', '==', false)
        .where('checkedInAt', '>=', todayStart).get(),
      db.collection('crossCohortMakeups')
        .where('targetDate', '==', today).where('status', '==', 'booked').get(),
      // 請假學員（供參考）與已登記的出席紀錄——「今日課程學員」改依場次分組顯示（2026-11-09）
      Promise.all(chunks.map(chunk => db.collection('courseEnrollments')
        .where('sessionId', 'in', chunk).where('status', '==', 'leave')
        .select('sessionId', 'memberId', 'memberName', 'isMakeup').get())),
      Promise.all(chunks.map(chunk => db.collection('courseAttendance')
        .where('sessionId', 'in', chunk).select('sessionId', 'memberId', 'status').get())),
    ]);
    const enrollments = [];
    enrollSnaps.forEach(snap => snap.docs.forEach(d => { if (d.data().pauseStatus !== 'paused') enrollments.push({ id: d.id, ...d.data() }); })); // 暫停中的學員不列入今日名單
    const checkedInMemberIds = new Set(checkedInSnap.docs.map(d => d.data().memberId));

    const sessionMap = {};
    sessions.forEach(s => { sessionMap[s.id] = s; });

    // 小蜘蛛人新生（非舊生）制服/集點卡提醒（限新竹館，2026-09-02 需求）：週課正取報名（排除補課/試上）
    // 若今天是該梯次「前三堂」（依 status:'scheduled' 場次日期排序，取消的堂不計入）、且該學員在
    // 「小蜘蛛人」班別群組（依名稱比對，涵蓋初級/進階/密集班等，動態查詢不寫死 categoryId）非舊生
    // （courseService.computeAlumniStatus 權威判定，全站唯一舊生判斷來源）→ 標記提醒。
    // 全程 try/catch 不阻斷名單本身；非新竹館直接跳過、零額外查詢成本。
    const spiderPrepByMember = new Set();
    if (gymId === 'gym-hsinchu') {
      try {
        const spiderCourseIds = [...new Set(sessions.map(s => s.courseId).filter(Boolean))];
        if (spiderCourseIds.length) {
          const courseDocs = await db.getAll(...spiderCourseIds.map(id => db.collection('courses').doc(id)));
          const catIds = [...new Set(courseDocs.filter(d => d.exists).map(d => d.data().categoryId).filter(Boolean))];
          const catDocs = catIds.length ? await db.getAll(...catIds.map(id => db.collection('courseCategories').doc(id))) : [];
          const spiderCatIds = new Set(catDocs.filter(d => d.exists && String(d.data().name || '').includes('小蜘蛛人')).map(d => d.id));
          const spiderCourses = courseDocs.filter(d => d.exists && spiderCatIds.has(d.data().categoryId));

          if (spiderCourses.length) {
            const eligibleCourses = {}; // courseId -> 課程文件資料（僅「前三堂」符合者才收）
            await Promise.all(spiderCourses.map(async (d) => {
              const sessSnap = await db.collection('courseSessions').where('courseId', '==', d.id)
                .where('status', '==', 'scheduled').select('date').get();
              const dates = sessSnap.docs.map(x => x.data().date).sort();
              if (dates.indexOf(todayStr0) >= 0 && dates.indexOf(todayStr0) < 3) eligibleCourses[d.id] = d.data();
            }));

            const targets = enrollments.filter(e => !e.isMakeup && !e.isTrial && sessionMap[e.sessionId] && eligibleCourses[sessionMap[e.sessionId].courseId]);
            if (targets.length) {
              const { computeAlumniStatus } = require('../services/courseService');
              await Promise.all(targets.map(async (e) => {
                const cid = sessionMap[e.sessionId].courseId;
                const alumni = await computeAlumniStatus(db, eligibleCourses[cid], cid, e.memberId);
                if (!alumni.isAlumni) spiderPrepByMember.add(e.memberId);
              }));
            }
          }
        }
      } catch (e) { console.error('[今日課程學員] 小蜘蛛人新生提醒計算失敗（不阻斷）:', e.message); }
    }

    // 小蜘蛛人（新竹）制服：正式學員（排除補課／試上）若「還沒有任何制服領取紀錄」→ 櫃檯應發制服（uniformDue）；
    // 今天是該學員在這門課的第一堂（含中途插班，依該學員自己最早的正式報名堂次）→ uniformFirstClass（標示「首堂」）。
    // 全程 try/catch、不阻斷名單；非新竹館、非小蜘蛛人週課零額外查詢。
    const uniformInfo = new Map(); // memberId -> { due, first }
    if (gymId === 'gym-hsinchu') {
      try {
        const { getPrograms, programForCourse } = require('../config/spiderProgram');
        const progs = await getPrograms(db);
        const cids = [...new Set(sessions.map(x => x.courseId).filter(Boolean))];
        const cdocs = cids.length ? await db.getAll(...cids.map(id => db.collection('courses').doc(id)), { fieldMask: ['categoryId', 'type', 'gymId'] }) : [];
        const spiderIds = new Set(cdocs.filter(d => d.exists && programForCourse(progs, d.data())).map(d => d.id));
        const targets = enrollments.filter(e => !e.isMakeup && !e.isTrial && sessionMap[e.sessionId] && spiderIds.has(sessionMap[e.sessionId].courseId));
        if (targets.length) {
          const mids = [...new Set(targets.map(e => e.memberId))];
          const have = new Set(); const haveDocs = {};
          for (let i = 0; i < mids.length; i += 10) {
            const us = await db.collection('uniformIssues').where('memberId', 'in', mids.slice(i, i + 10)).get();
            us.docs.forEach(d => { const u = d.data(); if (!u.voided) { have.add(u.memberId); (haveDocs[u.memberId] = haveDocs[u.memberId] || []).push(u); } });
          }
          await Promise.all(targets.map(async (e) => {
            if (have.has(e.memberId)) { uniformInfo.set(e.memberId, { due: false, first: false, over2y: require('../utils/uniformAge').uniformAge(haveDocs[e.memberId]).over2y }); return; }
            const cid = sessionMap[e.sessionId].courseId;
            const q = await db.collection('courseEnrollments').where('memberId', '==', e.memberId).where('courseId', '==', cid).where('status', '==', 'confirmed').select('date', 'isMakeup', 'isTrial').get();
            const dates = q.docs.map(d => d.data()).filter(x => !x.isMakeup && !x.isTrial && x.date).map(x => x.date).sort();
            uniformInfo.set(e.memberId, { due: true, first: dates[0] === todayStr0 });
          }));
        }
      } catch (e) { console.error('[今日課程學員] 小蜘蛛人制服狀態計算失敗（不阻斷）:', e.message); }
    }

    const students = enrollments
      .filter(e => sessionMap[e.sessionId])
      .map(e => {
        const s = sessionMap[e.sessionId];
        const inv = byCourseAndMember.get(`${s.courseId}_${e.memberId}`) || null;
        return {
          memberId: e.memberId,
          memberName: e.memberName || '',
          courseId: s.courseId,
          courseName: s.courseName || e.courseName || '',
          startTime: s.startTime, endTime: s.endTime,
          alreadyCheckedIn: checkedInMemberIds.has(e.memberId),
          isMakeup: e.isMakeup === true,                                  // 補課學員標籤
          isTrial: e.isTrial === true,                                    // 試上學員標籤
          trialUnpaid: e.isTrial === true && e.paymentStatus !== 'paid',  // 試上費未收提醒
          adjustPending: e.refundPending === true ? 'refund' : (e.pausePending === true ? 'pause' : null), // 退費／暫停申請審核中（已凍結入場資格）
          isLastSession: !!inv,                                           // 今日為此梯次最後一堂（courses.endDate）
          newStudentPrep: spiderPrepByMember.has(e.memberId),             // 小蜘蛛人新生：請準備制服跟集點卡
          uniformDue: !!(uniformInfo.get(e.memberId) || {}).due,           // 小蜘蛛人：尚未領取制服（櫃檯應發）
          uniformFirstClass: !!(uniformInfo.get(e.memberId) || {}).first,  // 且今天是該學員在這門課的第一堂
          uniformOver2y: !!(uniformInfo.get(e.memberId) || {}).over2y,     // 制服最近一次領取已滿兩年（可再次發放）
          ...(inv ? { enrollmentId: inv.enrollmentId, paymentMethod: inv.paymentMethod, receivedAmount: inv.receivedAmount } : {}),
        };
      })
      .sort((a, b) => (a.startTime || '').localeCompare(b.startTime || ''));

    // 跨期補課（上一梯/密集班學員、非本期名單）：以名單註記顯示，供櫃檯辨識放行（已平行取得 xmSnap）
    try {
      xmSnap.docs.map(d => ({ id: d.id, ...d.data() })).filter(x => sessionMap[x.targetSessionId] || x.gymId === gymId).forEach(x => {
        const s = sessionMap[x.targetSessionId] || {};
        students.push({
          memberId: null, memberName: x.name,
          courseId: s.courseId || null, courseName: s.courseName || x.courseName || '',
          startTime: s.startTime || '', endTime: s.endTime || '',
          alreadyCheckedIn: false, isMakeup: true, isTrial: false, trialUnpaid: false,
          isCrossMakeup: true, crossNote: x.note || '',   // 跨期補課（非會員名單、櫃檯放行）
        });
      });
      students.sort((a, b) => (a.startTime || '').localeCompare(b.startTime || ''));
    } catch (e) {}

    // ── 依場次分組（2026-11-09）：課程資訊（班別／時間／教練）→ 下列正取＋補課學員（可登記出席）→ 請假學員供參考 ──
    // 與上面扁平 students 並存（前端入場頁標籤的人數、舊用戶端仍讀 students）；任何失敗只回 sessions:[]，不影響名單。
    let sessionGroups = [];
    try {
      const attMap = {};
      attSnaps.forEach(snap => snap.docs.forEach(d => { const x = d.data(); attMap[`${x.sessionId}|${x.memberId}`] = x.status; }));
      const courseIds = [...new Set(sessions.map(x => x.courseId).filter(Boolean))];
      const courseDocs = courseIds.length ? await db.getAll(...courseIds.map(id => db.collection('courses').doc(id)), { fieldMask: ['instructor', 'categoryId', 'name'] }) : [];
      const courseMap = {}; courseDocs.forEach(d => { if (d.exists) courseMap[d.id] = d.data(); });
      const catIds = [...new Set(Object.values(courseMap).map(c => c.categoryId).filter(Boolean))];
      const catDocs = catIds.length ? await db.getAll(...catIds.map(id => db.collection('courseCategories').doc(id)), { fieldMask: ['name'] }) : [];
      const catMap = {}; catDocs.forEach(d => { if (d.exists) catMap[d.id] = d.data().name || ''; });
      // 補課學員備註：來源（休館停課／請假／上期請假／人工補課）＋原班別
      const makeupIds = [...new Set(enrollments.filter(e => e.isMakeup && e.makeupId).map(e => e.makeupId))];
      const rightDocs = makeupIds.length ? await db.getAll(...makeupIds.map(id => db.collection('courseMakeupRights').doc(id)), { fieldMask: ['source', 'courseName', 'closureDate', 'prevLeaveDate'] }) : [];
      const rightMap = {}; rightDocs.forEach(d => { if (d.exists) rightMap[d.id] = d.data(); });
      const mmdd = (d) => d ? String(d).slice(5).replace('-', '/') : '';
      const makeupNote = (e) => {
        const r = e.makeupId ? rightMap[e.makeupId] : null;
        if (!r) return e.pauseResume ? '暫停回課' : '';
        const src = r.source === 'closure' ? `休館停課補課${r.closureDate ? '（' + mmdd(r.closureDate) + '）' : ''}`
          : r.source === 'prev_leave' ? `上期請假補課${r.prevLeaveDate ? '（' + mmdd(r.prevLeaveDate) + '）' : ''}`
          : r.source === 'manual' ? '人工補課' : '請假補課';
        return r.courseName ? `${src}・原班：${r.courseName}` : src;
      };
      const bySession = {};
      sessions.forEach(x => {
        const c = courseMap[x.courseId] || {};
        bySession[x.id] = {
          sessionId: x.id, courseId: x.courseId, courseName: x.courseName || c.name || '',
          categoryName: catMap[c.categoryId] || '',
          startTime: x.startTime || '', endTime: x.endTime || '',
          instructor: x.instructor || c.instructor || '',
          students: [], leaves: [],
        };
      });
      enrollments.forEach(e => {
        const g = bySession[e.sessionId]; if (!g) return;
        const st = students.find(t => t.memberId === e.memberId && t.courseId === g.courseId && t.isMakeup === (e.isMakeup === true));
        if (!st) return;
        g.students.push({
          ...st, sessionId: e.sessionId,
          attendance: attMap[`${e.sessionId}|${e.memberId}`] || null,
          note: e.isMakeup ? makeupNote(e) : '',
        });
      });
      students.filter(t => t.isCrossMakeup).forEach(t => {
        const g = Object.values(bySession).find(x => x.courseId === t.courseId && x.startTime === t.startTime);
        if (g) g.students.push({ ...t, sessionId: g.sessionId, attendance: null, note: t.crossNote || '' });
      });
      leaveSnaps.forEach(snap => snap.docs.forEach(d => {
        const x = d.data(); const g = bySession[x.sessionId];
        if (g && !x.isMakeup) g.leaves.push({ memberId: x.memberId, memberName: x.memberName || '' });
      }));
      sessionGroups = Object.values(bySession)
        .filter(g => g.students.length || g.leaves.length)
        .sort((a, b) => (a.startTime || '').localeCompare(b.startTime || '') || (a.courseName || '').localeCompare(b.courseName || '', 'zh-Hant'));
      sessionGroups.forEach(g => {
        g.students.sort((a, b) => (a.isMakeup === b.isMakeup ? 0 : a.isMakeup ? 1 : -1) || (a.memberName || '').localeCompare(b.memberName || '', 'zh-Hant'));
        g.leaves.sort((a, b) => (a.memberName || '').localeCompare(b.memberName || '', 'zh-Hant'));
      });
    } catch (e) { console.error('[今日課程學員] 依場次分組失敗（不影響名單）:', e.message); sessionGroups = []; }

    res.json({ students, sessions: sessionGroups });
  } catch (err) {
    res.status(500).json({ error: 'SERVER_ERROR', message: err.message });
  }
});

// ── POST /checkin/course-attendance - 今日課程學員登記出席（入場頁「今日課程學員」用；值班站台／管理層）──
// 只允許登記「本館今日、該場次的正取或補課學員」（避免任意寫入出席紀錄）；沿用 courseService.markAttendance。
router.post('/course-attendance', authenticate, requireManagerOrStation, async (req, res) => {
  try {
    const { sessionId, memberId, status } = req.body || {};
    if (!sessionId || !memberId) return res.status(400).json({ error: 'MISSING_FIELDS', message: '缺少場次或學員' });
    if (!['present', 'absent', 'late'].includes(status)) return res.status(400).json({ error: 'INVALID_STATUS', message: '出席狀態不正確' });
    const db = getDb();
    const sDoc = await db.collection('courseSessions').doc(sessionId).get();
    if (!sDoc.exists) return res.status(404).json({ error: 'SESSION_NOT_FOUND', message: '找不到此場次' });
    const sess = sDoc.data();
    if (sess.date !== taiwanToday()) return res.status(400).json({ error: 'NOT_TODAY', message: '只能登記今天場次的出席' });
    if (req.staff.gymId && sess.gymId !== req.staff.gymId && req.staff.role !== 'super_admin') return res.status(403).json({ error: 'FORBIDDEN', message: '不能登記其他館別的場次' });
    const en = await db.collection('courseEnrollments').where('sessionId', '==', sessionId).where('memberId', '==', memberId)
      .where('status', '==', 'confirmed').select('memberId').limit(1).get();
    if (en.empty) return res.status(400).json({ error: 'NOT_ENROLLED', message: '此學員不在這個場次的名單內' });
    const result = await require('../services/courseService').markAttendance({ sessionId, memberId, staffId: req.staff.id, status });
    res.json({ success: true, ...result });
  } catch (err) {
    res.status(500).json({ error: 'SERVER_ERROR', message: err.message });
  }
});

// ── GET /checkin/today ───────────────────────────────────────────
router.get('/today',
  authenticate,
  checkPermission('checkin.read'),
  async (req, res) => {
    try {
      const db = getDb();
      // 「今日」以台灣時間(UTC+8)午夜為界（伺服器為 UTC，不可用 setHours 否則跨日不清空）
      const todayStr = taiwanToday();
      const today = new Date(todayStr + 'T00:00:00+08:00');

      // 個人帳號登入(非館別電腦值班、非管理層)完全看不到今日統計，僅館別電腦值班/各館管理員/總管理員可見
      const isPersonalLogin = req.staff.type === 'staff';
      const isManagement = isManagerRole(req.staff.role);
      if (isPersonalLogin && !isManagement) {
        return res.json({ statsByGym: [], total: 0, recent: [], restricted: true });
      }

      // 取得所有館
      const gymsSnap = await db.collection('gyms').get();
      const allGyms = gymsSnap.docs.map(d => ({ id: d.id, ...d.data() }));
      const targetGyms = req.staff.role === 'super_admin'
        ? allGyms
        : allGyms.filter(g => g.id === req.staff.gymId);
      const gymIds = targetGyms.map(g => g.id);
      if (!gymIds.length) return res.json({ statsByGym: [], total: 0, recent: [] });

      // 取得今日所有入場
      const snap = await db.collection('checkIns')
        .where('checkedInAt', '>=', today)
        .where('gymId', 'in', gymIds)
        .orderBy('checkedInAt', 'desc')
        .get();

      const records = snap.docs
        .map(d => ({ id: d.id, ...d.data() }))
        .filter(r => r.isCancelled !== true && r.status !== 'cancelled');

      const typeLabel = {
        monthly_pass: '定期票', new_discount_card: '新優惠卡',
        black_card: '黑卡', bonus: '紅利入場', single_ticket: '單次',
        course_access: '課程學員', child_free: '兒童入場', student_free: '學生入場', other: '其他',
        pass: '定期票', discount_card: '優惠折扣券', single_entry_ticket: '單次入場券',
        buy_discount_card: '購買優惠券', buy_pass: '購買定期票',
        legacy_physical_card: '實體優惠卡', competition: '比賽報到',
      };

      const statsByGym = targetGyms.map(gym => {
        const gymRecords = records.filter(r => r.gymId === gym.id);
        const counts = {};
        gymRecords.forEach(r => {
          // 舊折扣卡 8 折（實體優惠卡）獨立一類，不混入「單次」
          const t = r.legacyDiscount === true ? 'legacy_physical_card' : (r.entryType || r.passType || 'other');
          counts[t] = (counts[t] || 0) + 1;
        });
        return { gymId: gym.id, gymName: gym.name, total: gymRecords.length, counts };
      });

      // 課程學員（course_access）入場，若剛好是該梯次最後一堂 → 附帶課程發票欄位，讓「今日入場」
      // 清單也能開立同一張課程發票（不限「今日課程學員」快速入場那個列表——2026-08-17 需求：
      // 先點了入場、名單卡片消失後，還是要能從這裡找到人開發票）。只對「今天有 course_access 記錄」
      // 的館別才查（避免沒人走這條路徑的一般日子多付查詢成本）；查詢與 today-course-students 共用
      // 同一份權威邏輯（同一個 courseEndDateMap 定義），兩處不會對不上。
      const gymsNeedingCourseInvoice = [...new Set(records.filter(r => r.entryType === 'course_access').map(r => r.gymId))];
      const courseInvoiceByGym = {};
      await Promise.all(gymsNeedingCourseInvoice.map(async (gid) => {
        try {
          const { byMember } = await getLastSessionCourseInvoiceData(db, gid, todayStr);
          courseInvoiceByGym[gid] = byMember;
        } catch (e) { courseInvoiceByGym[gid] = new Map(); }
      }));

      // 比賽報到入場（isCompetitionCheckin/registrationId）：附報名費發票資訊，讓「今日入場」清單
      // 也能開立/查看同一張比賽報名費發票（2026-08-30 比賽日需求，比照上面 course_access 同一模式）。
      // ⚠ 用 fieldMask 批次讀報名文件——competitionRegistrations 內嵌簽名圖（~92KB/筆），不能整份拉。
      const compRegIds = [...new Set(records.filter(r => r.registrationId).map(r => r.registrationId))];
      const compInvByReg = new Map();
      if (compRegIds.length) {
        try {
          const compSvc = require('../services/competitionService');
          const regDocs = await db.getAll(...compRegIds.map(id => db.collection('competitionRegistrations').doc(id)), {
            fieldMask: ['memberId', 'memberName', 'competitionId', 'divisionName', 'paymentMethod',
              'paidAmount', 'memberPaidAmount', 'registrationFee', 'insuranceFee', 'receivedAmountOverride',
              'status', 'refundRequested'],
          });
          const compIds = [...new Set(regDocs.filter(d => d.exists).map(d => d.data().competitionId).filter(Boolean))];
          const compNames = {};
          if (compIds.length) {
            const compDocs = await db.getAll(...compIds.map(id => db.collection('competitions').doc(id)), { fieldMask: ['name'] });
            compDocs.forEach(d => { if (d.exists) compNames[d.id] = d.data().name || ''; });
          }
          regDocs.forEach(d => {
            if (!d.exists) return;
            const reg = d.data();
            if (reg.status === 'cancelled' || reg.refundRequested) return; // 已取消/申請退費不給開票（比照名單規則）
            compInvByReg.set(d.id, {
              registrationId: d.id, competitionId: reg.competitionId || null,
              competitionName: compNames[reg.competitionId] || '', divisionName: reg.divisionName || '',
              memberId: reg.memberId || null, memberName: reg.memberName || '',
              paymentMethod: reg.paymentMethod || null,
              registrationFee: reg.registrationFee ?? null, insuranceFee: reg.insuranceFee ?? null,
              receivedAmount: compSvc.computeNetReceivedAmount(reg),
            });
          });
        } catch (e) { console.error('[今日入場] 比賽發票資訊附掛失敗（不阻斷）:', e.message); }
      }

      // 今日全部紀錄（依館分組排列；當日量級小、全量回傳讓清單與統計數一致）
      // ⚠ amountPaid/rentShoes/rentChalk 原本漏在此投影（前端「今日入場紀錄」一律顯示空白金額/無岩鞋粉袋標籤，非僅線上支付才如此）
      // ⚠ memberId/entryFee/shoesPrice/chalkPrice/partnerVendor/isTeamDiscount 原本也漏在此投影——
      //   「今日入場」列表的開立發票按鈕靠這些欄位判斷品項名稱/會員歸屬，漏了會讓發票品項名稱錯誤
      //   （少了特約商店/隊員折扣標註）；memberId 缺漏本身不會讓按鈕壞掉（InvoiceIssuer 只靠 gymId 判斷
      //   是否顯示視窗），但發票紀錄上的會員歸屬會是空的，一併補上。
      const recent = targetGyms.flatMap(gym =>
        records.filter(r => r.gymId === gym.id).map(r => {
          const courseInv = (r.entryType === 'course_access' && r.memberId)
            ? (courseInvoiceByGym[gym.id]?.get(r.memberId) || null) : null;
          return {
            id: r.id, memberId: r.memberId || null, memberName: r.memberName, gymId: r.gymId,
            entryType: r.entryType || r.passType, checkedInAt: r.checkedInAt,
            legacyDiscount: r.legacyDiscount === true, partnerVendor: r.partnerVendor === true,
            isTeamDiscount: r.isTeamDiscount === true,
            amountPaid: r.amountPaid || 0, paymentMethod: r.paymentMethod || null,
            entryFee: r.entryFee != null ? r.entryFee : null,
            rentShoes: r.rentShoes === true, rentChalk: r.rentChalk === true,
            shoesPrice: r.shoesPrice || 0, chalkPrice: r.chalkPrice || 0,
            // 線上付款（街口等）購買單次入場券兌換入場時 amountPaid 恆為 0，真實金額/付款方式
            // 記在 checkIns 文件的 onlineTicket 欄位（見 checkin/flow.js confirmCheckIn 寫回）——
            // 此白名單投影原本漏掉這欄，導致「今日入場」清單的開立發票鈕永遠判定成「免費、無需開票」。
            onlineTicket: r.onlineTicket || null,
            // 現場續約款（一次付清；分期為 0）——入場實收常為 0，需靠此欄位才知道要顯示「續約發票」鈕
            // （同上，此白名單投影原本漏掉，2026-10-04 補上）。
            renewalAmount: Number(r.renewalAmount) || 0, isCancelled: r.isCancelled === true,
            ...(courseInv ? {
              courseInvoice: { courseId: courseInv.courseId, courseName: courseInv.courseName, enrollmentId: courseInv.enrollmentId, paymentMethod: courseInv.paymentMethod, receivedAmount: courseInv.receivedAmount },
            } : {}),
            ...(r.registrationId && compInvByReg.has(r.registrationId) ? {
              competitionInvoice: compInvByReg.get(r.registrationId),
            } : {}),
          };
        })
      );

      res.json({ statsByGym, total: records.length, recent });
    } catch (err) {
      res.status(500).json({ error: 'SERVER_ERROR', message: err.message });
    }
  }
);

// ── GET /checkin/monthly-daily-counts?gymId=&month=YYYY-MM ────────────
// 入場頁折線圖：本月與上月「每日入場數」（依台灣日期、排除取消）
// key: `${month}:${histEnd}` → rawRecords[]（已結束天數、永久有效——見下方說明，故無 expiresAt）
const _monthlyCheckinHistCache = new Map();
// key: 'YYYY-MM-DD'（台灣今天）→ { data, expiresAt }（今天這一天的小範圍查詢，短 TTL）
const _monthlyCheckinTodayCache = new Map();
router.get('/monthly-daily-counts', authenticate, checkPermission('checkin.read'), async (req, res) => {
  try {
    const db = getDb();
    const dayjs = require('dayjs');
    const gymId = req.query.gymId || (req.staff.role === 'super_admin' ? null : req.staff.gymId);
    const month = /^\d{4}-\d{2}$/.test(req.query.month || '') ? req.query.month : new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 7);
    const curStart = `${month}-01`;
    const prevMonth = dayjs(curStart).subtract(1, 'month').format('YYYY-MM');
    const prevStart = `${prevMonth}-01`;
    const curEnd = dayjs(curStart).endOf('month').format('YYYY-MM-DD');

    // ⚠️ 2026-09-08 加 60 秒 TTL 快取後（查 Firestore 查詢洞察：原無快取時此查詢佔全站單日
    // Read Ops 約 14%），2026-09-13 再查發現快取命中率不夠高——每次 miss 仍整段（本月+上月，
    // 不分館）掃過去，一天 69 次 miss × 平均 2639 筆＝18萬+讀取，已躍升全站單日讀取次數最大宗
    // （約 26%）。根本問題：「已過去的天數」資料永遠不會再變（唯一例外是事後補登/取消入場，
    // 極罕見、可接受些微不準），卻每次都跟著「今天」一起重新整段查詢。
    // 改法：拆成兩段——①「已結束天數」(prevStart ~ min(昨天,curEnd))：查一次後**永久快取**（無
    // TTL），cache key 隨「昨天」日期前進、每天最多重查一次（跨月切換或查詢過去月份時，histEnd
    // 會停在該月最後一天不再變動，同樣只查一次、之後永久命中）②「今天」（若在此月份範圍內）：
    // 獨立小範圍查詢（一天，非兩個月）——miss 成本從平均 2639 筆降到平均 ~44 筆（單日份量），
    // 整體預估可將此查詢的讀取量降 95%+，且完全不動入場寫入流程、純讀取面優化。TTL 原設 60
    // 秒，2026-09-13 使用者確認可接受、放寬到 5 分鐘（純顯示用的「今日入場數」，不影響任何
    // 入場/結帳判斷）。
    const todayStr = taiwanToday();
    const yesterdayStr = dayjs(todayStr).subtract(1, 'day').format('YYYY-MM-DD');
    const histEnd = yesterdayStr < curEnd ? yesterdayStr : curEnd;

    let histRecords;
    if (histEnd < prevStart) {
      histRecords = []; // 極端邊界（今天早於上個月第一天，理論上不會發生）
    } else {
      const _histKey = `${month}:${histEnd}`;
      const _histCached = _monthlyCheckinHistCache.get(_histKey);
      if (_histCached) {
        histRecords = _histCached;
      } else {
        const histSnap = await db.collection('checkIns')
          .where('checkedInAt', '>=', new Date(`${prevStart}T00:00:00+08:00`))
          .where('checkedInAt', '<=', new Date(`${histEnd}T23:59:59+08:00`))
          .select('checkedInAt', 'isCancelled', 'status', 'gymId').get();
        histRecords = histSnap.docs.map(d => d.data());
        _monthlyCheckinHistCache.set(_histKey, histRecords);
      }
    }

    let todayRecords = [];
    if (todayStr >= curStart && todayStr <= curEnd) {
      const _todayKey = todayStr;
      const _todayCached = _monthlyCheckinTodayCache.get(_todayKey);
      if (_todayCached && _todayCached.expiresAt > Date.now()) {
        todayRecords = _todayCached.data;
      } else {
        const todaySnap = await db.collection('checkIns')
          .where('checkedInAt', '>=', new Date(`${todayStr}T00:00:00+08:00`))
          .where('checkedInAt', '<=', new Date(`${todayStr}T23:59:59+08:00`))
          .select('checkedInAt', 'isCancelled', 'status', 'gymId').get();
        todayRecords = todaySnap.docs.map(d => d.data());
        _monthlyCheckinTodayCache.set(_todayKey, { data: todayRecords, expiresAt: Date.now() + 300000 });
      }
    }
    const rawRecords = histRecords.concat(todayRecords);
    const countMap = {};
    const gymCountMap = { 'gym-hsinchu': {}, 'gym-shilin': {} }; // 本月各館每日（不受 gymId 過濾，供 super_admin 兩館分線）
    rawRecords.forEach(r => {
      if (r.isCancelled === true || r.status === 'cancelled') return;
      if (!r.checkedInAt) return;
      const dt = new Date(r.checkedInAt.toDate().getTime() + 8 * 3600000).toISOString().slice(0, 10);
      if (gymCountMap[r.gymId]) gymCountMap[r.gymId][dt] = (gymCountMap[r.gymId][dt] || 0) + 1;
      if (gymId && r.gymId !== gymId) return;
      countMap[dt] = (countMap[dt] || 0) + 1;
    });
    const dCur = dayjs(curStart).daysInMonth(), dPrev = dayjs(prevStart).daysInMonth();
    const pad = n => String(n).padStart(2, '0');
    const data = [];
    for (let day = 1; day <= Math.max(dCur, dPrev); day++) {
      data.push({
        day,
        current: day <= dCur ? (countMap[`${month}-${pad(day)}`] || 0) : null,
        previous: day <= dPrev ? (countMap[`${prevMonth}-${pad(day)}`] || 0) : null,
        hsinchu: day <= dCur ? (gymCountMap['gym-hsinchu'][`${month}-${pad(day)}`] || 0) : null,
        shilin: day <= dCur ? (gymCountMap['gym-shilin'][`${month}-${pad(day)}`] || 0) : null,
        hsinchuPrev: day <= dPrev ? (gymCountMap['gym-hsinchu'][`${prevMonth}-${pad(day)}`] || 0) : null,
        shilinPrev: day <= dPrev ? (gymCountMap['gym-shilin'][`${prevMonth}-${pad(day)}`] || 0) : null,
      });
    }
    res.json({ month, prevMonth, curLabel: dayjs(curStart).format('M月'), prevLabel: dayjs(prevStart).format('M月'), data });
  } catch (err) { res.status(500).json({ error: 'SERVER_ERROR', message: err.message }); }
});

// ── GET /checkin/history ─────────────────────────────────────────
router.get('/history',
  authenticateAny,
  async (req, res) => {
    try {
      const db = getDb();

      // 會員只能查自己或子會員的；員工可查指定館別
      const isMemberToken = !!req.member && !req.staff;
      // 歷史入場查詢（員工端）原則限管理員「個人帳號」使用（2026-08-08 先擋個人正職/兼職未值班；
      // 2026-08-13 再拍板擴大擋「值班 operator」——含館長/系統管理員值班身分時也一併擋，
      // 一律要用管理員自己的個人帳號登入才查得到。這條限制針對的是「不指定會員、瀏覽整天/整館
      // 入場記錄」的一般瀏覽情境）。
      // 2026-09-29 拍板放寬一種情境：櫃檯電腦（值班 operator／館別電腦 station）查詢「指定某一位
      // 會員」的入場紀錄（如員工端「會員管理→紀錄查詢」面板）——這是查眼前這位客人的紀錄，跟上面
      // 要擋的「瀏覽整天入場記錄」性質不同，故只在有帶 memberId 時才放行，不影響上面一般瀏覽仍限
      // 管理員個人帳號的既有規則；個人（未打卡值班）正職/兼職帳號仍不放行，維持限「櫃檯」使用。
      if (!isMemberToken) {
        const isManagerPersonal = req.staff?.type === 'staff' && isManagerRole(req.staff?.role);
        const isCounterMemberLookup = !!req.query.memberId && ['operator', 'station'].includes(req.staff?.type);
        if (!isManagerPersonal && !isCounterMemberLookup) {
          return res.status(403).json({ error: 'MANAGER_ONLY', message: '此功能限管理員個人帳號使用' });
        }
      }
      let scopedMemberId = isMemberToken ? req.member.id : req.query.memberId;
      if (isMemberToken && req.query.memberId && req.query.memberId !== req.member.id) {
        // 家長代查子女入場紀錄：驗擁有權
        const deny = await checkMemberOwnership(req.member, req.query.memberId, { onMissing: 403 });
        if (deny) return res.status(deny.status).json(deny.body);
        scopedMemberId = req.query.memberId;
      }
      const gymId = isMemberToken ? null : (req.staff?.role === 'super_admin' ? req.query.gymId : req.staff?.gymId);
      const { ticketId, ticketType, dateFrom, dateTo, limit = 50 } = req.query;

      // 2026-08-21 改用複合查詢（gymId/memberId 擇一 + 日期範圍 + orderBy 對齊既有索引方向）——
      // firestore.indexes.json 早已部署 checkIns 的 gymId+checkedInAt DESC、memberId+checkedInAt
      // DESC 複合索引且皆已啟用，原本「只放單一條件、其餘記憶體過濾」是多餘的舊寫法：查詢洞察資料
      // 實測「歷史入場」帶館別+日期時，平均每次撈回 2271 筆（兩館全撈）卻多數被記憶體篩掉，單日這
      // 條查詢吃掉 33 萬+次讀取（全站當日讀取量最大宗）。改直接在查詢端套用館別/會員條件，讀取量
      // 可對半（甚至更多）下降；⚠ orderBy 方向須與既有索引一致（DESC），否則會變成「需要新索引」
      // 錯誤（實測過 ASC 預設方向不吃現有索引）。
      let ref = db.collection(COLLECTIONS.CHECK_INS);
      if (scopedMemberId) ref = ref.where('memberId', '==', scopedMemberId);
      else if (gymId) ref = ref.where('gymId', '==', gymId);
      if (dateFrom) ref = ref.where('checkedInAt', '>=', new Date(dateFrom));
      if (dateTo) ref = ref.where('checkedInAt', '<=', new Date(dateTo));
      const cap = (dateFrom || dateTo) ? 10000 : 2000; // 區間查詢放寬上限
      const snapshot = await ref.orderBy('checkedInAt', 'desc').limit(cap).get();
      let checkIns = snapshot.docs.map(d => ({ id: d.id, ...d.data() }));
      // checkIn 文件無 ticketId/ticketType 欄位；票券使用實記在各自 id 欄位
      // （discountCardId / blackCardId / singleEntryTicketId / bonusId / passId，UUID 不會撞）
      // → 有帶 ticketId 就比對任一票券 id 欄位（ticketType 不再拿來過濾，checkIn 沒這欄位否則恆空）
      if (ticketId) {
        checkIns = checkIns.filter(c =>
          c.discountCardId === ticketId ||
          c.blackCardId === ticketId ||
          c.singleEntryTicketId === ticketId ||
          c.bonusId === ticketId ||
          c.passId === ticketId
        );
      }
      // 已由 orderBy('checkedInAt','desc') 保證由 Firestore 端排序，僅需截斷至 limit
      checkIns = checkIns.slice(0, parseInt(limit));
      // records：會員端 MemberPassesPage 讀此 key；checkIns：員工端歷史入場讀此 key（同一份陣列）
      res.json({ records: checkIns, checkIns, count: checkIns.length });
    } catch (err) {
      res.status(500).json({ error: 'SERVER_ERROR', message: err.message });
    }
  }
);


// ── 「今日課程學員」名單點「入場」的快速路徑（2026-12-08）──
// 名單本身已用 getCourseAccess 篩出正式學員（排除退費／暫停審核中），點入場時不必再跑 verifyEntry（免費資格權威覆核，
// 約 4～5 層先後往返）與金額計算（課程學員固定 0 元）。**保留全部會擋人的關卡**（同日重複／Waiver／墜測／分期逾期，
// 沿用 runEntryGates），並重新驗證「這個場次真的是今天、本館、該學員仍是未凍結的正式學員」；任一項對不上就回傳 null，
// 由原本完整流程接手（行為與以前完全相同）。入場紀錄與出席標記同時寫入（原本是先寫入再逐層查報名／課程／場次／出席）。
// 與原流程唯一差異：持有 VIP／定期票的課程學員，入場類型記 course_access（原本會被覆寫成 vip／pass），費用皆為 0。
async function courseListFastCheckin(req, res) {
  const { memberId, gymId, courseSessionId } = req.body;
  if (!memberId || !gymId || !courseSessionId) return null;
  const db = getDb();
  const [memberDoc, gate, sDoc, enSnap] = await Promise.all([
    db.collection('members').doc(memberId).get(),
    checkinService.runEntryGates(memberId, gymId, { expTicketMode: 'owns', installmentMemberId: memberId }),
    db.collection('courseSessions').doc(courseSessionId).get(),
    db.collection('courseEnrollments')
      .where('sessionId', '==', courseSessionId).where('memberId', '==', memberId).where('status', '==', 'confirmed')
      .select('refundPending', 'pausePending', 'pauseStatus').limit(1).get(),
  ]);
  if (!memberDoc.exists) return null;
  if (gate.blocked) {
    res.status(gate.httpStatus || 403).json({ reason: gate.reason, message: gate.message });
    return true;
  }
  const sess = sDoc.exists ? sDoc.data() : null;
  const en = enSnap.empty ? null : enSnap.docs[0].data();
  if (!sess || sess.date !== taiwanToday() || sess.gymId !== gymId || sess.status === 'cancelled') return null;
  if (!en || en.refundPending || en.pausePending || en.pauseStatus === 'paused') return null;

  const member = memberDoc.data();
  const checkInData = {
    memberId, memberName: member.name, gymId,
    entryType: 'course_access',
    paymentMethod: req.body.paymentMethod || 'cash',
    amountPaid: 0, entryFee: 0, entryOriginalFee: 0,
    isTeamDiscount: false, legacyDiscount: false, partnerVendor: false, partnerGymMember: false,
    fallTestWarning: gate.fallTestWarning || null,
    rentShoes: false, shoesPrice: 0, rentChalk: false, chalkPrice: 0,
    checkedInAt: new Date(), status: 'checked_in', isCancelled: false, source: 'phone',
    paymentStatus: 'confirmed', courseSessionId,
  };
  const courseService = require('../services/courseService');
  const [docRef] = await Promise.all([
    db.collection('checkIns').add(checkInData),
    // 點「入場」＝出席（present）；出席寫入失敗不阻斷入場（前端會補標）
    courseService.markAttendance({ sessionId: courseSessionId, memberId, staffId: req.staff.id, status: 'present' })
      .then(() => true).catch(e => { console.error('快速入場標記出席失敗（不阻斷）:', e.message); return false; })
      .then(ok => { checkInData._attendanceMarked = ok; }),
  ]);
  const attendanceMarked = !!checkInData._attendanceMarked;
  delete checkInData._attendanceMarked;
  const needsPromotion = member.isChildAccount === true && member.birthday
    && dayjs().diff(member.birthday, 'year') >= 18;
  res.json({
    message: '入場成功', fastPath: true, attendanceMarked,
    checkIn: { id: docRef.id, ...checkInData },
    ...(needsPromotion ? { needsPromotion: true, promotionChildId: memberId, promotionMessage: `${member.name} 已滿18歲，建議升級為正式會員（獨立手機/Email登入）` } : {}),
  });
  return true;
}

// 手機號碼現場入場（單次、兒童、學生）
router.post('/phone', authenticate, requireManagerOrStation, async (req, res) => {
  try {
    // 「今日課程學員」名單快速入場（見上方說明）；回 null＝條件不符，走原本完整流程
    if (req.body.courseSessionId && req.body.entryType === 'course_access' && req.body.alreadyPaid !== true
        && !req.body.childName && !req.body.parentMemberId && !req.body.rentShoes && !req.body.rentChalk && !req.body.deferPayment) {
      try {
        const handled = await courseListFastCheckin(req, res);
        if (handled) return;
      } catch (e) {
        if (res.headersSent) return;
        console.error('快速入場失敗，改走完整流程:', e.message);
      }
    }
    let { memberId, gymId, entryType, paymentMethod, childName, parentMemberId } = req.body;
    const wantPartnerVendor = false;   // 特約廠商優惠只開放會員在 App 自行選擇（需選廠商並確認），電話入場一律不套用（2026-12-27 決議；忽略 body.partnerVendor）
    const wantPartnerGymMember = req.body.partnerGymMember === true;    // 友館隊員 ×rate（同上；與特約廠商互斥，友館優先）
    const db = getDb();

    // 子會員入場：無獨立 id，用 parentId+childName 當識別
    if (!memberId && parentMemberId && childName) {
      memberId = `${parentMemberId}_child_${childName}`;
    }
    if (!memberId) return res.status(400).json({ message: '缺少會員資訊' });

    // 查會員（子會員用父會員查）
    const lookupId = parentMemberId || memberId;
    const memberDoc = await db.collection('members').doc(lookupId).get();
    if (!memberDoc.exists) return res.status(404).json({ message: '會員不存在' });
    const member = memberDoc.data();
    const memberName = childName ? `${member.name}（${childName}）` : member.name;

    // ── 關卡 0（同日重複 / Waiver / 墜測含「持有」體驗券例外 / 分期逾期）：共用 runEntryGates ──
    // 電話為純付費路徑：墜測例外用 'owns' 語意（會員持有當日有效體驗券即豁免，須簽同意書）；
    // 子女入場的分期逾期查家長（parentMemberId）。與會員自助 verifyEntry 同一份關卡邏輯。
    const gate = await checkinService.runEntryGates(memberId, gymId, {
      expTicketMode: 'owns',
      installmentMemberId: parentMemberId || memberId,
    });
    if (gate.blocked) {
      return res.status(gate.httpStatus || 403).json({ reason: gate.reason, message: gate.message });
    }

    // ── 免費資格後端權威覆核（不單信前端送的 entryType；已付費放行不覆核）──
    // VIP / 定期票 / 課程學員 / 免費身分由 verifyEntry 權威判定：合法者結果不變；
    // 前端送了免費類型但權威判定「非免費」者，改用權威付費類型（防白嫖，判斷更安全）。
    const alreadyPaid = req.body.alreadyPaid === true;
    if (!alreadyPaid) {
      const FREE_TYPES = ['vip', 'pass'];
      const elig = await checkinService.verifyEntry(memberId, gymId);
      if (elig.freeEntry && elig.entryType) {
        entryType = elig.entryType;                     // 權威免費類型（覆寫前端值）
      } else if (entryType === 'course_access') {
        // 員工手動指定「課程學員」：尊重櫃檯判斷、以課程學員免費入場（0 元）。
        // 系統可能尚未匯入該期學員名單（如 Climbio/BeClass 搬遷期），權威查無報名不代表非學員；
        // 此路徑為值班/管理員限定（員工本就可用「已付費放行」0 元入場），非新的權限洞。
      } else if (FREE_TYPES.includes(entryType)) {
        const paidTypes = (elig.entryTypeOptions || []).map(o => o.type);
        entryType = paidTypes[0] || 'single_ticket';    // 前端偽造免費 → 改回權威付費身分
      }
    }
    if (alreadyPaid) entryType = 'already_paid';

    // 舊折扣卡 8 折（轉換期）：持實體舊折扣卡、未轉入新優惠卡者，員工可手動套 8 折（有效隊員再疊 9 折）。
    // 權威：須後端轉換期開關 checkinLegacyDiscountCard 開啟才生效，不單信前端旗標。
    let useLegacyDiscount = false;
    if (req.body.legacyDiscountCard === true && !alreadyPaid) {
      try {
        const ts = await db.collection('systemSettings').doc('transitionSettings').get();
        useLegacyDiscount = !!(ts.exists && ts.data().checkinLegacyDiscountCard);
      } catch {}
    }

    // 從 entryTypes 取得入場金額（權威計算，含舊折扣卡 8 折 + 有效隊員 9 折；與 QR 自助入場共用同一邏輯）
    let amountPaid = 0;
    let entryOriginal = 0;
    let isTeamDiscount = false;
    let legacyDiscount = false;
    let appliedPartnerVendor = false;
    let appliedPartnerGymMember = false;
    if (!alreadyPaid) try {
      const computed = await checkinService.computePaidEntryAmount(entryType, member, { legacyDiscountCard: useLegacyDiscount, partnerVendor: wantPartnerVendor, partnerGymMember: wantPartnerGymMember });
      if (computed) {
        amountPaid = computed.amount;
        entryOriginal = computed.originalAmount;
        isTeamDiscount = computed.isTeamDiscount;
        legacyDiscount = computed.legacyDiscount;
        appliedPartnerVendor = !!computed.partnerVendor;
        appliedPartnerGymMember = !!computed.partnerGymMember;
      } else {
        amountPaid = entryType === 'single_ticket' ? 200 : 0;
        entryOriginal = amountPaid;
      }
    } catch { amountPaid = entryType === 'single_ticket' ? 200 : 0; entryOriginal = amountPaid; }

    // 岩鞋/粉袋租借（後端權威 getRentalPrice，與 QR自助/direct/事後補租共用同一份動態設定）
    const { rentShoes, rentChalk } = req.body;
    const { getRentalPrice } = require('../services/checkin/pricing');
    const shoesPrice = rentShoes ? await getRentalPrice('shoes') : 0;
    const chalkPrice = rentChalk ? await getRentalPrice('chalk') : 0;

    const totalAmount = amountPaid + shoesPrice + chalkPrice;

    // 已付費：入場費視為已付（0）。若無加購 → 付款方式記「已付費」（純放行）；
    // 若有加購岩鞋/粉袋 → 加購金額以員工實際收款方式（預設現金）另收，故用真實付款方式。
    const effectivePayment = (alreadyPaid && totalAmount === 0) ? 'already_paid' : (paymentMethod || 'cash');

    // 子會員若已滿18歲，入場時提示工作人員該升級為正式會員
    // (前端送來的 memberId 不論家長或子會員都是真實文件id，直接檢查已查到的 member 即可)
    const needsPromotion = member.isChildAccount === true && member.birthday
      && dayjs().diff(member.birthday, 'year') >= 18;

    const checkInData = {
      memberId, memberName, gymId,
      entryType,
      paymentMethod: effectivePayment,
      amountPaid: totalAmount,
      entryFee: amountPaid,
      entryOriginalFee: entryOriginal,
      isTeamDiscount,
      legacyDiscount,
      partnerVendor: appliedPartnerVendor,          // 特約廠商優惠（櫃檯已確認證件；與 QR 入場同欄位，供報表）
      partnerGymMember: appliedPartnerGymMember,    // 友館隊員優惠
      partnerGymName: appliedPartnerGymMember ? ((await require('../services/checkin/pricing').getPartnerGymMemberConfig().catch(() => ({ gyms: [] }))).gyms.find(g => g.id === req.body.partnerGymId)?.name || null) : null,   // 櫃檯選的友館（後端以清單驗證 id）
      fallTestWarning: gate.fallTestWarning || null, // 小蜘蛛人正式學員未過墜測/未簽同意書仍放行入場（稽核留痕）
      rentShoes: !!rentShoes,
      shoesPrice: rentShoes ? shoesPrice : 0,
      rentChalk: !!rentChalk,
      chalkPrice: rentChalk ? chalkPrice : 0,
      checkedInAt: new Date(),
      status: 'checked_in',
      isCancelled: false,
      source: 'phone',
      paymentStatus: req.body.deferPayment ? 'pending' : 'confirmed',
      ...(childName ? { childName, parentMemberId } : {}),
    };

    const docRef = await db.collection('checkIns').add(checkInData);

    // 墜落測驗遞延（電話入場路徑；失敗不阻斷入場）
    try { await checkinService.tryExtendFallTest(memberId, docRef.id); } catch (e) {}

    // 入場連動：今日有已報名課程場次 → 自動標記出席（present；不覆蓋員工已標；不阻斷入場）
    // memberId 為實際入場者（子女入場時已是子女 id，非家長）
    await require('../services/courseService').markTodayCourseAttendanceOnEntry({ memberId, gymId, staffId: req.staff.id });

    if (totalAmount > 0 && !req.body.deferPayment) {
      const { recordTransaction } = require('../utils/revenueLedger');
      const txn = await recordTransaction(db, {
        gymId, type: 'checkin',
        totalAmount,
        paymentMethod: effectivePayment,
        memberId, memberName,
        relatedId: docRef.id,
        entryFee: amountPaid,
        shoesPrice: rentShoes ? shoesPrice : 0,
        chalkPrice: rentChalk ? chalkPrice : 0,
        staffId: req.staff.id,
        staffName: req.staff.name,
      });
      await docRef.update({ transactionId: txn.id });
    }

    res.json({
      message: '入場成功',
      checkIn: { id: docRef.id, ...checkInData },
      ...(needsPromotion ? { needsPromotion: true, promotionChildId: memberId, promotionMessage: `${member.name} 已滿18歲，建議升級為正式會員（獨立手機/Email登入）` } : {}),
    });
  } catch (e) {
    console.error(e);
    res.status(500).json({ message: '入場失敗', error: e.message });
  }
});

module.exports = router;
