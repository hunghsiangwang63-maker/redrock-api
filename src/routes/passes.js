/**
 * 定期票 + 單次入場券路由
 */
const { taiwanToday } = require('../utils/taiwanDate');
const express = require('express');
const router = express.Router();
const { body, validationResult } = require('express-validator');
const { authenticate, authenticateAny, checkPermission, requireManagerOrStation, requireManager, auditLog } = require('../middleware/auth');
const { getDb, COLLECTIONS } = require('../config/firebase');
const { v4: uuidv4 } = require('uuid');
const dayjs = require('dayjs');
const memberService = require('../services/memberService');
const { isChild } = require('../utils/age');
const { isManagerRole } = require('../utils/roles');
// 員工端新增定期票可選的收款方式（贈送不算收款方式，另以 isGift 表示）
const PASS_PAYMENT_METHODS = ['cash', 'transfer', 'linepay', 'jkopay', 'taiwanpay'];

// 由票種效期算到期日：優先「月數」（一個月一個月算，7/6→10/6；月底自動夾到當月最後一天，
// 例 1/31＋1月→2/28），未設月數則沿用「天數」（曆日）。
function computePassEndDate(startDate, passType) {
  const start = dayjs(startDate);
  if (passType && passType.durationMonths) {
    return start.add(passType.durationMonths, 'month').format('YYYY-MM-DD');
  }
  return start.add((passType && passType.durationDays) || 0, 'day').format('YYYY-MM-DD');
}

// 定期票排序：效期短→長；「算次數（回數票，credits 非 null）」一律排在「算時間」之後。
// 效期以天數估比：月數 × 30 vs 天數；同組再依效期、次數。就地排序（mutates）。
const passDurationDays = (t) => (t && t.durationMonths) ? t.durationMonths * 30 : ((t && t.durationDays) || 0);
function sortPassTypes(types) {
  return types.sort((a, b) => {
    const ca = (a.credits != null) ? 1 : 0;
    const cb = (b.credits != null) ? 1 : 0;
    if (ca !== cb) return ca - cb;                          // 算次數的排後面
    const da = passDurationDays(a), db = passDurationDays(b);
    if (da !== db) return da - db;                          // 效期短→長
    return (a.credits || 0) - (b.credits || 0);             // 同效期再依次數少→多
  });
}

// 續約折扣：支援百分比(percent，例 value=10＝折10%→×0.9)或固定折抵金額(amount，例 value=800→原價−800)。
// 無設定/值<=0 → 回 null（續約以原價計）。
function normalizeRenewalDiscount(rd) {
  if (!rd || !['percent', 'amount'].includes(rd.mode)) return null;
  const value = Number(rd.value) || 0;
  if (value <= 0) return null;
  return { mode: rd.mode, value: rd.mode === 'percent' ? Math.min(100, value) : value };
}
const { validateWithMessage: validate } = require('../middleware/validate');

// ════════════════════════════════════════════════════════════════
// 定期票
// ════════════════════════════════════════════════════════════════

router.get('/types', authenticate, async (req, res) => {
  try {
    const db = getDb();
    const isSuper = req.staff.role === 'super_admin';
    const gymId = isSuper ? req.query.gymId : req.staff.gymId;
    // 管理頁需含停用票種（供啟用/刪除）；一般（會員可購/挑選）維持只回啟用中
    const includeInactive = req.query.includeInactive === '1' || req.query.includeInactive === 'true';
    const snapshot = includeInactive
      ? await db.collection(COLLECTIONS.PASS_TYPES).get()
      : await db.collection(COLLECTIONS.PASS_TYPES).where('isActive', '==', true).get();
    let types = snapshot.docs.map(d => ({ id: d.id, ...d.data() }));
    // super_admin 選「全館」（未帶 gymId）→ 回全部；否則只留 全館通用 + 該館單館票種
    if (!(isSuper && !gymId)) {
      types = types.filter(t => !t.gymId || t.gymId === gymId);
    }
    sortPassTypes(types);
    res.json({ passTypes: types });
  } catch (err) {
    res.status(500).json({ error: 'SERVER_ERROR', message: err.message });
  }
});

router.post('/types',
  authenticate, checkPermission('pass_types.manage'), auditLog('pass_type.create'),
  [
    body('name').notEmpty(),
    body('scope').isIn(['single', 'shared']),
    body('price').isNumeric(),
    body('durationDays').optional({ checkFalsy: true }).isInt({ min: 1 }),
    body('durationMonths').optional({ checkFalsy: true }).isInt({ min: 1 }),
  ],
  validate,
  async (req, res) => {
    try {
      const db = getDb();
      const typeId = uuidv4();
      const now = new Date();
      if (req.body.scope === 'single' && !req.body.targetGymId && !req.staff.gymId) {
        return res.status(400).json({ error: 'MISSING_TARGET_GYM', message: '請選擇票種適用的場館' });
      }
      // 效期：月數或天數擇一（月數優先），至少要有一個
      if (!req.body.durationMonths && !req.body.durationDays) {
        return res.status(400).json({ error: 'MISSING_DURATION', message: '請設定效期（月數或天數擇一）' });
      }
      // 館別隔離：非 super_admin 不可為其他館建立單館票種
      if (req.body.scope === 'single' && req.body.targetGymId && req.body.targetGymId !== req.staff.gymId && req.staff.role !== 'super_admin') {
        return res.status(403).json({ error: 'CROSS_GYM_FORBIDDEN', message: '不可為其他館別建立票種' });
      }
      const resolvedGymId = req.body.scope === 'single' ? (req.body.targetGymId || req.staff.gymId) : null;
      const passType = {
        id: typeId,
        gymId: resolvedGymId,
        name: req.body.name,
        scope: req.body.scope,
        targetGymId: resolvedGymId,
        price: parseInt(req.body.price),
        durationDays: req.body.durationDays ? parseInt(req.body.durationDays) : null,
        durationMonths: req.body.durationMonths ? parseInt(req.body.durationMonths) : null,
        credits: req.body.credits ? parseInt(req.body.credits) : null,
        // 分期規則（此票種可分期）：購買時會員可選一次付清或分期
        installment: (req.body.installment && req.body.installment.enabled)
          ? { enabled: true, periods: (req.body.installment.periods || []).map(p => ({ percent: Number(p.percent) || 0, dueOffsetDays: Number(p.dueOffsetDays) || 0 })) }
          : { enabled: false, periods: [] },
        renewalDiscount: normalizeRenewalDiscount(req.body.renewalDiscount), // 續約折扣（percent/amount 或 null）
        isActive: true,
        createdAt: now, updatedAt: now,
      };
      await db.collection(COLLECTIONS.PASS_TYPES).doc(typeId).set(passType);
      res.status(201).json({ passType, message: '票種建立成功' });
    } catch (err) {
      res.status(500).json({ error: 'SERVER_ERROR', message: err.message });
    }
  }
);

