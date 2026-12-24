/**
 * 分期付款 Service
 *
 * 規則：
 * - 適用範圍：課程報名、定期票購買
 * - 期數與每期金額自由輸入（不限平均分攤）
 * - 收款方式：linepay / jkopay / taiwanpay / transfer / cash（館方人工記帳，非自動扣款）
 * - 逾期未繳當期款項 → 暫停入場資格，並寄送Email提醒/逾期通知
 */
const { taiwanToday } = require('../utils/taiwanDate');
const { getDb, COLLECTIONS } = require('../config/firebase');
const dayjs = require('dayjs');
const { v4: uuidv4 } = require('uuid');

const VALID_PAYMENT_METHODS = ['linepay', 'jkopay', 'taiwanpay', 'transfer', 'cash'];
// 中文標籤（供會員回報通知內文／待辦清單顯示共用，避免各處各自重複定義一份）
const PAYMENT_METHOD_LABEL = { linepay: 'LinePay', jkopay: '街口支付', taiwanpay: '台灣Pay', transfer: '轉帳', cash: '現金' };

// ── 由「課程/票種的分期規則」+ 總價 + 起始日 產出各期 {amount,dueDate} ──
// config = { enabled, periods:[{ percent, dueOffsetDays }] }；percent 為佔總價比例(合計≈100)，
// 金額四捨五入、最後一期吸收餘數以確保合計＝總價；到期日＝起始日 + dueOffsetDays。
const buildPeriodsFromConfig = (config, totalPrice, startDateStr) => {
  const dayjs = require('dayjs');
  const periods = (config?.periods || []).filter(p => (Number(p.percent) || 0) > 0);
  if (periods.length < 2 || !(totalPrice > 0)) return null;
  const start = startDateStr || taiwanToday();
  let allocated = 0;
  return periods.map((p, i) => {
    const isLast = i === periods.length - 1;
    const amount = isLast ? (totalPrice - allocated) : Math.round(totalPrice * (Number(p.percent) || 0) / 100);
    allocated += amount;
    return { amount, dueDate: dayjs(start).add(Number(p.dueOffsetDays) || 0, 'day').format('YYYY-MM-DD') };
  });
};

// ── 課程分期專用：到期日改用「第幾堂課」而非天數（2026-09 起，僅課程使用；定期票分期仍用上面
// buildPeriodsFromConfig 的天數制，兩者刻意分開、互不影響）。
// config = { enabled, periods:[{ percent, dueAtSession }] }；dueAtSession：0＝報名當天、
// N(>=1)＝該次報名「未來場次」清單中第N堂課的日期（依日期升冪排序、已取消場次不列入；
// 超出實際堂數時夾在最後一堂，避免設定值大於總堂數時出錯）。
// sessionDates：該次報名對應的場次日期陣列（YYYY-MM-DD 字串，需已按日期升冪排序）。
const buildCoursePeriodsFromConfig = (config, totalPrice, enrollDateStr, sessionDates) => {
  const periods = (config?.periods || []).filter(p => (Number(p.percent) || 0) > 0);
  if (periods.length < 2 || !(totalPrice > 0)) return null;
  const enrollDate = enrollDateStr || taiwanToday();
  const dates = Array.isArray(sessionDates) ? sessionDates.filter(Boolean) : [];
  let allocated = 0;
  return periods.map((p, i) => {
    const isLast = i === periods.length - 1;
    const amount = isLast ? (totalPrice - allocated) : Math.round(totalPrice * (Number(p.percent) || 0) / 100);
    allocated += amount;
    const n = Number(p.dueAtSession) || 0;
    const dueDate = (n <= 0 || dates.length === 0) ? enrollDate : dates[Math.min(n, dates.length) - 1];
    return { amount, dueDate };
  });
};

