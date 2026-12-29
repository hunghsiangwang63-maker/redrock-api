const { taiwanToday } = require('../utils/taiwanDate');
const express = require('express');
const router = express.Router();
const { body } = require('express-validator');
const { authenticate, authenticateAny, checkPermission, requireManagerOrStation, auditLog } = require('../middleware/auth');
const { getDb, COLLECTIONS } = require('../config/firebase');
const dayjs = require('dayjs');
const courseService = require('../services/courseService');
const courseRegistrationService = require('../services/courseRegistrationService');
const { recordTransaction } = require('../utils/revenueLedger');
const { checkMemberOwnership } = require('../utils/memberOwnership');
const { REQUEST_REASONS } = require('../services/adjustmentReasons');
const { isChild, isMinor, isYouthEligible } = require('../utils/age');

// 課程轉讓手續費——與定期票轉讓（passAdjustmentService.js TRANSFER_FEE）同為 600 元，純記錄用途，
// 不透過任何 ledger 交易實際收取（比照定期票既有作法：轉讓費由館方另行現場收取，系統只記錄留痕）。
const COURSE_TRANSFER_FEE = 600;

// ══════════════════════════════════════════════════════
// GET /course-adjustments/reasons - 暫停/退費/轉讓申請理由清單（同定期票 REQUEST_REASONS 共用）
// ══════════════════════════════════════════════════════
// ── 證明附件（2026-11-05：申請暫停／退費須檢附證明，會員申請必填）──────────────────────
// Firebase Storage 在 Railway 上傳不穩（見 memory firebase-storage-fails-on-railway）→ 比照簽名圖內嵌 base64 存 Firestore。
// 前端已先壓縮圖片；後端再驗：最多 3 份、每份 ≤ 2MB、合計 ≤ 5MB，格式限 JPG/PNG/WebP/PDF。
const PROOF_MIMES = ['image/jpeg', 'image/png', 'image/webp', 'application/pdf'];
const PROOF_MAX_FILES = 3, PROOF_MAX_EACH = 2 * 1024 * 1024, PROOF_MAX_TOTAL = 5 * 1024 * 1024;
const parseProofFiles = (raw, { required }) => {
  const list = Array.isArray(raw) ? raw : [];
  if (!list.length) return required ? { error: { error: 'PROOF_REQUIRED', message: '請上傳證明文件（必填）' } } : { files: [] };
  if (list.length > PROOF_MAX_FILES) return { error: { error: 'PROOF_TOO_MANY', message: `證明文件最多 ${PROOF_MAX_FILES} 份` } };
  let total = 0; const files = [];
  for (const f of list) {
    const m = /^data:([a-z/+.-]+);base64,([A-Za-z0-9+/=]+)$/.exec(String(f?.dataUrl || ''));
    if (!m || !PROOF_MIMES.includes(m[1])) return { error: { error: 'PROOF_BAD_TYPE', message: '證明文件格式僅限圖片（JPG／PNG／WebP）或 PDF' } };
    const bytes = Math.floor(m[2].length * 3 / 4);
    if (bytes > PROOF_MAX_EACH) return { error: { error: 'PROOF_TOO_LARGE', message: '單一證明文件請小於 2MB' } };
    total += bytes;
    files.push({ name: String(f.name || '證明').slice(0, 80), mime: m[1], size: bytes, dataUrl: f.dataUrl });
  }
  if (total > PROOF_MAX_TOTAL) return { error: { error: 'PROOF_TOO_LARGE', message: '證明文件合計請小於 5MB' } };
  return { files };
};
// 列表／待辦回傳時拿掉內嵌檔案本體（單筆可達數 MB），只留份數與檔名；員工審核時另打 GET /requests/:id/proof 取檔
const stripProof = (r) => {
  if (!r) return r;
  const { proofFiles, ...rest } = r;
  return { ...rest, proofCount: Array.isArray(proofFiles) ? proofFiles.length : 0, proofNames: Array.isArray(proofFiles) ? proofFiles.map(f => f.name) : [] };
};

router.get('/reasons', authenticateAny, (req, res) => {
  res.json({ reasons: REQUEST_REASONS });
});

// ══════════════════════════════════════════════════════
// GET /course-adjustments/requests - 取得所有課程調整申請
// ══════════════════════════════════════════════════════
router.get('/requests', authenticate, requireManagerOrStation, async (req, res) => {
  try {
    const db = getDb();
    const { status } = req.query;
    let ref = db.collection('courseAdjustmentRequests');
    if (status) ref = ref.where('status', '==', status);
    const snap = await ref.get();
    const requests = snap.docs.map(d => stripProof({ id: d.id, ...d.data() }))
      .sort((a, b) => (b.createdAt?._seconds || 0) - (a.createdAt?._seconds || 0));
    res.json({ requests });
  } catch (err) { res.status(500).json({ error: 'SERVER_ERROR', message: err.message }); }
});

// 員工審核時檢視證明附件（內嵌 base64）
router.get('/requests/:id/proof', authenticate, requireManagerOrStation, async (req, res) => {
  try {
    const doc = await getDb().collection('courseAdjustmentRequests').doc(req.params.id).get();
    if (!doc.exists) return res.status(404).json({ error: 'NOT_FOUND', message: '找不到此申請' });
    res.json({ files: doc.data().proofFiles || [] });
  } catch (err) { res.status(500).json({ error: 'SERVER_ERROR', message: err.message }); }
});