// ── PUT /passes/types/:id - 修改票種 ──────────────────────────────
router.put('/types/:id',
  authenticate, checkPermission('pass_types.manage'), auditLog('pass_type.update'),
  [
    body('name').optional().notEmpty(),
    body('price').optional().isNumeric(),
    body('durationDays').optional({ checkFalsy: true }).isInt({ min: 1 }),
    body('durationMonths').optional({ checkFalsy: true }).isInt({ min: 1 }),
  ],
  validate,
  async (req, res) => {
    try {
      const db = getDb();
      const ref = db.collection(COLLECTIONS.PASS_TYPES).doc(req.params.id);
      const doc = await ref.get();
      if (!doc.exists) return res.status(404).json({ error: 'NOT_FOUND', message: '找不到此票種' });

      // durationMonths / durationDays 可傳空清除（切回另一種效期計法）；數字則存數字
      const allowed = ['name', 'price', 'durationDays', 'durationMonths', 'credits'];
      const updates = {};
      allowed.forEach(f => {
        if (req.body[f] === undefined) return;
        if (f === 'name') { updates[f] = req.body[f]; return; }
        const n = parseInt(req.body[f]);
        updates[f] = Number.isNaN(n) ? null : n;
      });
      if (req.body.installment !== undefined) {
        const inst = req.body.installment;
        updates.installment = (inst && inst.enabled)
          ? { enabled: true, periods: (inst.periods || []).map(p => ({ percent: Number(p.percent) || 0, dueOffsetDays: Number(p.dueOffsetDays) || 0 })) }
          : { enabled: false, periods: [] };
      }
      if (req.body.renewalDiscount !== undefined) updates.renewalDiscount = normalizeRenewalDiscount(req.body.renewalDiscount);
      // 停用/啟用（isActive）：停用後會員購買/挑選清單看不到，可再啟用；不影響既有已購買的定期票
      if (req.body.isActive !== undefined) {
        updates.isActive = !!req.body.isActive;
        if (updates.isActive) { updates.deactivatedAt = null; updates.deactivatedBy = null; }
        else { updates.deactivatedAt = new Date(); updates.deactivatedBy = req.staff.id; }
      }
      updates.updatedAt = new Date();

      await ref.update(updates);
      res.json({ message: req.body.isActive === false ? '票種已停用' : req.body.isActive === true ? '票種已啟用' : '票種已更新' });
    } catch (err) {
      res.status(500).json({ error: 'SERVER_ERROR', message: err.message });
    }
  }
);

// ── DELETE /passes/types/:id - 永久刪除票種（硬刪除）──
// 安全防護：仍有會員持有此票種的「有效」定期票時擋下，避免刪掉票種後續約/報表對不到（改用停用）。
router.delete('/types/:id',
  authenticate, checkPermission('pass_types.manage'), auditLog('pass_type.delete'),
  async (req, res) => {
    try {
      const db = getDb();
      const ref = db.collection(COLLECTIONS.PASS_TYPES).doc(req.params.id);
      const doc = await ref.get();
      if (!doc.exists) return res.status(404).json({ error: 'NOT_FOUND', message: '找不到此票種' });

      const activeSnap = await db.collection(COLLECTIONS.MEMBER_PASSES)
        .where('passTypeId', '==', req.params.id)
        .where('status', '==', 'active')
        .get();
      if (!activeSnap.empty) {
        return res.status(409).json({
          error: 'PASS_TYPE_IN_USE',
          message: `尚有 ${activeSnap.size} 位會員持有此票種的有效定期票，無法刪除。請改用「停用」（會員即看不到、既有票不受影響）。`,
        });
      }
      await ref.delete();
      res.json({ message: '票種已刪除' });
    } catch (err) {
      res.status(500).json({ error: 'SERVER_ERROR', message: err.message });
    }
  }
);

router.get('/member/:memberId', authenticateAny, async (req, res) => {
  try {
    const db = getDb();
    const snapshot = await db.collection(COLLECTIONS.MEMBER_PASSES)
      .where('memberId', '==', req.params.memberId)
      .orderBy('createdAt', 'desc').get();
    // 顯示補償後到期日（臨時休館延長、公休不補）；保留 baseEndDate 供參考
    const withEff = await require('../services/passExpiryService').attachEffectiveEndDates(
      snapshot.docs.map(d => ({ id: d.id, ...d.data() }))
    );
    // 續約資訊（到期前 14 天內才有值）——供會員端「我的票券」顯示線上續約入口/折後價，
    // 與入場時的續約提示（checkin/verify.js）共用同一套權威計算，不重複維護一份。
    const { getRenewalInfo } = require('../services/checkin/eligibility');
    const passes = await Promise.all(withEff.map(async p => {
      const renewalInfo = p.status === 'active' ? await getRenewalInfo(p) : null;
      return { ...p, baseEndDate: p.endDate, endDate: p.effectiveEndDate || p.endDate, renewalInfo };
    }));
    res.json({ passes });
  } catch (err) {
    res.status(500).json({ error: 'SERVER_ERROR', message: err.message });
  }
});