// 續約分期：前 n-1 期照原價比例、續約折扣的差價全部集中在最後一期扣掉。
// 例：半年票 7600、9折(6840)、3期(40/40/20%) → 3040/3040/760 → 折後 3040/3040/(6840-6080)=760
//     使用者確認之例（第1期2534/第2期2533/第3期1773）為早期 round 的另一組比例；本函式一律「前期原價、末期吸收折扣」。
const buildRenewalPeriods = (config, fullPrice, renewalPrice, startDateStr) => {
  const dayjs = require('dayjs');
  const periods = (config?.periods || []).filter(p => (Number(p.percent) || 0) > 0);
  if (periods.length < 2 || !(renewalPrice > 0)) return null;
  const start = startDateStr || taiwanToday();
  let allocated = 0;
  return periods.map((p, i) => {
    const isLast = i === periods.length - 1;
    // 末期 = 續約總價 - 前面各期(照原價比例)已分配；夾在 [0, renewalPrice] 內
    const raw = isLast ? (renewalPrice - allocated) : Math.round(fullPrice * (Number(p.percent) || 0) / 100);
    const amount = Math.max(0, raw);
    allocated += amount;
    return { amount, dueDate: dayjs(start).add(Number(p.dueOffsetDays) || 0, 'day').format('YYYY-MM-DD') };
  });
};

// ── 分期繳款記帳 ──────────────────────────────────────────────────
// 每期繳款記一筆 transactions（進營收/結算）。認列日：
//   課程＝預收，認列在最後一堂（plan.recognitionDate）；定期票＝收款日即時（recognitionDate=null→paidAt）
const recordInstallmentRevenue = async (db, plan, period, paymentMethod, staffId = null, staffName = '') => {
  if (!plan.gymId) return null;   // 無館別不記（避免壞報表）；舊 manual 計畫可能無 gymId
  const { recordTransaction } = require('../utils/revenueLedger');
  const recognitionDate = plan.relatedType === 'course' ? (plan.recognitionDate || null) : null;
  return recordTransaction(db, {
    gymId: plan.gymId,
    type: plan.relatedType,        // 'course' | 'pass'（沿用 revenue 既有歸類）
    totalAmount: period.amount,
    paymentMethod: paymentMethod || 'cash',
    memberId: plan.memberId,
    memberName: plan.memberName || '',
    relatedId: plan.relatedId || plan.id,
    notes: `分期-${plan.itemName}（第${period.seq}/${(plan.installments || []).length}期）`,
    staffId, staffName,
    recognitionDate,
  });
};

// ── 現金收款 → 今日結帳「現金補入」加減項 ─────────────────────────
// 課程分期的營收認列在最後一堂（recognitionDate），不會進當天結帳的現金統計；櫃檯收的現金必須靠
// 加減項補進抽屜現金（2026-10-16 莊曜安第一期現金漏記）。定期票（relatedType:'pass'）收款日即時認列，
// 現金已由結帳的 pass 交易統計算入，再記加減項會重複，故只處理課程。非現金由 recordDepositMovement 略過。
const recordInstallmentCashAdjustment = async (plan, amount, paymentMethod, label) => {
  if (plan.relatedType !== 'course' || !plan.gymId) return;
  try {
    await require('./paymentRecording').recordDepositMovement({
      gymId: plan.gymId, amount, sign: '+', type: '現金補入', paymentMethod,
      note: `${plan.memberName || ''} ${plan.itemName} 分期${label}（現金）`.trim(),
      refId: plan.id,
    });
  } catch (e) { console.error('[分期] 現金加減項記錄失敗', e.message); }
};