// ══════════════════════════════════════════════════════
// POST /course-adjustments/enrollments/:enrollmentId/refund-request
// ══════════════════════════════════════════════════════
router.post('/enrollments/:enrollmentId/refund-request',
  authenticateAny,
  [body('reasonKey').notEmpty().withMessage('請選擇事由')],
  async (req, res) => {
    try {
      const db = getDb();
      // 2026-09-07：理由改為結構化（同定期票 REQUEST_REASONS 六項共用清單），reasonDetail 為選填
      // 補充說明（'other' 其他事由時可用來寫明實際原因）；reason 欄位保留（label+detail 組字串），
      // 供既有讀取 request.reason 的畫面（如舊審核紀錄列表）不用跟著改。
      const reasonMeta = REQUEST_REASONS.find(r => r.key === req.body.reasonKey);
      if (!reasonMeta) return res.status(400).json({ error: 'INVALID_REASON', message: '請選擇事由' });
      const reasonDetail = String(req.body.reasonDetail || '').trim();
      const reasonText = reasonMeta.label + (reasonDetail ? `：${reasonDetail}` : '');
      // 證明文件：會員自己申請必填；員工代填（沒有會員身分）可略過
      // preview:true＝只試算不建立申請（會員申請表顯示「系統試算」用），此時不要求證明文件／退款帳戶
      const isPreview = req.body.preview === true;
      const proof = parseProofFiles(req.body.proofFiles, { required: !!req.member && !isPreview });
      if (proof.error) return res.status(400).json(proof.error);
      // 支援家長代子女：優先用 body.memberId（前端傳報名對象），驗擁有權；否則用登入者本人
      const memberId = req.body.memberId || req.member?.id;
      const deny = await checkMemberOwnership(req.member, memberId, { onMissing: 403 });
      if (deny) return res.status(deny.status).json(deny.body);

      // 解析 courseId（route param 可能是 enrollmentId 或 courseId）
      let courseId = req.params.enrollmentId;
      const directDoc = await db.collection(COLLECTIONS.COURSE_ENROLLMENTS).doc(req.params.enrollmentId).get();
      if (directDoc.exists) courseId = directDoc.data().courseId;

      // 取該會員此課程「所有」有效報名（週課為多筆；含請假/候補）
      const allSnap = await db.collection(COLLECTIONS.COURSE_ENROLLMENTS)
        .where('courseId', '==', courseId)
        .where('memberId', '==', memberId)
        .where('status', 'in', ['confirmed', 'leave', 'waitlist'])
        .get();
      if (allSnap.empty) return res.status(404).json({ error: 'NOT_FOUND', message: '找不到有效的報名記錄' });
      const all = allSnap.docs.map(d => ({ id: d.id, ...d.data() }));
      // 補課/試上場次＝當天行為，不可申請退費（政策 2026-07-17；如無法出席請取消補課）
      if (all.every(e => e.isMakeup || e.isTrial)) {
        return res.status(400).json({ error: 'MAKEUP_NO_ADJUST', message: '補課／試上場次不可申請退費；如無法出席請於上課一天前取消補課' });
      }
      const rep = all[0];
      if (rep.pauseStatus === 'paused') return res.status(400).json({ error: 'IS_PAUSED', message: '暫停中的課程請先恢復再申請退費' });

      // 重複申請擋：此課程已有審核中的退費/暫停申請 → 不可再送（避免重複 pending → 重複核准重複退款）
      const dupSnap = await db.collection('courseAdjustmentRequests')
        .where('courseId', '==', courseId).where('memberId', '==', memberId).get();
      if (dupSnap.docs.some(d => d.data().status === 'pending')) {
        return res.status(409).json({ error: 'REQUEST_PENDING', message: '此課程已有審核中的申請，請等待審核結果' });
      }

      const courseDoc = await db.collection('courses').doc(courseId).get();
      const course = courseDoc.exists ? courseDoc.data() : null;
      // 已付金額（Phase 3：改讀 courseRegistrations header.fee，不用再加總 N 筆 slot——
      // 原本 all.reduce(...paidAmount) 這個欄位在課程從未被寫入、恆為 0，實際一路都是走 enrollmentFee 那個 fallback）
      let paidAmount = 0;
      try {
        const hSnap = await db.collection('courseRegistrations')
          .where('courseId', '==', courseId).where('memberId', '==', memberId)
          .select('status', 'fee').get();
        const h = hSnap.docs.map(d => d.data()).find(x => x.status !== 'cancelled');
        paidAmount = h ? (h.fee || 0) : all.reduce((s, e) => s + (e.enrollmentFee || 0), 0);
      } catch (e) { paidAmount = all.reduce((s, e) => s + (e.enrollmentFee || 0), 0); }

      // 實際已收金額（2026-08-09 修）：若此會員此課程有分期計畫，退款上限只能是「分期實際已收」，
      // 不可用 paidAmount（課程總費用，僅供下面每堂單價計算用）——避免分期還沒繳完就退費時，
      // 退得比實收金額還多。無分期計畫（一次付清）時 actuallyPaid 就等於 paidAmount，行為不變。
      let actuallyPaid = paidAmount;
      let installmentPlanId = null;
      try {
        const planSnap = await db.collection('installmentPlans')
          .where('relatedType', '==', 'course').where('relatedId', '==', courseId).where('memberId', '==', memberId).get();
        const plan = planSnap.docs.map(d => ({ id: d.id, ...d.data() })).find(p => p.status !== 'cancelled');
        if (plan) {
          installmentPlanId = plan.id;
          actuallyPaid = (plan.installments || []).filter(i => i.status === 'paid').reduce((s, i) => s + (i.amount || 0), 0);
        }
      } catch (e) {}
      const today = taiwanToday(); // 台灣日期
      const courseStartDate = course?.startDate || null;

      // 週課／工作坊退費計算式完全不同：週課看「剩餘堂數價金」，工作坊整筆退課、看「距開課天數」比例。
      let suggestedRefund, refundNote;
      let totalSessions = null, heldSessions = null, remainingSessions = null, remainingValue = null, feeRate = null, fee = null, perSessionDeduction = null, handlingFeeRate = null;
      let depositAmount = 0, suggestedDepositRefund = 0; // 保證金：提前取消套用同一套時間分級比例（僅工作坊）

      if (course?.type === 'workshop') {
        // 工作坊：整筆退課，依距開課天數分級比例退費（梯次可個別設定 course.refundTiers；見 computeWorkshopRefund）
        const startDates = all.map(e => e.date).filter(Boolean).sort();
        const workshopStart = startDates[0] || courseStartDate || today;
        const wr = courseService.computeWorkshopRefund(course, { paidAmount, actuallyPaid, startDate: workshopStart, today });
        suggestedRefund = wr.suggestedRefund;
        refundNote = wr.refundNote;
        // 保證金比照同一比例部分退還（只在保證金已收款確認、尚未處理過時才適用；未收款/已處理過的一律 0）
        if (Number(rep.depositAmount) > 0 && rep.depositCollectedAdjDone && !rep.depositResolved) {
          depositAmount = Number(rep.depositAmount);
          suggestedDepositRefund = Math.round(depositAmount * wr.rate);
          refundNote += `；保證金 NT$${depositAmount} 依同一比例退還 NT$${suggestedDepositRefund}（其餘沒收）`;
        }
      } else {
        // 週課退費（2026-07-18 改版）：退費＝剩餘堂數價金 − 手續費（剩餘價金 × 費率）
        // 每堂單價＝已繳金額 ÷ 總堂數；剩餘堂數＝總堂數 − 已開課堂數（日期已過，不論出席/請假）。
        // 費率雙軌（皆班別/梯次可調）：開課前 preStartFeeRate 預設 0%；開課後 handlingFeeRate 預設 20%。
        const _refundRules = courseService.resolveRules(course || {}, await courseService.getCategoryOf(db, course?.categoryId));
        perSessionDeduction = _refundRules.perSessionDeduction;
        handlingFeeRate = _refundRules.handlingFeeRate;
        const sessionSnap = await db.collection('courseSessions')
          .where('courseId', '==', courseId)
          .get();
        const _allSess = sessionSnap.docs.map(d => d.data()).filter(s => s.status !== 'cancelled');
        totalSessions = _allSess.length || 1;
        heldSessions = _allSess.filter(s => s.date && s.date <= today).length;
        remainingSessions = Math.max(0, totalSessions - heldSessions);
        const perSession = paidAmount / totalSessions;
        remainingValue = Math.round(perSession * remainingSessions);
        const preStart = courseStartDate ? (today < courseStartDate) : (heldSessions === 0); // 開課前判定（無起始日以已開課堂數推）
        feeRate = preStart ? (_refundRules.preStartFeeRate ?? 0) : (handlingFeeRate ?? 0.2); // 開課前預設 0%／開課後預設 20%，皆班別/梯次可調
        fee = Math.round(remainingValue * feeRate);
        const rawSuggestedRefund = Math.max(0, remainingValue - fee);
        // 退款上限＝實際已收金額（分期未繳完時），避免退得比實收的錢還多；一次付清情境 actuallyPaid===paidAmount，不受影響
        suggestedRefund = Math.min(rawSuggestedRefund, actuallyPaid);
        const cappedByInstallment = installmentPlanId && suggestedRefund < rawSuggestedRefund;
        refundNote = `剩餘 ${remainingSessions}/${totalSessions} 堂 × 每堂 NT$${Math.round(perSession)} ＝ 剩餘價金 NT$${remainingValue}；手續費 ${Math.round(feeRate * 100)}%（${preStart ? '開課前' : '開課後'}）＝NT$${fee}`
          + (cappedByInstallment ? `；因分期尚未繳完，退款上限為實收金額 NT$${actuallyPaid}` : '');
      }
      // 建議退費佔已繳金額比例（供審核 modal 顯示「建議 NT$X，Y%」；週課/工作坊通用）
      const suggestedPercentage = paidAmount > 0 ? Math.round((suggestedRefund / paidAmount) * 100) : 0;

      if (isPreview) {
        return res.json({
          preview: true, type: 'refund', courseType: course?.type || 'weekly',
          paidAmount, actuallyPaid, hasInstallment: !!installmentPlanId,
          suggestedRefund, suggestedPercentage, refundNote,
          totalSessions, heldSessions, remainingSessions, remainingValue, feeRate, fee,
          depositAmount, suggestedDepositRefund,
        });
      }

      // 退款指定帳戶（2026-08-24 新增，比照比賽退費）：已有實收金額才要求填寫，否則無款可退、不強制。
      // 帳戶可能與當初匯款付款的帳戶不同（會員可指定要退到哪個帳戶），故獨立收集、不沿用付款時的 bankLastFive/bankName。
      const refundBankCode = String(req.body.refundBankCode || '').trim();
      const refundAccount = String(req.body.refundAccount || '').trim();
      // 線上付款的報名：退費由系統自動原路退回（手動退款可勾選），不需會員另填銀行帳戶
      let paidOnlineCourse = false;
      try {
        const enSnap = await db.collection(COLLECTIONS.COURSE_ENROLLMENTS).where('courseId', '==', courseId).where('memberId', '==', memberId).get();
        paidOnlineCourse = enSnap.docs.some(d => d.data().paidOnline === true && d.data().paymentId);
      } catch (e) {}
      if (actuallyPaid > 0 && !paidOnlineCourse && (!refundBankCode || !refundAccount)) {
        return res.status(400).json({ error: 'MISSING_REFUND_ACCOUNT', message: '申請退費需填寫退款銀行代碼與帳號' });
      }

      const reqId = `crefund_${Date.now()}_${Math.random().toString(36).slice(2,6)}`;
      await db.collection('courseAdjustmentRequests').doc(reqId).set({
        id: reqId,
        type: 'refund',
        enrollmentId: rep.id,
        courseId,
        courseName: rep.courseName || course?.name || '',
        gymId: rep.gymId || null,
        memberId,
        memberName: rep.memberName || '',
        paidAmount,
        actuallyPaid, installmentPlanId, // 2026-08-09：分期退款上限依據，approve 時作廢分期計畫用
        suggestedRefund,
        suggestedPercentage,
        refundViaOnline: paidOnlineCourse && actuallyPaid > 0,
        refundBankCode: actuallyPaid > 0 ? (refundBankCode || null) : null,
        refundBankName: actuallyPaid > 0 ? (String(req.body.refundBankName || '').trim() || null) : null,
        refundAccount: actuallyPaid > 0 ? (refundAccount || null) : null,
        refundAccountName: actuallyPaid > 0 ? (String(req.body.refundAccountName || '').trim() || null) : null,
        refundNote,
        depositAmount, suggestedDepositRefund, // 保證金（僅工作坊；depositAmount=0 代表無保證金或已處理過）
        courseType: course?.type || 'weekly', // 供審核端知道套用哪套公式（週課/工作坊），供稽核
        totalSessions, heldSessions, remainingSessions, remainingValue, feeRate, fee, // 政府公式明細（週課專用，工作坊為 null）
        perSessionDeduction,
        handlingFeeRate,
        reasonKey: req.body.reasonKey, reasonLabel: reasonMeta.label, reasonDetail,
        proofFiles: proof.files,
        reason: reasonText,
        status: 'pending',
        createdAt: new Date(),
        updatedAt: new Date(),
      });

      // 凍結該課程所有有效報名（refundPending）：審核中即取消課程學員入場資格，
      // 並擋 請假/補課/申請暫停/再申請退費；退回（reject）時清旗標恢復、核准則取消報名。
      const frz = db.batch();
      const now = new Date();
      allSnap.docs.forEach(d => frz.update(d.ref, { refundPending: true, refundRequestId: reqId, updatedAt: now }));
      await frz.commit();

      res.status(201).json({ success: true, requestId: reqId, suggestedRefund, refundNote });
    } catch (err) { res.status(500).json({ error: 'SERVER_ERROR', message: err.message }); }
  }
);