// ── 定期票「在家線上續約」開立發票（手動記帳版；館別未開真列印時使用，比照 /members/course-invoices、
// /checkin/:id/invoices 同一套 invoiceService+invoiceRecords 慣例——真列印版另走通用 routes/invoices.js
// 的 invoices 集合，兩邊各自獨立，見 invoiceService.js 檔頭說明）。
// sourceType:'pass_renewal'，refId 用「這次續約付款」的 payments 文件 id（非 passId）——同一張票日後
// 可能再續約多次，用 paymentId 才不會讓上一次續約的已開發票擋住下一次續約的開票（見
// paymentService.js orderResolvers/orderHandlers.pass_renewal、routes/invoices.js print-record 同款理由）。
router.get('/renewal-invoice/:paymentId', authenticate, async (req, res) => {
  try {
    const db = getDb();
    const snap = await db.collection('invoiceRecords')
      .where('sourceType', '==', 'pass_renewal').where('refId', '==', req.params.paymentId).get();
    const invoices = snap.docs.map(d => ({ id: d.id, ...d.data() }))
      .sort((a, b) => (b.issuedAt?._seconds || 0) - (a.issuedAt?._seconds || 0));
    res.json({ invoices });
  } catch (err) { res.status(500).json({ error: 'SERVER_ERROR', message: err.message }); }
});

router.post('/renewal-invoice/:paymentId', authenticate, requireManagerOrStation, async (req, res) => {
  try {
    const db = getDb();
    const paymentId = req.params.paymentId;
    const payDoc = await db.collection('payments').doc(paymentId).get();
    if (!payDoc.exists) return res.status(404).json({ error: 'PAYMENT_NOT_FOUND', message: '找不到此筆續約付款紀錄' });
    const pay = payDoc.data();
    const passId = pay.orderRef?.passId || null;
    const { itemName, amount, taxId, note, issuedAt, track, number } = req.body;
    const invoiceService = require('../services/invoiceService');
    const record = await invoiceService.createInvoice(db, {
      sourceType: 'pass_renewal', refId: paymentId, memberId: pay.memberId, memberName: pay.memberName,
      itemName: itemName || '定期票續約', amount, taxId, note, gymId: pay.gymId, issuedAt, track, number,
      staffId: req.staff.id, staffName: req.staff.name || '',
      meta: { passId },
      // 續約款已在付款成功當下由 paymentService.handleCallback 記為電子支付（jkopay 等）收入，
      // 非現金——不能再讓 createInvoice 預設的「+發票開立」加減項把同一筆錢算進今日現金一次。
      skipCashAdjustment: true,
    });
    if (passId) {
      try {
        await db.collection('memberPasses').doc(passId).update({
          'lastOnlineRenewal.invoicePending': false, 'lastOnlineRenewal.invoicedAt': new Date(),
        });
      } catch (e) { console.error('[定期票續約手動開票後清除待開票旗標失敗]', e.message); }
    }
    res.json({ success: true, invoice: record });
  } catch (err) {
    const map = { INVALID_AMOUNT: 400, MISSING_FIELDS: 400, ALREADY_INVOICED: 400, INVALID_TRACK: 400, INVALID_NUMBER: 400, INVALID_TAX_ID: 400 };
    if (err.code && map[err.code]) return res.status(map[err.code]).json({ error: err.code, message: err.message });
    res.status(500).json({ error: 'SERVER_ERROR', message: err.message });
  }
});

router.post('/renewal-invoice/:id/void', authenticate, requireManagerOrStation, async (req, res) => {
  try {
    const db = getDb();
    const invoiceService = require('../services/invoiceService');
    // ⚠️ createInvoice 的 meta 參數是直接 spread 進記錄頂層（見 invoiceService.js `...(meta || {})`），
    // 不是巢狀的 record.meta.passId——建立時傳 meta:{passId} 實際存成 record.passId（頂層），
    // 這裡要讀對地方，否則 passId 恆 undefined、下面的 invoicePending 恢復永遠不會執行。
    const recDoc = await db.collection('invoiceRecords').doc(req.params.id).get();
    const passId = recDoc.exists ? recDoc.data().passId || null : null;
    await invoiceService.voidInvoice(db, req.params.id, req.staff.id, req.staff.name, req.body.voidReason, { skipCashAdjustment: true });
    // 作廢代表這張紙本其實沒開成——恢復 invoicePending 讓下次入場再次提示補開，避免真的漏開。
    if (passId) {
      try { await db.collection('memberPasses').doc(passId).update({ 'lastOnlineRenewal.invoicePending': true }); }
      catch (e) { console.error('[定期票續約手動發票作廢後恢復待開票旗標失敗]', e.message); }
    }
    res.json({ success: true });
  } catch (err) {
    const map = { NOT_FOUND: 404, ALREADY_VOIDED: 400 };
    if (err.code && map[err.code]) return res.status(map[err.code]).json({ error: err.code, message: err.message });
    res.status(500).json({ error: 'SERVER_ERROR', message: err.message });
  }
});