// ── 建立分期付款計畫 ──────────────────────────────────────────────
const createInstallmentPlan = async ({ memberId, memberName, gymId, relatedType, relatedId, itemName, recognitionDate, installments, firstPaymentMethod, staffId, staffName, skipFirstRevenue = false }) => {
  if (!['course', 'pass'].includes(relatedType)) {
    throw { code: 'INVALID_TYPE', message: 'relatedType 必須為 course 或 pass' };
  }
  if (!Array.isArray(installments) || installments.length < 2) {
    throw { code: 'INVALID_INSTALLMENTS', message: '分期至少需要2期，否則請使用一般付款' };
  }
  for (const i of installments) {
    if (!i.amount || i.amount <= 0) throw { code: 'INVALID_AMOUNT', message: '每期金額必須大於0' };
    if (!i.dueDate) throw { code: 'INVALID_DUE_DATE', message: '請輸入每期到期日' };
  }

  const db = getDb();
  const planId = uuidv4();
  const now = new Date();
  const totalAmount = installments.reduce((sum, i) => sum + i.amount, 0);

  const periods = installments.map((i, idx) => ({
    seq: idx + 1,
    amount: i.amount,
    dueDate: i.dueDate,
    status: 'pending',
    paidAt: null,
    paymentMethod: null,
    note: i.note || '',
  }));
  // 第一期自動收款（簽約當下收頭款）
  if (firstPaymentMethod) {
    periods[0] = { ...periods[0], status: 'paid', paidAt: now, paymentMethod: firstPaymentMethod, paidBy: staffId || null };
  }

  const plan = {
    id: planId,
    memberId, memberName,
    gymId: gymId || null,
    relatedType, relatedId, itemName,
    // 課程＝最後一堂認列；定期票＝收款日即時（不存 recognitionDate）
    recognitionDate: relatedType === 'course' ? (recognitionDate || null) : null,
    totalAmount,
    installments: periods,
    status: periods.every(p => p.status === 'paid') ? 'completed' : 'active',
    createdBy: staffId,
    createdAt: now,
    updatedAt: now,
  };

  await db.collection(COLLECTIONS.INSTALLMENT_PLANS).doc(planId).set(plan);
  // 第一期營收記帳
  // skipFirstRevenue：線上付款（paymentService.handleCallback 已依付款金額記帳）時避免首期重複記帳
  if (firstPaymentMethod && !skipFirstRevenue) {
    try { await recordInstallmentRevenue(db, plan, periods[0], firstPaymentMethod, staffId, staffName); }
    catch (e) { console.error('[分期] 第一期記帳失敗', e.message); }
  }
  return plan;
};

// ── 取消分期計畫 + 沖銷已繳期營收 ──────────────────────────────────
// 供入場取消（buy_pass 分期 / 續約分期）共用：作廢計畫，並把「已 paid 各期」認列過的營收
// 逐期記負向 refund 沖銷（否則已取消的分期入場仍留 completed 交易 → 營收報表多算）。
// 冪等：已 cancelled 的計畫直接返回、不重複沖銷。
// skipPaidReversal：課程退費專用（2026-08-09）——課程退費有自己一套更精細的退款計算
// （剩餘堂數×手續費率，且退款上限＝實收金額），已繳期數的沖銷由那筆 course_refund 交易處理，
// 這裡只需要把「還沒繳的期數」作廢即可，不能再重複沖銷一次已繳期數，否則會雙重退款。
const cancelInstallmentPlan = async (db, planId, { reason = '取消', skipPaidReversal = false } = {}) => {
  if (!planId) return { reversed: 0, periods: 0 };
  const ref = db.collection(COLLECTIONS.INSTALLMENT_PLANS).doc(planId);
  const doc = await ref.get();
  if (!doc.exists) return { reversed: 0, periods: 0 };
  const plan = doc.data();
  if (plan.status === 'cancelled') return { reversed: 0, periods: 0 }; // 冪等，避免重複沖銷
  const now = new Date();
  const { recordTransaction } = require('../utils/revenueLedger');
  let reversed = 0, periods = 0;
  for (const p of (plan.installments || [])) {
    if (!skipPaidReversal && p.status === 'paid' && plan.gymId && p.amount > 0) {
      await recordTransaction(db, {
        gymId: plan.gymId, type: 'refund', totalAmount: -Math.abs(p.amount),
        paymentMethod: p.paymentMethod || 'cash',
        memberId: plan.memberId, memberName: plan.memberName || '',
        relatedId: plan.relatedId || plan.id,
        notes: `分期取消沖銷-${plan.itemName}（第${p.seq}期）`,
        recognitionDate: plan.relatedType === 'course' ? (plan.recognitionDate || null) : null,
      }).catch(() => {});
      reversed += p.amount; periods++;
    }
  }
  await ref.update({ status: 'cancelled', cancelledAt: now, cancelReason: reason, updatedAt: now });
  return { reversed, periods };
};