// ══════════════════════════════════════════════════════
// POST /course-adjustments/enrollments/:enrollmentId/pause-request
// ══════════════════════════════════════════════════════
router.post('/enrollments/:enrollmentId/pause-request',
  authenticateAny,
  [body('reasonKey').notEmpty().withMessage('請選擇事由')],
  async (req, res) => {
    try {
      const db = getDb();
      const reasonMeta = REQUEST_REASONS.find(r => r.key === req.body.reasonKey);
      if (!reasonMeta) return res.status(400).json({ error: 'INVALID_REASON', message: '請選擇事由' });
      const reasonDetail = String(req.body.reasonDetail || '').trim();
      const reasonText = reasonMeta.label + (reasonDetail ? `：${reasonDetail}` : '');
      // 證明文件：會員自己申請必填；員工代填可略過
      const isPreview = req.body.preview === true; // 只試算不建立申請
      const proof = parseProofFiles(req.body.proofFiles, { required: !!req.member && !isPreview });
      if (proof.error) return res.status(400).json(proof.error);
      // 支援家長代子女：優先 body.memberId + 驗擁有權
      const memberId = req.body.memberId || req.member?.id;
      const deny = await checkMemberOwnership(req.member, memberId, { onMissing: 403 });
      if (deny) return res.status(deny.status).json(deny.body);

      let enrollDoc = await db.collection(COLLECTIONS.COURSE_ENROLLMENTS).doc(req.params.enrollmentId).get();
      if (!enrollDoc.exists) {
        const snap = await db.collection(COLLECTIONS.COURSE_ENROLLMENTS)
          .where('courseId', '==', req.params.enrollmentId)
          .where('memberId', '==', memberId)
          .where('status', '==', 'confirmed')
          .limit(1).get();
        if (snap.empty) return res.status(404).json({ error: 'NOT_FOUND' });
        enrollDoc = snap.docs[0];
      }
      const enrollment = { id: enrollDoc.id, ...enrollDoc.data() };

      if (enrollment.status === 'cancelled') return res.status(400).json({ error: 'ALREADY_CANCELLED', message: '此報名已取消' });
      // 補課/試上場次＝當天行為，不可申請暫停（政策 2026-07-17）
      {
        const _adjAll = await db.collection(COLLECTIONS.COURSE_ENROLLMENTS)
          .where('courseId', '==', enrollment.courseId).where('memberId', '==', enrollment.memberId)
          .where('status', 'in', ['confirmed', 'leave', 'waitlist']).get();
        if (_adjAll.docs.length && _adjAll.docs.every(d => d.data().isMakeup || d.data().isTrial)) {
          return res.status(400).json({ error: 'MAKEUP_NO_ADJUST', message: '補課／試上場次不可申請暫停；如無法出席請於上課一天前取消補課' });
        }
      }
      if (enrollment.pauseStatus === 'paused') return res.status(400).json({ error: 'ALREADY_PAUSED', message: '此課程報名已在暫停中' });
      if (enrollment.refundPending) return res.status(400).json({ error: 'REFUND_PENDING', message: '此課程退費申請審核中，暫不可申請暫停' });

      // 重複申請擋：此課程已有審核中的申請（退費/暫停）→ 不可再送
      const dupSnap = await db.collection('courseAdjustmentRequests')
        .where('courseId', '==', enrollment.courseId).where('memberId', '==', enrollment.memberId).get();
      if (dupSnap.docs.some(d => d.data().status === 'pending')) {
        return res.status(409).json({ error: 'REQUEST_PENDING', message: '此課程已有審核中的申請，請等待審核結果' });
      }

      const courseDoc = await db.collection('courses').doc(enrollment.courseId).get();
      const course = courseDoc.exists ? courseDoc.data() : null;
      if (course && course.pauseAllowed === false) return res.status(400).json({ error: 'PAUSE_NOT_ALLOWED', message: '此課程不允許申請暫停' });

      // 系統計算暫停堂數：與核准時完全同一套口徑——此會員此課程「今天（含）以後、尚未暫停」的有效報名堂次
      const _upSnap = await db.collection(COLLECTIONS.COURSE_ENROLLMENTS)
        .where('courseId', '==', enrollment.courseId).where('memberId', '==', enrollment.memberId)
        .where('status', '==', 'confirmed').get();
      const _today = taiwanToday();
      const pauseDates = _upSnap.docs.map(x => x.data())
        .filter(e => (e.date || '') >= _today && e.pauseStatus !== 'paused')
        .map(e => e.date).sort();
      const _heldCount = _upSnap.docs.filter(x => (x.data().date || '') < _today).length;
      const pauseCalc = {
        pauseSessionCount: pauseDates.length,
        pauseFirstDate: pauseDates[0] || null,
        pauseLastDate: pauseDates[pauseDates.length - 1] || null,
        pauseSessionDates: pauseDates.slice(0, 60),
        heldSessionCount: _heldCount,
      };
      if (isPreview) return res.json({ preview: true, type: 'pause', ...pauseCalc });
      if (pauseCalc.pauseSessionCount === 0) return res.status(400).json({ error: 'NO_UPCOMING_SESSIONS', message: '目前沒有尚未上課的堂次可暫停' });

      const reqId = `cpause_${Date.now()}_${Math.random().toString(36).slice(2,6)}`;
      await db.collection('courseAdjustmentRequests').doc(reqId).set({
        id: reqId,
        type: 'pause',
        enrollmentId: enrollment.id,
        ...pauseCalc, // 系統試算的暫停堂數（核准時會依當下狀態重算，以核准結果 pausedCount 為準）
        courseId: enrollment.courseId,
        courseName: enrollment.courseName || course?.name || '',
        memberId: enrollment.memberId,
        memberName: enrollment.memberName || '',
        reasonKey: req.body.reasonKey, reasonLabel: reasonMeta.label, reasonDetail,
        proofFiles: proof.files,
        reason: reasonText,
        status: 'pending',
        createdAt: new Date(),
        updatedAt: new Date(),
      });
      // 凍結該課程所有有效報名（pausePending，2026-11-09）：審核中即取消課程學員免費入場資格，並擋 請假／申請轉讓；
      // 退回（reject）時清旗標恢復；核准後改由 pauseStatus:'paused' 接手（旗標一併清除）。與退費申請的 refundPending 同型。
      const pfz = db.batch();
      const pnow = new Date();
      _upSnap.docs.forEach(d => pfz.update(d.ref, { pausePending: true, pauseRequestId: reqId, updatedAt: pnow }));
      const _leaveSnap = await db.collection(COLLECTIONS.COURSE_ENROLLMENTS)
        .where('courseId', '==', enrollment.courseId).where('memberId', '==', enrollment.memberId).where('status', '==', 'leave').get();
      _leaveSnap.docs.forEach(d => pfz.update(d.ref, { pausePending: true, pauseRequestId: reqId, updatedAt: pnow }));
      await pfz.commit();

      res.status(201).json({ success: true, requestId: reqId });
    } catch (err) { res.status(500).json({ error: 'SERVER_ERROR', message: err.message }); }
  }
);