// 新增定期票給會員 = Group B：僅管理員（gym_manager / super_admin）
router.post('/',
  authenticate, requireManager, auditLog('pass.create'),
  [
    body('memberId').notEmpty(),
    body('passTypeId').notEmpty(),
    body('startDate').isDate(),
    body('isGift').optional({ nullable: true }).isBoolean(),
    body('giftReason').optional({ nullable: true }).isString().isLength({ max: 200 }),
    body('paymentMethod').optional({ nullable: true, checkFalsy: true }).isIn(PASS_PAYMENT_METHODS).withMessage('收款方式不正確'),
  ],
  validate,
  async (req, res) => {
    try {
      const db = getDb();
      const isGift = req.body.isGift === true || req.body.isGift === 'true';
      // 贈送限管理員／館長（requireManager 已擋；這裡明確再驗一次，避免日後放寬 requireManager 時連帶放行贈送）
      if (isGift && !isManagerRole(req.staff?.role)) {
        return res.status(403).json({ error: 'GIFT_MANAGER_REQUIRED', message: '贈送定期票僅限管理員或館長' });
      }
      const giftReason = String(req.body.giftReason || '').trim();
      if (isGift && !giftReason) return res.status(400).json({ error: 'GIFT_REASON_REQUIRED', message: '請填寫贈送原因' });
      // 場館（營收與票的歸屬）：帳號有館別就用該館；管理員（無館別）必須指定，否則營收會掛在「無場館」，哪一館結帳都看不到
      let gymId = req.staff.gymId || null;
      if (!gymId) {
        const wantGym = String(req.body.gymId || '').trim();
        if (!wantGym) return res.status(400).json({ error: 'GYM_REQUIRED', message: '請選擇定期票所屬場館（新竹館／士林館）' });
        const gymDoc = await db.collection(COLLECTIONS.GYMS).doc(wantGym).get();
        if (!gymDoc.exists) return res.status(400).json({ error: 'INVALID_GYM', message: '找不到指定的場館' });
        gymId = wantGym;
      }
      // 後端權威：未滿 13 歲（兒童）不可購買定期票（用出生日期判定，不受 VIP/隊員 memberType 影響）
      const _buyer = await memberService.getMember(req.body.memberId).catch(() => null);
      if (isChild(_buyer)) return res.status(400).json({ code: 'CHILD_NO_PASS', message: '未滿 13 歲無法購買定期票' });
      const passTypeDoc = await db.collection(COLLECTIONS.PASS_TYPES).doc(req.body.passTypeId).get();
      if (!passTypeDoc.exists) return res.status(404).json({ error: 'PASS_TYPE_NOT_FOUND' });
      const passType = passTypeDoc.data();
      // 有效隊員購買定期票 9 折（後端權威，依買者身份）
      const { isActiveTeamMember, TEAM_DISCOUNT_MIN_AMOUNT } = require('../services/teamMemberService');
      const _isTeamBuyer = _buyer && isActiveTeamMember(_buyer);
      const listSalePrice = (_isTeamBuyer && (passType.price || 0) >= TEAM_DISCOUNT_MIN_AMOUNT)
        ? Math.round(passType.price * 0.9) : (passType.price || 0);
      // 贈送＝不收款、不記營收、不分期
      const salePrice = isGift ? 0 : listSalePrice;
      // 要收款（有金額、非贈送、非線上付款回呼）一定要明確選收款方式——不再預設現金：
      // 過去畫面沒顯示付款方式、背後卻默默當現金記營收（2026-10-25 朱智萩案例）
      if (salePrice > 0 && !req.body.deferPayment && !req.body.paymentMethod) {
        return res.status(400).json({ error: 'PAYMENT_METHOD_REQUIRED', message: '請選擇收款方式（現金／轉帳…），或改選「贈送」' });
      }
      const passId = uuidv4();
      const now = new Date();
      const endDate = computePassEndDate(req.body.startDate, passType);
      const userNotes = String(req.body.notes || '').trim();
      const pass = {
        id: passId, memberId: req.body.memberId,
        gymId, passTypeId: req.body.passTypeId,
        passTypeName: passType.name, scope: passType.scope,
        targetGymId: passType.targetGymId,
        startDate: req.body.startDate, endDate,
        credits: passType.credits, originalCredits: passType.credits,
        status: 'active', paymentId: req.body.paymentId || null,
        paymentStatus: req.body.deferPayment ? 'pending' : 'confirmed',
        soldByStaffId: req.staff.id,
        notes: isGift ? [`館方贈送：${giftReason}`, userNotes].filter(Boolean).join('｜') : userNotes,
        ...(isGift ? { isGift: true, giftReason, giftedBy: req.staff.id, giftedByName: req.staff.name || '', giftedAt: now } : {}),
        createdAt: now, updatedAt: now,
      };
      await db.collection(COLLECTIONS.MEMBER_PASSES).doc(passId).set(pass);

      // 分期：票種有開分期規則且會員選「分期」→ 建立分期計畫（各期收款日即時認列），第一期簽約當下收
      const usePassInstallment = passType.installment?.enabled && req.body.paymentPlan === 'installment' && !req.body.deferPayment;
      let passPlan = null;
      if (salePrice > 0 && usePassInstallment) {
        const installmentService = require('../services/installmentService');
        const today = taiwanToday();
        const periods = installmentService.buildPeriodsFromConfig(passType.installment, salePrice, today);
        if (periods) {
          passPlan = await installmentService.createInstallmentPlan({
            memberId: req.body.memberId, memberName: req.body.memberName || _buyer?.name || '',
            gymId, relatedType: 'pass', relatedId: passId, itemName: passType.name,
            recognitionDate: null, installments: periods,
            firstPaymentMethod: req.body.paymentMethod, staffId: req.staff.id, staffName: req.staff.name,
          });
        }
      }
      // 記錄交易（一次付清；分期改由計畫逐期記帳，此處略過；deferPayment 由付款 callback 記；贈送不記）
      if (salePrice > 0 && !req.body.deferPayment && !passPlan) {
        const { recordTransaction } = require('../utils/revenueLedger');
        await recordTransaction(db, {
          gymId,
          type: 'pass',
          totalAmount: salePrice,
          paymentMethod: req.body.paymentMethod,
          memberId: req.body.memberId,
          memberName: req.body.memberName || _buyer?.name || '',
          relatedId: passId,
          notes: `定期票購買：${passType.name}${_isTeamBuyer && salePrice < (passType.price||0) ? '（隊員9折）' : ''}`,
          staffId: req.staff.id,
          staffName: req.staff.name,
        });
      }

      // 贈送：寫入異動歷史（員工端「編輯定期票」視窗可見）＋寄通知信給會員（失敗不影響票已建立，結果回傳給前端顯示）
      let giftNotice = null;
      if (isGift) {
        try {
          await require('../services/passAdjustmentService').logAdjustment({
            passId, type: 'gift', beforeData: null,
            afterData: { passTypeName: passType.name, startDate: req.body.startDate, endDate, gymId },
            reason: giftReason, operatorId: req.staff.id, operatorName: req.staff.name || '', operatorType: 'staff',
          });
        } catch (e) { console.error('贈送定期票異動紀錄寫入失敗（票已建立）:', e.message); }
        try {
          if (!_buyer?.email) giftNotice = 'no_email';
          else {
            const r = await require('../services/emailService').sendPassGiftNotice({
              email: _buyer.email, memberName: _buyer.name || '', passTypeName: passType.name, scope: passType.scope,
              targetGymId: passType.targetGymId, gymId, startDate: req.body.startDate, endDate, credits: passType.credits,
            });
            giftNotice = r && r.success ? 'sent' : (r && r.skipped ? 'skipped' : 'failed');
            if (giftNotice === 'sent') await db.collection(COLLECTIONS.MEMBER_PASSES).doc(passId).update({ giftNoticeSentAt: new Date() });
          }
        } catch (e) { console.error('贈送定期票通知信失敗（票已建立）:', e.message); giftNotice = 'failed'; }
      }

      // 定期票 × 課程免費期間重疊補償（買票方向；買者已是課程學員 → 新票期間重疊即延長，冪等不阻斷）
      try { await require('../services/passOverlapService').applyCourseOverlapForMember(req.body.memberId); }
      catch (e) { console.error('課程重疊補償失敗（票已建立）:', e.message); }

      res.status(201).json({ pass, installmentPlan: passPlan, giftNotice, message: isGift ? '定期票已贈送' : '定期票建立成功' });
    } catch (err) {
      res.status(500).json({ error: 'SERVER_ERROR', message: err.message });
    }
  }
);