// ── 標記某期已繳款 ────────────────────────────────────────────────
const markInstallmentPaid = async ({ planId, seq, paymentMethod, staffId, staffName, note, skipCashAdjustment = false }) => {
  if (!VALID_PAYMENT_METHODS.includes(paymentMethod)) {
    throw { code: 'INVALID_PAYMENT_METHOD', message: '付款方式不正確' };
  }
  const db = getDb();
  const ref = db.collection(COLLECTIONS.INSTALLMENT_PLANS).doc(planId);
  const doc = await ref.get();
  if (!doc.exists) throw { code: 'NOT_FOUND', message: '找不到此分期計畫' };

  const plan = doc.data();
  const target = plan.installments.find(i => i.seq === seq);
  if (!target) throw { code: 'INSTALLMENT_NOT_FOUND', message: '找不到此期數' };
  if (target.status === 'paid') throw { code: 'ALREADY_PAID', message: '此期已繳款，無需重複操作' };

  const now = new Date();
  // note：選填，供轉帳時記匯款銀行等備註（供之後對帳／稽核，不影響金流計算）
  const updatedInstallments = plan.installments.map(i =>
    i.seq === seq ? { ...i, status: 'paid', paidAt: now, paymentMethod, paidBy: staffId, note: note || i.note || '' } : i
  );
  const allPaid = updatedInstallments.every(i => i.status === 'paid');
  // 仍有其他期逾期/已過到期未繳 → 維持 overdue（避免補一期就解除入場限制）
  const today = dayjs().format('YYYY-MM-DD');
  const stillOverdue = updatedInstallments.some(i =>
    i.status !== 'paid' && (i.status === 'overdue' || i.dueDate < today)
  );

  const newStatus = allPaid ? 'completed' : (stillOverdue ? 'overdue' : 'active');
  await ref.update({
    installments: updatedInstallments,
    status: newStatus,
    updatedAt: now,
  });

  // 本期繳款記帳（進營收/結算）：課程認列最後一堂、定期票收款日
  try {
    const paidPeriod = updatedInstallments.find(i => i.seq === seq);
    await recordInstallmentRevenue(db, { ...plan, installments: updatedInstallments }, paidPeriod, paymentMethod, staffId, staffName);
  } catch (e) { console.error('[分期] 繳款記帳失敗', e.message); }
  const paidNow = updatedInstallments.find(i => i.seq === seq);
  // skipCashAdjustment：呼叫端（如待收款確認）已自行寫入「現金補入」時略過，避免抽屜現金重複加
  if (!skipCashAdjustment) await recordInstallmentCashAdjustment(plan, paidNow?.amount, paymentMethod, `第${seq}期`);

  // ⚠ 回傳的 plan.status 務必用剛算好的 newStatus，不能沿用更新前讀出的舊 plan.status
  // （2026-08-09 修：先前回傳一律是舊值，資料庫本身寫得對，只有回傳給呼叫端的這份資料是舊的）
  return { allPaid, plan: { ...plan, installments: updatedInstallments, status: newStatus } };
};