// ══════════════════════════════════════════════════════
// POST /course-adjustments/enrollments/:enrollmentId/transfer-request
// 2026-09-07 新增：課程轉讓申請，比照定期票轉讓（passAdjustmentService.js type==='transfer'）——
// 手續費 600 元（僅記錄，館方現場另行收取，不透過 ledger 扣款）；轉讓對象須通過此課程原本的
// 報名資格檢查（目前唯一既有規則：青少年類課程限未滿18歲，見 handleEnrollAll 的 YOUTH_COURSE_AGE_LIMIT）。
// 核准後：把「尚未上課」的場次報名（含候補）改記到新會員名下（原場次文件直接過戶，不重建），
// 原 header 標記 status:'transferred'（非 cancelled——歷史上並非取消，僅移轉；報表 status 篩選皆為
// 明確列舉 ['confirmed','leave','waitlist'] 之類白名單，未知值天生不會被誤算進「目前有效」）並保留
// 已上過的場次於原會員名下不動；為新會員另建一筆 header（fee:0——金流已由雙方私下結清，系統不重收）。
// 較之定期票轉讓（單一文件直接過戶 memberId），課程受限於「每場次一筆」的既有資料模型，故做法不同；
// 屬本次新增、無既有先例可完全比照，實作後請覆核轉讓後的名單/報表顯示是否符合預期。
// ══════════════════════════════════════════════════════
router.post('/enrollments/:enrollmentId/transfer-request',
  authenticateAny,
  [body('reasonKey').notEmpty().withMessage('請選擇事由'), body('transferToMemberId').notEmpty().withMessage('請選擇轉讓對象')],
  async (req, res) => {
    try {
      const db = getDb();
      const reasonMeta = REQUEST_REASONS.find(r => r.key === req.body.reasonKey);
      if (!reasonMeta) return res.status(400).json({ error: 'INVALID_REASON', message: '請選擇事由' });
      const reasonDetail = String(req.body.reasonDetail || '').trim();
      const reasonText = reasonMeta.label + (reasonDetail ? `：${reasonDetail}` : '');
      const memberId = req.body.memberId || req.member?.id;
      const deny = await checkMemberOwnership(req.member, memberId, { onMissing: 403 });
      if (deny) return res.status(deny.status).json(deny.body);

      let courseId = req.params.enrollmentId;
      const directDoc = await db.collection(COLLECTIONS.COURSE_ENROLLMENTS).doc(req.params.enrollmentId).get();
      if (directDoc.exists) courseId = directDoc.data().courseId;

      const allSnap = await db.collection(COLLECTIONS.COURSE_ENROLLMENTS)
        .where('courseId', '==', courseId)
        .where('memberId', '==', memberId)
        .where('status', 'in', ['confirmed', 'leave', 'waitlist'])
        .get();
      if (allSnap.empty) return res.status(404).json({ error: 'NOT_FOUND', message: '找不到有效的報名記錄' });
      const all = allSnap.docs.map(d => ({ id: d.id, ...d.data() }));
      if (all.every(e => e.isMakeup || e.isTrial)) {
        return res.status(400).json({ error: 'MAKEUP_NO_ADJUST', message: '補課／試上場次不可申請轉讓' });
      }
      const rep = all[0];
      if (rep.pauseStatus === 'paused') return res.status(400).json({ error: 'IS_PAUSED', message: '暫停中的課程請先恢復再申請轉讓' });
      if (rep.refundPending) return res.status(400).json({ error: 'REFUND_PENDING', message: '此課程退費申請審核中，暫不可申請轉讓' });
      if (all.some(e => e.pausePending)) return res.status(400).json({ error: 'PAUSE_PENDING', message: '此課程暫停申請審核中，暫不可申請轉讓' });

      const dupSnap = await db.collection('courseAdjustmentRequests')
        .where('courseId', '==', courseId).where('memberId', '==', memberId).get();
      if (dupSnap.docs.some(d => d.data().status === 'pending')) {
        return res.status(409).json({ error: 'REQUEST_PENDING', message: '此課程已有審核中的申請，請等待審核結果' });
      }

      // 驗證轉讓對象：存在、非本人；未滿13歲不可接收（與優惠卡/定期票轉讓一致）
      if (req.body.transferToMemberId === memberId) return res.status(400).json({ error: 'CANNOT_TRANSFER_SELF', message: '不能轉讓給自己' });
      const targetDoc = await db.collection(COLLECTIONS.MEMBERS).doc(req.body.transferToMemberId).get();
      if (!targetDoc.exists) return res.status(404).json({ error: 'TARGET_MEMBER_NOT_FOUND', message: '找不到轉讓對象會員，請確認' });
      const targetMember = targetDoc.data();
      if (isChild(targetMember)) return res.status(400).json({ error: 'CHILD_NOT_ALLOWED', message: '未滿 13 歲無法接收課程轉讓' });

      const courseDoc = await db.collection('courses').doc(courseId).get();
      const course = courseDoc.exists ? courseDoc.data() : null;
      // 課程本身的報名資格限制（目前唯一既有規則：青少年類課程限未滿18歲）也套用在轉讓對象身上，
      // 避免轉讓後產生一筆不符資格的名單紀錄
      if (course?.type === 'weekly' && course.categoryId) {
        const category = await courseService.getCategoryOf(db, course.categoryId);
        if (category?.group === 'youth' && !isYouthEligible(targetMember, category)) {
          return res.status(400).json({ error: 'YOUTH_COURSE_AGE_LIMIT', message: '此課程限未滿 18 歲學員，轉讓對象不符資格' });
        }
      }

      const reqId = `ctransfer_${Date.now()}_${Math.random().toString(36).slice(2,6)}`;
      await db.collection('courseAdjustmentRequests').doc(reqId).set({
        id: reqId,
        type: 'transfer',
        enrollmentId: rep.id,
        courseId,
        courseName: rep.courseName || course?.name || '',
        gymId: rep.gymId || null,
        memberId, memberName: rep.memberName || '',
        transferToMemberId: req.body.transferToMemberId,
        transferToName: targetMember.name || '',
        transferToPhone: targetMember.phone || '',
        reasonKey: req.body.reasonKey, reasonLabel: reasonMeta.label, reasonDetail,
        reason: reasonText,
        status: 'pending',
        createdAt: new Date(),
        updatedAt: new Date(),
      });
      res.status(201).json({ success: true, requestId: reqId, fee: COURSE_TRANSFER_FEE });
    } catch (err) { res.status(500).json({ error: 'SERVER_ERROR', message: err.message }); }
  }
);