router.put('/:id',
  authenticate, checkPermission('passes.update'), auditLog('pass.update'),
  async (req, res) => {
    try {
      const db = getDb();
      const allowedFields = ['endDate', 'credits', 'status', 'notes'];
      const updates = {};
      allowedFields.forEach(f => { if (req.body[f] !== undefined) updates[f] = req.body[f]; });
      updates.updatedAt = new Date();
      if (req.body.renew && req.body.passTypeId) {
        const passTypeDoc = await db.collection(COLLECTIONS.PASS_TYPES).doc(req.body.passTypeId).get();
        if (passTypeDoc.exists) {
          const passDoc = await db.collection(COLLECTIONS.MEMBER_PASSES).doc(req.params.id).get();
          if (!passDoc.exists) return res.status(404).json({ error: 'PASS_NOT_FOUND', message: '找不到此定期票' });
          const passData = passDoc.data();
          const passType = passTypeDoc.data();
          const currentEnd = passData.endDate;
          const baseDate = dayjs(currentEnd).isAfter(dayjs()) ? currentEnd : dayjs().format('YYYY-MM-DD');
          updates.endDate = computePassEndDate(baseDate, passType);
          updates.status = 'active';
          if (passType.credits) {
            updates.credits = passType.credits;
            updates.originalCredits = passType.credits;
          }
          if (passType.price > 0) {
            const { recordTransaction } = require('../utils/revenueLedger');
            await recordTransaction(db, {
              gymId: passData.gymId || req.staff.gymId,
              type: 'pass',
              totalAmount: passType.price,
              paymentMethod: req.body.paymentMethod || 'cash',
              memberId: passData.memberId,
              memberName: req.body.memberName || '',
              relatedId: req.params.id,
              notes: `定期票續約：${passType.name}`,
              staffId: req.staff.id,
              staffName: req.staff.name,
            });
          }
        }
      }
      await db.collection(COLLECTIONS.MEMBER_PASSES).doc(req.params.id).update(updates);
      res.json({ message: '定期票更新成功', updates });
    } catch (err) {
      res.status(500).json({ error: 'SERVER_ERROR', message: err.message });
    }
  }
);

router.delete('/:id',
  authenticate, checkPermission('passes.delete'), auditLog('pass.delete'),
  async (req, res) => {
    try {
      const db = getDb();
      await db.collection(COLLECTIONS.MEMBER_PASSES).doc(req.params.id).update({
        status: 'cancelled', updatedAt: new Date(),
      });
      res.json({ message: '定期票已取消' });
    } catch (err) {
      res.status(500).json({ error: 'SERVER_ERROR', message: err.message });
    }
  }
);

// ════════════════════════════════════════════════════════════════
// 單次入場券（含審核流程）
// ════════════════════════════════════════════════════════════════

// ── GET /passes/single-entry/member/:memberId ────────────────────
router.get('/single-entry/member/:memberId',
  authenticateAny,
  async (req, res) => {
    try {
      const db = getDb();
      const snap = await db.collection(COLLECTIONS.SINGLE_ENTRY_TICKETS)
        .where('memberId', '==', req.params.memberId)
        .orderBy('createdAt', 'desc').get();
      res.json({ tickets: snap.docs.map(d => ({ id: d.id, ...d.data() })) });
    } catch (err) {
      res.status(500).json({ error: 'SERVER_ERROR', message: err.message });
    }
  }
);

// ── GET /passes/single-entry/pending - 待審核清單 ────────────────
router.get('/single-entry/pending',
  authenticate, checkPermission('passes.approve'),
  async (req, res) => {
    try {
      const db = getDb();
      const gymId = req.staff.role === 'super_admin' ? req.query.gymId : req.staff.gymId;
      let query = db.collection(COLLECTIONS.SINGLE_ENTRY_TICKETS)
        .where('status', '==', 'pending_approval');
      if (gymId) query = query.where('gymId', '==', gymId);
      const snap = await query.orderBy('createdAt', 'desc').get();
      res.json({ tickets: snap.docs.map(d => ({ id: d.id, ...d.data() })), count: snap.size });
    } catch (err) {
      res.status(500).json({ error: 'SERVER_ERROR', message: err.message });
    }
  }
);