// ── 會員自行回報某期已繳款（2026-09-18 新增）─────────────────────────
// 純「通知館方核對」用途，不等於真的確認收款——不動 status/paidAt/paymentMethod（那些只有
// 管理員實際呼叫 markInstallmentPaid 才會設定），只在該期附註 memberReported 供館方核對時
// 參考（例如金額對不上原訂期數就要先確認是不是搞錯期數），並發一則站內通知給同館管理員。
// requestingMember：會員登入時的 req.member；員工代為登記時傳 null 跳過擁有權檢查。
const reportMemberPayment = async ({ planId, seq, requestingMember, paymentMethod, note }) => {
  if (!VALID_PAYMENT_METHODS.includes(paymentMethod)) {
    throw { status: 400, code: 'INVALID_PAYMENT_METHOD', message: '付款方式不正確' };
  }
  const db = getDb();
  const ref = db.collection(COLLECTIONS.INSTALLMENT_PLANS).doc(planId);
  const doc = await ref.get();
  if (!doc.exists) throw { status: 404, code: 'NOT_FOUND', message: '找不到此分期計畫' };
  const plan = doc.data();

  if (requestingMember) {
    const { checkMemberOwnership } = require('../utils/memberOwnership');
    const deny = await checkMemberOwnership(requestingMember, plan.memberId, { message: '只能回報自己或子女的分期繳款' });
    if (deny) throw { status: deny.status, code: deny.body.error, message: deny.body.message };
  }
  if (plan.status === 'cancelled') throw { status: 400, code: 'PLAN_CANCELLED', message: '此分期計畫已取消' };
  if (plan.status === 'completed') throw { status: 400, code: 'ALREADY_PAID', message: '此分期計畫已結清，無需回報' };

  const target = (plan.installments || []).find(i => i.seq === seq);
  if (!target) throw { status: 404, code: 'INSTALLMENT_NOT_FOUND', message: '找不到此期數' };
  if (target.status === 'paid') throw { status: 400, code: 'ALREADY_PAID', message: '此期已確認收款，無需重複回報' };

  const now = new Date();
  const memberReported = { paymentMethod, note: note || '', reportedAt: now };
  const updatedInstallments = plan.installments.map(i =>
    i.seq === seq ? { ...i, memberReported } : i
  );
  await ref.update({ installments: updatedInstallments, updatedAt: now });

  // 通知同館管理員（沿用單一入口 notifyGymManagers；失敗不阻斷回報本身）
  try {
    const notificationService = require('./notificationService');
    await notificationService.notifyGymManagers({
      gymId: plan.gymId,
      type: 'installment_payment_reported',
      title: '分期繳款回報',
      body: `${plan.memberName} 回報「${plan.itemName}」第 ${seq}/${(plan.installments || []).length} 期已繳款 · ${PAYMENT_METHOD_LABEL[paymentMethod] || paymentMethod}${note ? `・${note}` : ''}，請核對後至分期付款頁確認收款`,
      referenceId: planId, referenceType: 'installmentPlan',
      link: `/staff/installments?plan=${planId}&seq=${seq}`,
    });
  } catch (e) { console.error('[分期] 會員回報通知失敗', e.message); }

  return { plan: { ...plan, installments: updatedInstallments } };
};