// ══════════════════════════════════════════════════════
// POST /course-adjustments/requests/:id/approve - 核准（退費或暫停）
// ══════════════════════════════════════════════════════
router.post('/requests/:id/approve',
  authenticate, requireManagerOrStation,
  async (req, res) => {
    try {
      const db = getDb();
      const reqDoc = await db.collection('courseAdjustmentRequests').doc(req.params.id).get();
      if (!reqDoc.exists) return res.status(404).json({ error: 'NOT_FOUND' });
      const request = reqDoc.data();
      if (request.status !== 'pending') return res.status(400).json({ error: 'ALREADY_PROCESSED', message: '此申請已處理' });

      if (request.type === 'refund') {
        let finalRefund = req.body.finalRefund !== undefined ? Number(req.body.finalRefund) : request.suggestedRefund;
        // 退款金額 clamp：不可為負、不可超過「實際已收金額」（有分期計畫時用 actuallyPaid，避免店員把
        // finalRefund 改高繞過申請當下算好的分期上限；無分期計畫時 actuallyPaid 缺省回退 paidAmount，行為不變）
        if (!Number.isFinite(finalRefund)) return res.status(400).json({ error: 'INVALID_REFUND', message: '退款金額無效' });
        const refundCap = request.actuallyPaid != null ? Number(request.actuallyPaid) : (Number(request.paidAmount) || 0);
        finalRefund = Math.max(0, Math.min(finalRefund, refundCap));
        // 防重複退款：核准當下該會員此課程須仍有有效報名（若已被另一筆申請核准退費/取消 → 擋）
        const activeSnap = await db.collection(COLLECTIONS.COURSE_ENROLLMENTS)
          .where('courseId', '==', request.courseId).where('memberId', '==', request.memberId).get();
        const hasActive = activeSnap.docs.some(d => ['confirmed', 'leave', 'waitlist'].includes(d.data().status));
        if (!hasActive) {
          return res.status(400).json({ error: 'NO_ACTIVE_ENROLLMENT', message: '此會員於本課程已無有效報名（可能已退費或取消），不可重複核准退費' });
        }
        // 線上付款：先原路退回（失敗就中止，避免已取消報名但錢沒退）；金額＝退款＋保證金退還，上限為該筆線上付款金額
        let onlineRefund = null;
        const onlineEn = activeSnap.docs.map(d => d.data()).find(e => e.paidOnline === true && e.paymentId);
        if (onlineEn) {
          const depEarly = Number(request.depositAmount) > 0
            ? Math.max(0, Math.min(req.body.finalDepositRefund !== undefined ? Number(req.body.finalDepositRefund) : (Number(request.suggestedDepositRefund) || 0), Number(request.depositAmount))) : 0;
          try {
            onlineRefund = await require('../services/paymentService').refundLinkedOnlinePayment(onlineEn, {
              amount: finalRefund + depEarly, manual: req.body.onlineRefundManual === true,
              staffId: req.staff.id, staffName: req.staff.name, reason: `課程退費核准：${request.courseName || ''}`,
            });
          } catch (e) { return res.status(400).json({ error: e.code || 'ONLINE_REFUND_FAILED', message: `線上付款退款失敗：${e.message || e.code}（請稍後重試；若持續失敗，請勾選「手動退款」後自行到金流商後台退）` }); }
        }
        // 取消該會員此課程「未來」報名，釋放名額並遞補候補——onlyFutureSessions:true，已過去（已實際
        // 上課）的場次維持原狀不動，與退款金額只算「剩餘未上課堂數」的計算基礎一致（見上方 remainingSessions）
        const cancelled = await courseService.cancelCourseEnrollments({
          courseId: request.courseId,
          memberId: request.memberId,
          reason: `退費申請核准（退款 NT$${finalRefund}）`,
          onlyFutureSessions: true,
        });
        // 課程退費 → 還原定期票「此課程」重疊補償延長（政策 2026-07-17；不阻斷）
        try { await require('../services/passOverlapService').revertCourseOverlapExtension({ memberId: request.memberId, courseId: request.courseId }); }
        catch (e) { console.error('重疊補償還原失敗（退費已核准）:', e.message); }
        // 工作坊保證金：提前取消比照同一套時間分級比例部分退還（其餘視同沒收，不另記帳——理由同
        // forfeit-deposit：錢已在收款確認當下記過「+保證金收取」，未退還的部分留在抽屜即等於沒收）
        let finalDepositRefund = 0;
        if (Number(request.depositAmount) > 0) {
          const depositDoc = activeSnap.docs.find(d => d.id === request.enrollmentId) || activeSnap.docs[0];
          const dep = depositDoc?.data();
          if (dep && Number(dep.depositAmount) > 0 && dep.depositCollectedAdjDone && !dep.depositResolved) {
            finalDepositRefund = req.body.finalDepositRefund !== undefined ? Number(req.body.finalDepositRefund) : Number(request.suggestedDepositRefund) || 0;
            finalDepositRefund = Math.max(0, Math.min(finalDepositRefund, Number(dep.depositAmount)));
            try {
              // 同上：只有原本實際以現金收取，退還才需要從抽屜拿出現金
              // （2026 整併第二階段：改呼叫共用 recordDepositMovement，判斷收斂在該函式內）。
              if (finalDepositRefund > 0) {
                await require('../services/paymentRecording').recordDepositMovement({
                  gymId: dep.gymId, sign: '-', type: '保證金退還', amount: finalDepositRefund,
                  paymentMethod: dep.paymentMethod,
                  note: `${dep.memberName || ''}（${dep.courseName || ''}・提前取消）`,
                });
              }
              await depositDoc.ref.update({
                depositResolved: true,
                depositResolution: finalDepositRefund >= Number(dep.depositAmount) ? 'refunded' : (finalDepositRefund <= 0 ? 'forfeited' : 'cancel_partial'),
                depositRefundedAmount: finalDepositRefund,
                depositResolvedBy: req.staff.name || req.staff.id, depositResolvedAt: new Date(), updatedAt: new Date(),
              });
            } catch (e) { console.error('保證金取消退還處理失敗（退費已核准）:', e.message); }
          }
        }
        // 分期計畫整筆作廢（2026-08-09；若有）：已繳期數各自沖銷一筆負向 refund 交易、未繳期數直接作廢，
        // 避免會員退掉課程後仍背負分期債務（不論 finalRefund 是否為 0 都要作廢，課程本身都已取消）
        if (request.installmentPlanId) {
          // skipPaidReversal:true——已繳期數的退款已經算在下面的 course_refund 交易裡，這裡只作廢未繳期數，
          // 避免跟 cancelInstallmentPlan 預設的「已繳期數也沖銷」重複退款
          try { await require('../services/installmentService').cancelInstallmentPlan(db, request.installmentPlanId, { reason: '課程退費核准', skipPaidReversal: true }); }
          catch (e) { console.error('分期計畫作廢失敗（退費已核准）:', e.message); }
        }
        // 記負向交易（退款），記帳失敗不阻擋核准。認列日＝該課程最後一堂課（與報名費同時結算）
        if (finalRefund > 0) {
          try {
            let recognitionDate = null;
            try {
              const cd = await db.collection('courses').doc(request.courseId).get();
              if (cd.exists) { const c = cd.data(); recognitionDate = c.endDate || c.unlimitedPracticeEnd || null; }
            } catch (e) {}
            await recordTransaction(db, {
              gymId: request.gymId || null,
              type: 'course_refund',
              totalAmount: -Math.abs(finalRefund),
              paymentMethod: 'refund',
              memberId: request.memberId,
              memberName: request.memberName || '',
              relatedId: request.id,
              notes: `課程退費（${request.courseName || ''}）`,
              staffId: req.staff.id,
              staffName: req.staff.name,
              recognitionDate,
            });
          } catch (e) { console.error('退費記帳失敗', e.message); }
        }
        // 退費核准 → 自動連動作廢已開立發票（§4.1.3 同款，比照入場/商品/租借；2026-08-10 定案：
        // 僅該館已開啟「發票列印」才會做，關閉時維持此功能上線前的原本行為）
        let invoiceVoided = false;
        try {
          const { isInvoicePrintingEnabled, voidRealInvoiceIfIssued } = require('./invoices');
          if (await isInvoicePrintingEnabled(db, request.gymId)) {
            const invoiceService = require('../services/invoiceService');
            try {
              const legacyInv = await invoiceService.getActiveInvoice(db, 'course', request.enrollmentId);
              if (legacyInv) { await invoiceService.voidInvoice(db, legacyInv.id, req.staff.id, req.staff.name, '課程退費核准自動作廢'); invoiceVoided = true; }
            } catch (e) { console.error('[課程退費連動作廢-手動記帳發票]', e.message); }
            try {
              const realInv = await voidRealInvoiceIfIssued(db, { sourceType: 'course', refId: request.enrollmentId }, req.staff.id, req.staff.name, '課程退費核准自動作廢');
              if (realInv) invoiceVoided = true;
            } catch (e) { console.error('[課程退費連動作廢-真實發票]', e.message); }
          }
        } catch (e) { console.error('[課程退費連動作廢]', e.message); }

        await db.collection('courseAdjustmentRequests').doc(req.params.id).update({
          status: 'approved', finalRefund, finalDepositRefund, cancelledCount: cancelled,
          refundSentDate: req.body.refundSentDate || null, refundSentLastFive: req.body.refundSentLastFive || null,
          approvedBy: req.staff.id, approvedByName: req.staff.name, approvedAt: new Date(), updatedAt: new Date(),
        });
        return res.json({
          success: true, invoiceVoided, onlineRefund,
          message: `${onlineRefund ? (onlineRefund.manualRequired ? `【線上付款需請您到金流商後台手動退款 NT$${onlineRefund.amount}】` : `【已原路退回 NT$${onlineRefund.amount}${onlineRefund.remainder > 0 ? `，另有 NT$${onlineRefund.remainder} 非此筆線上付款，需另行處理` : ''}】`) : ''}退費申請已核准，退款 NT$${finalRefund}${finalDepositRefund > 0 ? `＋保證金 NT$${finalDepositRefund}` : ''}（已取消 ${cancelled} 堂報名）${invoiceVoided ? '，發票已自動作廢' : ''}`,
        });
      }

      if (request.type === 'pause') {
        const today = taiwanToday(); // 台灣日期
        const now = new Date();
        // 暫停該會員此課程「所有未來」有效報名
        const snap = await db.collection(COLLECTIONS.COURSE_ENROLLMENTS)
          .where('courseId', '==', request.courseId)
          .where('memberId', '==', request.memberId)
          .where('status', '==', 'confirmed')
          .get();
        let paused = 0;
        for (const d of snap.docs) {
          const e = d.data();
          if ((e.date || '') < today) continue; // 已上的堂不動
          if (e.pauseStatus === 'paused') continue; // 已暫停過（冪等）
          // 暫停＝釋放該堂名額（2026-10-07 政策）：場次人數 -1、學員從場次名單/今日名單消失；恢復時再佔回名額
          await d.ref.update({ pauseStatus: 'paused', pausedAt: now, pauseRequestId: req.params.id, pausedSeatReleased: true, updatedAt: now });
          if (e.sessionId) {
            const sRef = db.collection(COLLECTIONS.COURSE_SESSIONS || 'courseSessions').doc(e.sessionId);
            const sDoc = await sRef.get();
            if (sDoc.exists) await sRef.update({ enrolledCount: Math.max(0, (sDoc.data().enrolledCount || 0) - 1), updatedAt: now });
          }
          paused++;
        }
        // 暫停核准：清除審核中旗標（未來堂已改 pauseStatus:'paused'；已上過的堂次旗標一併解除）
        try {
          const _pf = await db.collection(COLLECTIONS.COURSE_ENROLLMENTS)
            .where('courseId', '==', request.courseId).where('memberId', '==', request.memberId).get();
          const _pb = db.batch();
          _pf.docs.filter(x => x.data().pausePending === true).forEach(x => _pb.update(x.ref, { pausePending: false, updatedAt: now }));
          await _pb.commit();
        } catch (e) { console.error('[暫停核准] 清除 pausePending 失敗', e.message); }
        // 建立暫停餘額（剩餘堂數＝這次被暫停的堂數；供下期回課安排，見 coursePauseService）
        if (paused > 0) {
          try {
            const cd = await db.collection('courses').doc(request.courseId).get();
            await require('../services/coursePauseService').createPauseCredit(db, { request: { ...request, id: req.params.id }, pausedCount: paused, course: cd.exists ? cd.data() : null });
          } catch (e) { console.error('建立暫停餘額失敗（暫停已核准）', e.message); }
        }
        // 同步 header（供 members.js buildCourseMemberList 改讀 header 後仍正確排除暫停中會員）
        if (paused > 0) {
          try { await courseRegistrationService.updateHeaderPauseStatus(db, request.memberId, request.courseId, 'paused'); }
          catch (e) { console.error('header pauseStatus 同步失敗（暫停）', e.message); }
        }
        await db.collection('courseAdjustmentRequests').doc(req.params.id).update({
          status: 'approved', pausedCount: paused,
          approvedBy: req.staff.id, approvedByName: req.staff.name, approvedAt: new Date(), updatedAt: new Date(),
        });
        return res.json({ success: true, message: `課程已暫停（${paused} 堂未來場次）` });
      }

      if (request.type === 'transfer') {
        const targetDoc = await db.collection(COLLECTIONS.MEMBERS).doc(request.transferToMemberId).get();
        if (!targetDoc.exists) return res.status(404).json({ error: 'TARGET_MEMBER_NOT_FOUND', message: '找不到轉讓對象會員，請確認' });
        const targetMember = targetDoc.data();
        if (isChild(targetMember)) return res.status(400).json({ error: 'CHILD_NOT_ALLOWED', message: '未滿 13 歲無法接收課程轉讓' });
        const courseDoc = await db.collection('courses').doc(request.courseId).get();
        const course = courseDoc.exists ? courseDoc.data() : null;
        if (course?.type === 'weekly' && course.categoryId) {
          const category = await courseService.getCategoryOf(db, course.categoryId);
          if (category?.group === 'youth' && !isYouthEligible(targetMember, category)) {
            return res.status(400).json({ error: 'YOUTH_COURSE_AGE_LIMIT', message: '此課程限未滿 18 歲學員，轉讓對象不符資格' });
          }
        }

        const today = taiwanToday();
        const now = new Date();
        // 過戶「尚未上課」的場次報名（含候補）——已上過的堂維持在原會員名下（歷史出席不可轉讓）
        const snap = await db.collection(COLLECTIONS.COURSE_ENROLLMENTS)
          .where('courseId', '==', request.courseId)
          .where('memberId', '==', request.memberId)
          .where('status', 'in', ['confirmed', 'leave', 'waitlist'])
          .get();
        const toTransfer = snap.docs.filter(d => !(d.data().date && d.data().date < today) && !d.data().isMakeup && !d.data().isTrial);
        const batch = db.batch();
        toTransfer.forEach(d => batch.update(d.ref, {
          memberId: request.transferToMemberId, memberName: targetMember.name || '',
          transferredFrom: request.memberId, transferredFromName: request.memberName || '',
          transferredAt: dayjs(now).format('YYYY-MM-DD'), updatedAt: now,
        }));
        await batch.commit();

        // header：原 header 標記 transferred（非 cancelled，供稽核區分「轉讓」與「取消」）；
        // 新會員另建一筆 header 承接（fee:0——轉讓費由館方現場另收，系統不重複記帳）
        try {
          // ⚠️ .select() 排除 header 內嵌的兩張簽名圖大欄位——只用 status/courseName/gymId/paymentMethod
          const hSnap = await db.collection('courseRegistrations')
            .where('courseId', '==', request.courseId).where('memberId', '==', request.memberId)
            .select('status', 'courseName', 'gymId', 'paymentMethod').get();
          const oldHeader = hSnap.docs.find(d => d.data().status !== 'cancelled' && d.data().status !== 'transferred');
          if (oldHeader) {
            const oh = oldHeader.data();
            await oldHeader.ref.update({ status: 'transferred', transferredTo: request.transferToMemberId, transferredToName: targetMember.name || '', updatedAt: now });
            await courseRegistrationService.createRegistrationHeader(db, {
              memberId: request.transferToMemberId, memberName: targetMember.name || '',
              courseId: request.courseId, courseName: request.courseName || oh.courseName || '',
              gymId: request.gymId || oh.gymId || null,
              status: 'confirmed', fee: 0, paymentMethod: oh.paymentMethod || null, paymentStatus: 'confirmed',
              sourceEnrollmentIds: toTransfer.map(d => d.id),
              enrolledBy: request.transferToMemberId,
            });
          }
        } catch (e) { console.error('header 轉讓同步失敗（場次已過戶）:', e.message); }

        await db.collection('courseAdjustmentRequests').doc(req.params.id).update({
          status: 'approved', transferredCount: toTransfer.length, fee: COURSE_TRANSFER_FEE,
          approvedBy: req.staff.id, approvedByName: req.staff.name, approvedAt: new Date(), updatedAt: new Date(),
        });
        return res.json({ success: true, message: `課程已轉讓予 ${targetMember.name}（過戶 ${toTransfer.length} 堂未上場次），轉讓費 NT$${COURSE_TRANSFER_FEE} 請館方現場收取` });
      }

      res.status(400).json({ error: 'UNKNOWN_TYPE' });
    } catch (err) { res.status(500).json({ error: 'SERVER_ERROR', message: err.message }); }
  }
);