// ── POST /passes/single-entry - 發放單次入場券（需審核，可一次發放多張）──
// Group A：館別電腦(值班)或管理員；發放後為 pending_approval，管理員審核才生效（已有通知）
// quantity 1~12：>1 張時共用 batchId，通知與待辦審核合併為一筆（避免灌爆待辦清單）
router.post('/single-entry',
  authenticate, requireManagerOrStation,
  [
    body('memberId').notEmpty().withMessage('請指定會員'),
    body('notes').trim().notEmpty().withMessage('請填寫備註說明（發放原因）'),
    body('quantity').optional().isInt({ min: 1, max: 12 }).withMessage('數量須為 1~12 張'),
  ],
  validate,
  async (req, res) => {
    try {
      const db = getDb();
      const { notifySingleEntryTicketApproval } = require('../services/notificationService');
      const memberService = require('../services/memberService');

      const member = await memberService.getMember(req.body.memberId);
      const quantity = Number(req.body.quantity) || 1;
      const batchId = quantity > 1 ? uuidv4() : null;
      const now = new Date();
      const issuedAt = dayjs().format('YYYY-MM-DD');
      const expiresAt = dayjs().add(1, 'year').format('YYYY-MM-DD');
      const approvalDeadline = dayjs().add(24, 'hour').toDate();

      // 發放單次入場券為館方招待/贈券性質，不收款——不記金額、不記付款方式、不記營收交易
      // （原本預設 amount:200/paymentMethod:cash 並記帳，但前端從未讓店員填金額，等於每次發放都
      // 憑空多記一筆NT$200現金收入；發放本身無實際收款，用票入場當下也走「單次入場券（免費）」。）
      const batch = db.batch();
      const tickets = [];
      for (let i = 0; i < quantity; i++) {
        const ticketId = uuidv4();
        const ticket = {
          id: ticketId,
          memberId: req.body.memberId,
          memberName: member.name,
          originalMemberId: req.body.memberId,
          gymId: req.staff.gymId,
          batchId, batchTotal: quantity,
          issuedAt, expiresAt,
          status: 'pending_approval',      // 待審核，不可使用
          approvalDeadline,                 // 24小時後自動取消
          approvedAt: null,
          approvedBy: null,
          cancelledAt: null,
          cancelledBy: null,
          cancelReason: null,
          transferHistory: [],
          usedAt: null,
          usedCheckInId: null,
          soldByStaffId: req.staff.id,
          soldByStaffName: req.staff.name,
          notes: req.body.notes || '',
          createdAt: now, updatedAt: now,
        };
        batch.set(db.collection(COLLECTIONS.SINGLE_ENTRY_TICKETS).doc(ticketId), ticket);
        tickets.push(ticket);
      }
      await batch.commit();

      // 發送審核通知給 gym_manager 和 super_admin（多張時只發一則）
      await notifySingleEntryTicketApproval({
        ticketId: tickets[0].id,
        batchId,
        quantity,
        memberName: member.name,
        gymId: req.staff.gymId,
        issuedByStaffName: req.staff.name,
        notes: req.body.notes || '',
      });

      res.status(201).json({
        tickets,
        ticket: tickets[0],
        message: quantity > 1
          ? `已發放 ${quantity} 張單次入場券，等待館長或管理員審核（24小時內）`
          : '單次入場券已發放，等待館長或管理員審核（24小時內）',
      });
    } catch (err) {
      if (err.code === 'MEMBER_NOT_FOUND') return res.status(404).json(err);
      res.status(500).json({ error: 'SERVER_ERROR', message: err.message });
    }
  }
);

// ── POST /passes/single-entry/:id/approve - 審核通過 ────────────
router.post('/single-entry/:id/approve',
  authenticate, checkPermission('passes.approve'),
  async (req, res) => {
    try {
      const db = getDb();
      const ticketRef = db.collection(COLLECTIONS.SINGLE_ENTRY_TICKETS).doc(req.params.id);
      const ticketDoc = await ticketRef.get();

      if (!ticketDoc.exists) return res.status(404).json({ error: 'TICKET_NOT_FOUND' });
      const ticket = ticketDoc.data();

      if (ticket.status !== 'pending_approval') {
        return res.status(400).json({ error: 'INVALID_STATUS', message: `目前狀態為 ${ticket.status}，無法審核` });
      }

      // 檢查是否已超過 24 小時
      if (dayjs().isAfter(dayjs(ticket.approvalDeadline.toDate()))) {
        await ticketRef.update({ status: 'cancelled', cancelReason: 'approval_timeout', updatedAt: new Date() });
        return res.status(400).json({ error: 'APPROVAL_TIMEOUT', message: '已超過24小時審核期限，入場券已自動取消' });
      }

      const now = new Date();
      await ticketRef.update({
        status: 'active',
        approvedAt: now,
        approvedBy: req.staff.id,
        approvedByName: req.staff.name,
        updatedAt: now,
      });

      // 通知發放人員
      const { createNotification } = require('../services/notificationService');
      await createNotification({
        gymId: ticket.gymId,
        targetStaffId: ticket.soldByStaffId,
        type: 'single_entry_ticket_approved',
        title: '單次入場券審核通過',
        body: `${req.staff.name} 已審核通過 ${ticket.memberName} 的單次入場券。`,
        referenceId: ticket.id,
        referenceType: 'singleEntryTicket',
      });

      res.json({ message: '審核通過，入場券已啟用', ticketId: req.params.id });
    } catch (err) {
      res.status(500).json({ error: 'SERVER_ERROR', message: err.message });
    }
  }
);