// ── 整筆標記一次繳清（實際上已一次性收款，非依原訂各期時間分次繳，管理員直接登記結清）───
// 未繳清的各期一次性標記為已繳（各自沿用原金額分開記帳，稽核可對到原分期金額）、計畫狀態→completed，
// 一旦 completed，sendInstallmentReminders 的查詢條件（status in ['active','overdue']）本就不會再選到
// 這筆計畫，不會再發任何到期/逾期提醒信或管理員預警——不需要另外處理「停止通知」。
const markInstallmentPlanPaidInFull = async ({ planId, paymentMethod, staffId, staffName, note }) => {
  if (!VALID_PAYMENT_METHODS.includes(paymentMethod)) {
    throw { code: 'INVALID_PAYMENT_METHOD', message: '付款方式不正確' };
  }
  const db = getDb();
  const ref = db.collection(COLLECTIONS.INSTALLMENT_PLANS).doc(planId);
  const doc = await ref.get();
  if (!doc.exists) throw { code: 'NOT_FOUND', message: '找不到此分期計畫' };
  const plan = doc.data();
  if (plan.status === 'cancelled') throw { code: 'PLAN_CANCELLED', message: '此分期計畫已取消，無法標記繳清' };
  if (plan.status === 'completed') throw { code: 'ALREADY_PAID', message: '此分期計畫已結清，無需重複操作' };

  const now = new Date();
  const unpaid = (plan.installments || []).filter(i => i.status !== 'paid');
  if (!unpaid.length) throw { code: 'ALREADY_PAID', message: '此分期計畫已結清，無需重複操作' };

  const updatedInstallments = plan.installments.map(i =>
    i.status === 'paid' ? i : { ...i, status: 'paid', paidAt: now, paymentMethod, paidBy: staffId, markedPaidInFull: true }
  );

  await ref.update({
    installments: updatedInstallments, status: 'completed', updatedAt: now,
    paidInFullAt: now, paidInFullBy: staffId, paidInFullByName: staffName || '', paidInFullNote: note || null,
  });

  // 逐一補記帳（僅未繳清的期數；已繳的期數在各自繳款當下早已記過，不重複記）
  let recordedCount = 0;
  for (const p of unpaid) {
    try {
      const period = updatedInstallments.find(i => i.seq === p.seq);
      await recordInstallmentRevenue(db, { ...plan, installments: updatedInstallments }, period, paymentMethod, staffId, staffName);
      recordedCount++;
    } catch (e) { console.error(`[分期] 一次繳清記帳失敗 plan=${planId} seq=${p.seq}`, e.message); }
  }

  const unpaidTotal = unpaid.reduce((sum, p) => sum + (Number(p.amount) || 0), 0);
  await recordInstallmentCashAdjustment(plan, unpaidTotal, paymentMethod, '一次繳清');

  return { plan: { ...plan, installments: updatedInstallments, status: 'completed' }, recordedCount };
};

// ── 每日批次：將已過到期日但未繳款的期數標記為逾期 ─────────────────
// （手動觸發版本，未來可接外部排程定時呼叫）
const runOverdueCheck = async () => {
  const db = getDb();
  const today = dayjs().format('YYYY-MM-DD');
  const snap = await db.collection(COLLECTIONS.INSTALLMENT_PLANS)
    .where('status', '==', 'active').get();

  let overdueCount = 0;
  const batch = db.batch();

  snap.docs.forEach(doc => {
    const plan = doc.data();
    let changed = false;
    const updatedInstallments = plan.installments.map(i => {
      if (i.status === 'pending' && i.dueDate < today) {
        changed = true;
        overdueCount++;
        return { ...i, status: 'overdue' };
      }
      return i;
    });
    if (changed) {
      batch.update(doc.ref, {
        installments: updatedInstallments,
        status: 'overdue',
        updatedAt: new Date(),
      });
    }
  });

  await batch.commit();
  return { overdueCount };
};