// ══════════════════════════════════════════════════════
// POST /course-adjustments/requests/:id/reject - 拒絕
// ══════════════════════════════════════════════════════
router.post('/requests/:id/reject',
  authenticate, requireManagerOrStation,
  async (req, res) => {
    try {
      const db = getDb();
      const reqDoc = await db.collection('courseAdjustmentRequests').doc(req.params.id).get();
      if (!reqDoc.exists) return res.status(404).json({ error: 'NOT_FOUND' });
      const request = reqDoc.data();
      if (request.status !== 'pending') return res.status(400).json({ error: 'ALREADY_PROCESSED', message: '此申請已處理' });

      await reqDoc.ref.update({
        status: 'rejected',
        rejectReason: req.body.reason || '',
        rejectedBy: req.staff.id, rejectedByName: req.staff.name, rejectedAt: new Date(), updatedAt: new Date(),
      });

      // 退費申請被退回 → 解除凍結（refundPending），會員恢復課程學員資格與請假/補課等操作
      if (request.type === 'refund') {
        const snap = await db.collection(COLLECTIONS.COURSE_ENROLLMENTS)
          .where('courseId', '==', request.courseId).where('memberId', '==', request.memberId).get();
        const batch = db.batch();
        const now = new Date();
        snap.docs.filter(d => d.data().refundPending === true)
          .forEach(d => batch.update(d.ref, { refundPending: false, refundRequestId: null, updatedAt: now }));
        await batch.commit();
      }
      // 暫停申請被退回 → 解除凍結（pausePending），恢復課程學員資格與請假等操作
      if (request.type === 'pause') {
        const snap = await db.collection(COLLECTIONS.COURSE_ENROLLMENTS)
          .where('courseId', '==', request.courseId).where('memberId', '==', request.memberId).get();
        const batch = db.batch();
        const now = new Date();
        snap.docs.filter(d => d.data().pausePending === true)
          .forEach(d => batch.update(d.ref, { pausePending: false, pauseRequestId: null, updatedAt: now }));
        await batch.commit();
      }
      res.json({ success: true });
    } catch (err) { res.status(500).json({ error: 'SERVER_ERROR', message: err.message }); }
  }
);