// ── POST /passes/single-entry/:id/reject - 審核拒絕 ─────────────
router.post('/single-entry/:id/reject',
  authenticate, checkPermission('passes.approve'),
  [body('reason').notEmpty().withMessage('請填寫拒絕原因')],
  validate,
  async (req, res) => {
    try {
      const db = getDb();
      const ticketRef = db.collection(COLLECTIONS.SINGLE_ENTRY_TICKETS).doc(req.params.id);
      const ticketDoc = await ticketRef.get();

      if (!ticketDoc.exists) return res.status(404).json({ error: 'TICKET_NOT_FOUND' });
      const ticket = ticketDoc.data();

      if (ticket.status !== 'pending_approval') {
        return res.status(400).json({ error: 'INVALID_STATUS', message: `目前狀態為 ${ticket.status}，無法拒絕` });
      }

      const now = new Date();
      await ticketRef.update({
        status: 'cancelled',
        cancelledAt: now,
        cancelledBy: req.staff.id,
        cancelReason: req.body.reason,
        updatedAt: now,
      });

      // 退回交易紀錄（發放時已收款，拒絕後需退款）
      if (ticket.amount > 0) {
        const { recordTransaction } = require('../utils/revenueLedger');
        await recordTransaction(db, {
          gymId: ticket.gymId,
          type: 'refund',
          totalAmount: -ticket.amount,
          paymentMethod: ticket.paymentMethod || 'cash',
          memberId: ticket.memberId,
          memberName: ticket.memberName,
          relatedId: ticket.id,
          notes: `單次入場券審核拒絕退款：${req.body.reason}`,
          staffId: req.staff.id,
          staffName: req.staff.name,
        });
      }

      // 通知發放人員
      const { createNotification } = require('../services/notificationService');
      await createNotification({
        gymId: ticket.gymId,
        targetStaffId: ticket.soldByStaffId,
        type: 'single_entry_ticket_rejected',
        title: '單次入場券審核未通過',
        body: `${req.staff.name} 拒絕了 ${ticket.memberName} 的單次入場券。原因：${req.body.reason}`,
        referenceId: ticket.id,
        referenceType: 'singleEntryTicket',
      });

      res.json({ message: '已拒絕，入場券已取消', ticketId: req.params.id });
    } catch (err) {
      res.status(500).json({ error: 'SERVER_ERROR', message: err.message });
    }
  }
);

// ── POST /passes/single-entry/batch/:batchId/approve - 批次審核通過 ──
// 對應一次發放多張（quantity>1）的批次；只審核仍為 pending_approval 且未逾期的票券。
router.post('/single-entry/batch/:batchId/approve',
  authenticate, checkPermission('passes.approve'),
  async (req, res) => {
    try {
      const db = getDb();
      const snap = await db.collection(COLLECTIONS.SINGLE_ENTRY_TICKETS)
        .where('batchId', '==', req.params.batchId)
        .where('status', '==', 'pending_approval')
        .get();

      if (snap.empty) return res.status(404).json({ error: 'BATCH_NOT_FOUND', message: '找不到待審核的票券批次' });

      const now = new Date();
      const batch = db.batch();
      let approvedCount = 0, expiredCount = 0;
      let sample = null;
      snap.forEach(d => {
        const t = d.data();
        if (dayjs().isAfter(dayjs(t.approvalDeadline.toDate()))) {
          batch.update(d.ref, { status: 'cancelled', cancelReason: 'approval_timeout', updatedAt: now });
          expiredCount++;
        } else {
          batch.update(d.ref, { status: 'active', approvedAt: now, approvedBy: req.staff.id, approvedByName: req.staff.name, updatedAt: now });
          approvedCount++;
          if (!sample) sample = t;
        }
      });
      await batch.commit();

      if (approvedCount === 0) {
        return res.status(400).json({ error: 'APPROVAL_TIMEOUT', message: '已超過24小時審核期限，此批票券已自動取消' });
      }

      const { createNotification } = require('../services/notificationService');
      await createNotification({
        gymId: sample.gymId,
        targetStaffId: sample.soldByStaffId,
        type: 'single_entry_ticket_approved',
        title: '單次入場券審核通過',
        body: `${req.staff.name} 已審核通過 ${sample.memberName} 的 ${approvedCount} 張單次入場券。`,
        referenceId: req.params.batchId,
        referenceType: 'singleEntryTicketBatch',
      });

      res.json({
        message: expiredCount > 0
          ? `審核通過 ${approvedCount} 張，另有 ${expiredCount} 張已逾24小時審核期限自動取消`
          : `審核通過，${approvedCount} 張入場券已啟用`,
        approvedCount, expiredCount,
      });
    } catch (err) {
      res.status(500).json({ error: 'SERVER_ERROR', message: err.message });
    }
  }
);

// ── POST /passes/single-entry/batch/:batchId/reject - 批次拒絕 ───────
router.post('/single-entry/batch/:batchId/reject',
  authenticate, checkPermission('passes.approve'),
  [body('reason').notEmpty().withMessage('請填寫拒絕原因')],
  validate,
  async (req, res) => {
    try {
      const db = getDb();
      const snap = await db.collection(COLLECTIONS.SINGLE_ENTRY_TICKETS)
        .where('batchId', '==', req.params.batchId)
        .where('status', '==', 'pending_approval')
        .get();

      if (snap.empty) return res.status(404).json({ error: 'BATCH_NOT_FOUND', message: '找不到待審核的票券批次' });

      const now = new Date();
      const batch = db.batch();
      let sample = null;
      snap.forEach(d => {
        const t = d.data();
        if (!sample) sample = t;
        batch.update(d.ref, { status: 'cancelled', cancelledAt: now, cancelledBy: req.staff.id, cancelReason: req.body.reason, updatedAt: now });
      });
      await batch.commit();

      const { createNotification } = require('../services/notificationService');
      await createNotification({
        gymId: sample.gymId,
        targetStaffId: sample.soldByStaffId,
        type: 'single_entry_ticket_rejected',
        title: '單次入場券審核未通過',
        body: `${req.staff.name} 拒絕了 ${sample.memberName} 的 ${snap.size} 張單次入場券。原因：${req.body.reason}`,
        referenceId: req.params.batchId,
        referenceType: 'singleEntryTicketBatch',
      });

      res.json({ message: `已拒絕，${snap.size} 張入場券已取消`, rejectedCount: snap.size });
    } catch (err) {
      res.status(500).json({ error: 'SERVER_ERROR', message: err.message });
    }
  }
);