// ── 每日批次：寄送到期提醒（會員，到期前3天）、逾期通知（會員）、
//             管理員提前預警（到期前7天，站內通知）────────────────
const sendInstallmentReminders = async () => {
  const db = getDb();
  const emailService = require('./emailService');
  const memberService = require('./memberService');
  const today = dayjs().format('YYYY-MM-DD');
  const memberWarningDate = dayjs().add(3, 'day').format('YYYY-MM-DD');
  const adminWarningDate = dayjs().add(7, 'day').format('YYYY-MM-DD');

  const snap = await db.collection(COLLECTIONS.INSTALLMENT_PLANS)
    .where('status', 'in', ['active', 'overdue']).get();

  let reminderSent = 0, overdueSent = 0, adminNotified = 0;
  const { notifyGymManagers } = require('./notificationService');

  for (const doc of snap.docs) {
    const plan = doc.data();
    let member;
    try { member = await memberService.getMember(plan.memberId); } catch (e) { continue; }

    for (const i of plan.installments) {
      // 管理員提前預警（到期前7天，站內通知，不論會員是否有Email都會發）
      // 2026-09-12 清查發現：原本查全部 staff role in [...]、沒有依 gymId 過濾 gym_manager
      // ──士林的分期計畫也會誤通知到新竹的 gym_manager（反之亦然），與 dailySettlements.js/
      // products.js 同一種跨館通知洩漏，改呼叫共用函式正確依館別範圍（plan.gymId 為 null 的
      // 舊人工計畫沒有對應館別，只有 super_admin 會收到，符合「無館別歸屬」的合理預期）。
      if (i.status === 'pending' && i.dueDate >= today && i.dueDate <= adminWarningDate && !i.adminNotifiedAt) {
        try {
          await notifyGymManagers({
            gymId: plan.gymId || null,
            type: 'installment_upcoming', title: '分期付款即將到期',
            body: `${plan.memberName}「${plan.itemName}」第 ${i.seq}/${plan.installments.length} 期將於 ${i.dueDate} 到期（NT$${i.amount.toLocaleString()}）`,
            referenceId: plan.id, referenceType: 'installmentPlan', link: '/staff/installments',
          });
        } catch (e) { console.error(`[分期提醒] 管理員預警失敗 plan=${plan.id} seq=${i.seq}`, e.message); }
        i.adminNotifiedAt = new Date();
        adminNotified++;
      }

      if (!member.email) continue;

      // 單筆 Email 失敗只記 log、不中斷整批（不標 sentAt → 下次排程重試），並確保後面 notifBatch 仍會 commit
      if (i.status === 'pending' && i.dueDate >= today && i.dueDate <= memberWarningDate && !i.reminderSentAt) {
        try {
          await emailService.sendInstallmentDueReminder({
            email: member.email, memberName: plan.memberName, itemName: plan.itemName,
            seq: i.seq, totalSeq: plan.installments.length, amount: i.amount, dueDate: i.dueDate,
          });
          i.reminderSentAt = new Date();
          reminderSent++;
        } catch (e) { console.error(`[分期提醒] 到期提醒寄送失敗 plan=${plan.id} seq=${i.seq}`, e.message); }
      }
      if (i.status === 'overdue' && !i.overdueSentAt) {
        try {
          await emailService.sendInstallmentOverdueNotice({
            email: member.email, memberName: plan.memberName, itemName: plan.itemName,
            seq: i.seq, totalSeq: plan.installments.length, amount: i.amount, dueDate: i.dueDate,
          });
          i.overdueSentAt = new Date();
          overdueSent++;
        } catch (e) { console.error(`[分期提醒] 逾期通知寄送失敗 plan=${plan.id} seq=${i.seq}`, e.message); }
      }
    }
    await doc.ref.update({ installments: plan.installments, updatedAt: new Date() });
  }

  return { reminderSent, overdueSent, adminNotified };
};

// ── 確認會員是否因分期逾期被限制入場（供 checkinService 呼叫）──────
const hasOverdueInstallment = async (memberId) => {
  const db = getDb();
  const snap = await db.collection(COLLECTIONS.INSTALLMENT_PLANS)
    .where('memberId', '==', memberId)
    .where('status', '==', 'overdue')
    .limit(1).get();
  return !snap.empty;
};

// ── 查詢會員所有分期計畫 ──────────────────────────────────────────
const getMemberInstallmentPlans = async (memberId) => {
  const db = getDb();
  // 不用 .orderBy('createdAt') 搭配 where（需複合索引，正式環境會 FAILED_PRECONDITION）→ 記憶體排序（同 getAllInstallmentPlans）
  const snap = await db.collection(COLLECTIONS.INSTALLMENT_PLANS)
    .where('memberId', '==', memberId)
    .get();
  const plans = snap.docs.map(d => ({ id: d.id, ...d.data() }));
  plans.sort((a, b) => (b.createdAt?._seconds || 0) - (a.createdAt?._seconds || 0));
  return plans;
};