// ══════════════════════════════════════════════════════
// POST /course-adjustments/enrollments/:enrollmentId/restore - 管理員手動恢復暫停
// ══════════════════════════════════════════════════════
router.post('/enrollments/:enrollmentId/restore',
  authenticate, requireManagerOrStation,
  async (req, res) => {
    try {
      const db = getDb();
      const enrollDoc = await db.collection(COLLECTIONS.COURSE_ENROLLMENTS).doc(req.params.enrollmentId).get();
      if (!enrollDoc.exists) return res.status(404).json({ error: 'NOT_FOUND' });
      const enrollment = enrollDoc.data();
      if (enrollment.pauseStatus !== 'paused') return res.status(400).json({ error: 'NOT_PAUSED', message: '此報名並非暫停狀態' });

      // 恢復範圍＝該會員此課程「所有」暫停中的未來場次（暫停核准時一次暫停整門課的未來堂數，
      // 原本只恢復單一 enrollmentId 會讓學員只回來一堂）。暫停時名額已釋放 → 恢復要重新佔位：
      // 先檢查每堂是否還有空位，任何一堂已被補滿就整批不恢復（避免只回來一部分），回傳哪幾堂額滿。
      const memberSnap = await db.collection(COLLECTIONS.COURSE_ENROLLMENTS).where('memberId', '==', enrollment.memberId).get();
      const today = taiwanToday();
      const paused = memberSnap.docs.filter(d => {
        const x = d.data();
        return x.courseId === enrollment.courseId && x.pauseStatus === 'paused';
      });
      const futurePaused = paused.filter(d => (d.data().date || '') >= today);
      const sessionDocs = {};
      for (const d of futurePaused) {
        const sid = d.data().sessionId;
        if (sid && !sessionDocs[sid]) sessionDocs[sid] = await db.collection(COLLECTIONS.COURSE_SESSIONS || 'courseSessions').doc(sid).get();
      }
      const fullDates = [];
      futurePaused.forEach(d => {
        const x = d.data();
        if (!x.pausedSeatReleased) return; // 舊資料（釋放名額政策上線前暫停的）名額從未釋放，不需再檢查/佔位
        const sd = sessionDocs[x.sessionId];
        if (sd?.exists && (sd.data().enrolledCount || 0) >= (sd.data().maxStudents || 0)) fullDates.push(x.date);
      });
      if (fullDates.length) {
        return res.status(409).json({ error: 'SESSION_FULL', message: `以下場次名額已被補滿，暫無法恢復：${fullDates.sort().join('、')}。請先調整該堂名單（如取消補課/試上）再恢復` });
      }

      const now = new Date();
      let restored = 0;
      for (const d of paused) {
        const x = d.data();
        await d.ref.update({ pauseStatus: null, restoredAt: now, restoredBy: req.staff.id, pausedSeatReleased: false, updatedAt: now });
        if (x.pausedSeatReleased && (x.date || '') >= today && x.sessionId) {
          const sRef = db.collection(COLLECTIONS.COURSE_SESSIONS || 'courseSessions').doc(x.sessionId);
          const sDoc = await sRef.get();
          if (sDoc.exists) await sRef.update({ enrolledCount: (sDoc.data().enrolledCount || 0) + 1, updatedAt: now });
        }
        restored++;
      }
      try { await courseRegistrationService.updateHeaderPauseStatus(db, enrollment.memberId, enrollment.courseId, null); }
      catch (e) { console.error('header pauseStatus 同步失敗（恢復）', e.message); }
      try { await require('../services/coursePauseService').markCreditsRestored(db, enrollment.memberId, enrollment.courseId); }
      catch (e) { console.error('暫停餘額標記恢復失敗', e.message); }
      res.json({ success: true, restored, message: `課程已恢復（${restored} 堂），學員已重新加回場次名單` });
    } catch (err) { res.status(500).json({ error: 'SERVER_ERROR', message: err.message }); }
  }
);