// ── POST /passes/single-entry/:id/refund - 線上付款票券真實退款 ──────
// 僅限「線上付款預購入場」（POST /payments 的 entry orderType）開出、尚未使用的票——真的呼叫
// 原付款 provider（目前僅街口 jkopay）的退款 API，把錢退回會員支付帳戶；非本流程開出的票
// （store 現場發放的贈券/櫃檯代收款票券）一律回 NOT_ONLINE_PAYMENT，不影響既有 /reject（那是
// 內部帳務沖銷，非本端點取代對象）。
router.post('/single-entry/:id/refund',
  authenticate, checkPermission('passes.approve'),
  async (req, res) => {
    try {
      const paymentService = require('../services/paymentService');
      const result = await paymentService.refundEntryTicket(req.params.id, {
        staffId: req.staff.id, staffName: req.staff.name, reason: req.body.reason || '', manual: req.body.manual === true,
      });
      res.json({ message: result.method === 'manual' ? '已標記為手動退款，票券已作廢' : '已退款，票券已作廢', ...result });
    } catch (err) {
      if (err.code === 'TICKET_NOT_FOUND' || err.code === 'PAYMENT_NOT_FOUND') return res.status(404).json(err);
      const known = ['TICKET_NOT_ACTIVE', 'NOT_ONLINE_PAYMENT', 'PAYMENT_NOT_PAID', 'REFUND_NOT_SUPPORTED'];
      if (known.includes(err.code)) return res.status(400).json(err);
      res.status(500).json({ error: 'SERVER_ERROR', message: err.message });
    }
  }
);

// ── POST /passes/single-entry/:id/transfer - 轉移 ───────────────
router.post('/single-entry/:id/transfer',
  authenticate, checkPermission('passes.create'),
  [body('toMemberId').notEmpty().withMessage('請指定轉移對象')],
  validate,
  async (req, res) => {
    try {
      const db = getDb();
      const ticketRef = db.collection(COLLECTIONS.SINGLE_ENTRY_TICKETS).doc(req.params.id);
      const ticketDoc = await ticketRef.get();

      if (!ticketDoc.exists) return res.status(404).json({ error: 'TICKET_NOT_FOUND' });
      const ticket = ticketDoc.data();
      if (ticket.status !== 'active') {
        return res.status(400).json({ error: 'TICKET_NOT_ACTIVE', message: '此入場券狀態不可轉移（需為已審核通過）' });
      }

      const now = new Date();
      const transferHistory = ticket.transferHistory || [];
      transferHistory.push({
        fromMemberId: ticket.memberId,
        toMemberId: req.body.toMemberId,
        transferredAt: now,
      });

      await ticketRef.update({
        memberId: req.body.toMemberId,
        transferHistory,
        updatedAt: now,
      });

      res.json({ message: '單次入場券轉移成功', expiresAt: ticket.expiresAt });
    } catch (err) {
      res.status(500).json({ error: 'SERVER_ERROR', message: err.message });
    }
  }
);

// ── 每小時排程：自動取消超過 24 小時未審核的單次入場券 ──
// 取代 2026-06-12 部署、現已刪除的 Firebase Cloud Function（autoExpireSingleEntryTickets，
// 每小時觸發一次、asia-east1、與現行系統的 singleEntryTickets 資料模型獨立運作）——原本只有
// 「按核准/拒絕當下」才會被動檢查逾期（見上方 /single-entry/:id/approve、batch/approve），
// 沒有主動巡邏機制；此函式補上主動巡邏，並額外通知發放人員（原 Cloud Function 版本沒有這個
// 通知，改用系統既有的 createNotification 慣例補上，讓發放人員知道要不要重新申請）。
// 掛進 index.js 每小時 setInterval（比照 runCardTransferExpiry／sweepExpiredTrialPayments）。
async function sweepExpiredTicketApprovals() {
  const db = getDb();
  const now = new Date();
  // 單一等值查詢＋記憶體過濾逾期（避開 status+approvalDeadline 複合索引需求，比照本專案其餘
  // 逾期掃描慣例；待審核票券數量在任何時刻都很少，記憶體過濾成本可忽略）。
  const snapAll = await db.collection(COLLECTIONS.SINGLE_ENTRY_TICKETS)
    .where('status', '==', 'pending_approval')
    .get();
  const expiredDocs = snapAll.docs.filter(d => {
    const dl = d.data().approvalDeadline;
    if (!dl) return false;
    const dlDate = typeof dl.toDate === 'function' ? dl.toDate() : new Date(dl);
    return dlDate <= now;
  });
  if (!expiredDocs.length) return { cancelled: 0 };

  const { createNotification } = require('../services/notificationService');
  const batch = db.batch();
  expiredDocs.forEach(d => {
    batch.update(d.ref, { status: 'cancelled', cancelReason: 'approval_timeout', updatedAt: now });
  });
  await batch.commit();

  for (const d of expiredDocs) {
    const t = d.data();
    try {
      await createNotification({
        gymId: t.gymId,
        targetStaffId: t.soldByStaffId,
        type: 'single_entry_ticket_auto_cancelled',
        title: '單次入場券已逾時自動取消',
        body: `${t.memberName} 的單次入場券已超過 24 小時無人審核，系統已自動取消，如需要請重新申請。`,
        referenceId: d.id,
        referenceType: 'singleEntryTicket',
      });
    } catch (e) { /* 單筆通知失敗不影響其餘票券的取消結果 */ }
  }
  return { cancelled: expiredDocs.length };
}
router.sweepExpiredTicketApprovals = sweepExpiredTicketApprovals; // 供 index.js 排程呼叫（比照 gyms.js 慣例）

module.exports = router;