// ── 查詢所有分期計畫（管理端，可篩選狀態）──────────────────────────
const getAllInstallmentPlans = async (status) => {
  const db = getDb();
  let ref = db.collection(COLLECTIONS.INSTALLMENT_PLANS);
  if (status) ref = ref.where('status', '==', status);
  const snap = await ref.get();
  const plans = snap.docs.map(d => ({ id: d.id, ...d.data() }));
  plans.sort((a, b) => (b.createdAt?._seconds || 0) - (a.createdAt?._seconds || 0));
  // 補上「經手人姓名」（各期 paidBy 只存員工 id），供分期頁點已繳期別看付款資訊
  try {
    const ids = [...new Set(plans.flatMap(p => (p.installments || []).map(i => i.paidBy).filter(Boolean)))];
    if (ids.length) {
      const docs = await db.getAll(...ids.map(id => db.collection('staff').doc(id)));
      const names = {}; docs.forEach(d => { if (d.exists) names[d.id] = d.data().name || ''; });
      plans.forEach(p => (p.installments || []).forEach(i => { if (i.paidBy && names[i.paidBy]) i.paidByName = names[i.paidBy]; }));
    }
  } catch (e) { console.error('[分期] 補經手人姓名失敗（不影響列表）:', e.message); }
  return plans;
};

// 某分期計畫的付款佐證（轉帳單：銀行／末五碼／匯款日／實收；線上付款單）——點開已繳期別時才查
const getInstallmentPaymentInfo = async (planId) => {
  const db = getDb();
  const doc = await db.collection(COLLECTIONS.INSTALLMENT_PLANS).doc(planId).get();
  if (!doc.exists) throw { code: 'NOT_FOUND', message: '找不到此分期計畫' };
  const plan = doc.data();
  const ms = (t) => (t?.toMillis ? t.toMillis() : (t?._seconds ? t._seconds * 1000 : null));
  const transfers = [];
  if (plan.relatedType === 'course' && plan.memberId) {
    // 轉帳單掛在「報名」上（refId＝報名 id）：先找此會員此課程的報名，再取其轉帳單
    const enr = await db.collection('courseEnrollments').where('memberId', '==', plan.memberId).where('courseId', '==', plan.relatedId).get();
    const enrIds = new Set(enr.docs.map(d => d.id));
    if (enrIds.size) {
      const snap = await db.collection('transferRecords').where('memberId', '==', plan.memberId).get();
      snap.docs.map(d => d.data())
        .filter(t => t.orderType === 'course' && enrIds.has(t.refId) && t.status !== 'rejected')
        .forEach(t => transfers.push({ id: t.id, status: t.status, orderName: t.orderName || t.courseName || '', amount: t.amount ?? null,
          confirmedAmount: t.confirmedAmount ?? null, paidAmount: t.paidAmount ?? null, bankName: t.bankName || null, bankLastFive: t.bankLastFive || null,
          paymentDate: t.paymentDate || null, submittedAt: ms(t.submittedAt), confirmedAt: ms(t.confirmedAt), notes: t.notes || '' }));
    }
  }
  const paySnap = plan.memberId ? await db.collection('payments').where('memberId', '==', plan.memberId).get() : { docs: [] };
  const payments = paySnap.docs.map(d => d.data()).filter(p => p.orderRef?.planId === planId && p.status === 'paid')
    .map(p => ({ id: p.id, provider: p.provider, amount: p.amount, seq: p.orderRef?.seq || null, paidAt: ms(p.paidAt), providerTxnId: p.providerTxnId || null }));
  return { transfers, payments };
};

module.exports = {
  getInstallmentPaymentInfo,
  buildPeriodsFromConfig,
  buildCoursePeriodsFromConfig,
  buildRenewalPeriods,
  createInstallmentPlan,
  cancelInstallmentPlan,
  markInstallmentPaid,
  reportMemberPayment,
  markInstallmentPlanPaidInFull,
  runOverdueCheck,
  sendInstallmentReminders,
  hasOverdueInstallment,
  getMemberInstallmentPlans,
  getAllInstallmentPlans,
  VALID_PAYMENT_METHODS,
  PAYMENT_METHOD_LABEL,
};