// ══════════════════════════════════════════════════════
// 暫停回課（下期回來）：GET /pause-credits 清單、POST /pause-credits/:id/arrange 安排（apply:false 先預覽）
// ══════════════════════════════════════════════════════
router.get('/pause-credits', authenticate, requireManagerOrStation, async (req, res) => {
  try {
    const db = getDb();
    const snap = await db.collection('coursePauseCredits').get();
    const gymId = req.staff?.role === 'super_admin' ? (req.query.gymId || null) : (req.staff?.gymId || null);
    const status = req.query.status || null;
    const credits = snap.docs.map(d => ({ id: d.id, ...d.data() }))
      .filter(c => (!gymId || c.gymId === gymId) && (!status || c.status === status) && (status || !['restored'].includes(c.status)))
      .sort((a, b) => (b.createdAt?._seconds || 0) - (a.createdAt?._seconds || 0));
    res.json({ credits });
  } catch (err) { res.status(500).json({ error: 'SERVER_ERROR', message: err.message }); }
});

router.post('/pause-credits/:id/arrange', authenticate, requireManagerOrStation, async (req, res) => {
  try {
    const result = await require('../services/coursePauseService').arrangeResume({
      creditId: req.params.id, targetCourseId: req.body.targetCourseId, startDate: req.body.startDate,
      apply: req.body.apply === true, staff: req.staff,
    });
    res.json(result);
  } catch (err) {
    if (err.code) return res.status(err.status || 400).json({ error: err.code, message: err.message });
    res.status(500).json({ error: 'SERVER_ERROR', message: err.message });
  }
});

module.exports = router;

// ── GET /course-adjustments/member/:memberId - 查詢會員申請紀錄 ──
router.get('/member/:memberId', authenticateAny, async (req, res) => {
  try {
    const db = getDb();
    const { memberId } = req.params;
    // 會員只能查自己或子會員的
    const deny = await checkMemberOwnership(req.member, memberId, { onMissing: 403 });
    if (deny) return res.status(deny.status).json(deny.body);
    const snap = await db.collection(COLLECTIONS.COURSE_ADJUSTMENTS || 'courseAdjustmentRequests')
      .where('memberId', '==', memberId).get();
    const requests = snap.docs.map(d => stripProof({ id: d.id, ...d.data() }))
      .sort((a, b) => (b.createdAt?._seconds || 0) - (a.createdAt?._seconds || 0));
    res.json({ requests });
  } catch(err) { res.status(500).json({ error: 'SERVER_ERROR', message: err.message }); }
});
