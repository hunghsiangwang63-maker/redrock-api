/**
 * 統一付款服務（Phase 0 骨架）
 *
 * 生命週期：pending →(callback 成功)→ paid →(可)→ refunded
 *                      └(失敗/逾時/取消)→ failed | expired | cancelled
 *
 * 只有「pending → paid」那一刻（冪等）才會：
 *   1) 執行 orderHandlers[orderType] 完成業務動作
 *   2) 呼叫既有 recordTransaction() 寫入統一營收帳
 *
 * 新增 gateway：在 adapters 註冊一個實作 createPayment/verifyCallback 的 adapter 即可。
 * 新增收費類型：在 orderHandlers / TYPE_MAP 註冊對應 orderType。
 */
const { getDb, COLLECTIONS } = require('../config/firebase');
const { recordTransaction } = require('../utils/revenueLedger');
const { v4: uuidv4 } = require('uuid');
const dayjs = require('dayjs');

const adapters = {
  mock: require('./paymentAdapters/mock'),
  linepay: require('./paymentAdapters/linepay'),     // 待各館填 Channel 金鑰（可運作）
  jkopay: require('./paymentAdapters/jkopay'),       // 骨架：待街口整合手冊 + 金鑰
  taiwanpay: require('./paymentAdapters/taiwanpay'), // 骨架：待收單銀行 API + 金鑰
};

// 課程分期：找出此報名對應、且「第一期尚未繳」的分期計畫（會員自助報名選分期時，第一期留 pending 待付款）
async function findCourseFirstPeriodPlan(db, enrollment) {
  if (!enrollment?.memberId || !enrollment?.courseId) return null;
  const snap = await db.collection('installmentPlans').where('memberId', '==', enrollment.memberId).get();
  const plans = snap.docs.map(d => d.data()).filter(p =>
    p.relatedType === 'course' && p.relatedId === enrollment.courseId && p.status !== 'cancelled'
    && (p.installments || [])[0]?.status === 'pending');
  plans.sort((a, b) => (b.createdAt?.toMillis?.() || 0) - (a.createdAt?.toMillis?.() || 0));
  return plans[0] || null;
}

const postEffects = () => require('./postPaymentEffects');

// 各 orderType 在「付款成功」時要完成的業務動作。
// 回傳可含 { relatedId } 供記帳關聯。Phase 0 先放 mock；真實流程於 Phase 1+ 插入。
const orderHandlers = {
  mock: async (_db, _payment) => ({ ok: true }),
  competition: async (db, payment) => {
    const regId = payment.orderRef?.registrationId;
    if (!regId) return { ok: false };
    await db.collection('competitionRegistrations').doc(regId).update({
      paymentStatus: 'confirmed', paymentMethod: postEffects().ledgerMethod(payment.provider),
      paidAmount: payment.amount, paidAt: new Date(), paidVia: payment.provider, paidOnline: true, paymentId: payment.id, updatedAt: new Date(),
    });
    // 營收（預收、認列比賽前一天）與確認信：與櫃檯確認收款共用同一份；通用記帳略過
    await postEffects().afterCompetitionPaymentConfirmed(db, regId);
    return { relatedId: regId, skipLedger: true };
  },
  experience: async (db, payment) => {
    const id = payment.orderRef?.bookingId;
    if (!id) return { ok: false };
    const ref = db.collection('experienceBookings').doc(id);
    const before = (await ref.get()).data() || {};
    await ref.update({
      status: 'confirmed', paymentStatus: 'confirmed', paymentMethod: postEffects().ledgerMethod(payment.provider),
      paidVia: payment.provider, paidOnline: true, paidAmount: payment.amount, paidAt: new Date(),
      paymentId: payment.id, confirmedAt: new Date(), confirmedByName: '線上付款', updatedAt: new Date(),
    });
    // 營收（認列活動日、扣保險）、發入場券、試上名單與確認信：與櫃檯確認收款共用同一份；通用記帳略過
    await postEffects().afterExperiencePaymentConfirmed(db, id, { staff: { id: null, name: '線上付款' }, wasAlreadyConfirmed: before.status === 'confirmed' });
    return { relatedId: id, skipLedger: true };
  },
  course: async (db, payment) => {
    const id = payment.orderRef?.enrollmentId;
    if (!id) return { ok: false };
    const method = postEffects().ledgerMethod(payment.provider);
    const ref = db.collection('courseEnrollments').doc(id);
    await ref.update({
      paymentStatus: 'confirmed', paymentMethod: method,
      paidVia: payment.provider, paidOnline: true, paidAmount: payment.amount, paidAt: new Date(),
      paymentId: payment.id, updatedAt: new Date(),
    });
    const en = (await ref.get()).data() || {};
    // 記帳：分期報名＝第一期標已繳（分期計畫自己以「最後一堂」認列）；一次付清＝課程費（不含工作坊保證金）認列在最後一堂
    if (payment.orderRef?.planId) {
      const installmentService = require('./installmentService');
      try { await installmentService.markInstallmentPaid({ planId: payment.orderRef.planId, seq: payment.orderRef.seq || 1, paymentMethod: method, staffId: null }); }
      catch (e) { if (e.code !== 'ALREADY_PAID') throw e; }
    } else {
      const fee = Math.max(0, Number(payment.amount) - (Number(en.depositAmount) || 0));
      if (fee > 0) {
        await recordTransaction(db, {
          gymId: payment.gymId, type: 'course', totalAmount: fee, paymentMethod: method,
          memberId: en.memberId, memberName: en.memberName || payment.memberName || '',
          relatedId: en.courseId, notes: `課程報名（線上付款）：${en.courseName || ''}`,
          recognitionDate: await postEffects().courseRecognitionDate(db, en.courseId).catch(() => null),
        });
      }
    }
    // 重疊補償、header 同步、保證金、含入場券、確認信：與櫃檯確認收款共用同一份
    await postEffects().afterCoursePaymentConfirmed(db, id, { fb: { memberId: payment.memberId, memberName: payment.memberName, gymId: payment.gymId } });
    return { relatedId: id, skipLedger: true };
  },
  pass: async (db, payment) => {
    const id = payment.orderRef?.passId;
    if (!id) return { ok: false };
    await db.collection('memberPasses').doc(id).update({
      paymentStatus: 'confirmed',
      paidVia: payment.provider, paidAmount: payment.amount, paidAt: new Date(),
      paymentId: payment.id, updatedAt: new Date(),
    });
    return { relatedId: id };
  },
  // 定期票「在家線上續約」（2026-08-24，見 docs/payment-integration-plan.md §11）：與 pass（購買全新
  // 定期票）不同——這裡是延長一張既有生效中的票，不需要入場/產生 QR。付款成功當下直接延長票期
  // （比照 checkin/flow.js confirmCheckIn 續約分支的延票邏輯，唯一差異是這裡沒有 checkIn 文件可附掛
  // 「待開發票」提示，改寫在票本身：lastOnlineRenewal.invoicePending=true，供下次掃碼/確認入場時
  // 提醒櫃檯補開紙本發票（見 checkin/eligibility.js getPendingRenewalInvoiceHint、
  // checkin/flow.js scanQrCode/confirmCheckIn、routes/invoices.js 開票後清除該旗標）。
  // 記帳交易由 handleCallback 通用段落處理（TYPE_MAP.pass_renewal → 'pass'），此處不重複記帳。
  pass_renewal: async (db, payment) => {
    const id = payment.orderRef?.passId;
    if (!id) return { ok: false };
    const passRef = db.collection('memberPasses').doc(id);
    const passDoc = await passRef.get();
    if (!passDoc.exists) return { ok: false };
    const cur = passDoc.data();
    const ptDoc = await db.collection('passTypes').doc(cur.passTypeId).get();
    const pt = ptDoc.exists ? ptDoc.data() : {};
    const { computeRenewedEndDate } = require('./checkin/eligibility');
    const newEndDate = computeRenewedEndDate(cur.endDate, pt);
    const before = { endDate: cur.endDate, credits: cur.credits ?? null, originalCredits: cur.originalCredits ?? null };
    // 分期續約：建分期計畫（首期＝本次線上付款，標已繳且不重複記帳；其餘各期日後繳）
    let renewPlan = null;
    if (payment.orderRef?.plan === 'installment' && pt.installment?.enabled) {
      const installmentService = require('./installmentService');
      const { taiwanToday } = require('../utils/taiwanDate');
      const { getRenewalInfo } = require('./checkin/eligibility');
      const { attachEffectiveEndDates } = require('./passExpiryService');
      const [withEff] = await attachEffectiveEndDates([{ id: passDoc.id, ...cur }]);
      const info = await getRenewalInfo(withEff);
      const periods = info ? installmentService.buildRenewalPeriods(pt.installment, info.fullPrice, info.renewalPrice, taiwanToday()) : null;
      if (periods) {
        renewPlan = await installmentService.createInstallmentPlan({
          memberId: payment.memberId, memberName: payment.memberName || cur.memberName || '',
          gymId: payment.gymId, relatedType: 'pass', relatedId: id, itemName: `${pt.name}（續約）`,
          recognitionDate: null, installments: periods,
          firstPaymentMethod: payment.provider, staffId: null, staffName: '', skipFirstRevenue: true,
        });
      }
    }
    await passRef.update({
      endDate: newEndDate,
      status: 'active',
      credits: pt.credits ?? cur.credits ?? null,
      originalCredits: pt.credits ?? cur.originalCredits ?? null,
      ...(renewPlan ? { installmentPlanId: renewPlan.id } : {}),
      lastRenewedAt: new Date(), updatedAt: new Date(),
      lastOnlineRenewal: {
        paymentId: payment.id, provider: payment.provider, amount: payment.amount,
        renewedAt: new Date(), invoicePending: true, before,
      },
    });
    // 定期票服務同意書（合約）PDF——比照 buy_pass（checkin/flow.js），線上續約完成後自動產生並寄送；
    // 非同步、失敗不阻斷續約本身。orderRef 由前端(MemberPassesPage.jsx)原樣送出並存在 payment 上，
    // 簽名資料（confirmedContractTerms 僅前端顯示層把關，後端不需驗證，比照週課報名既有慣例）。
    // 入場頁「續約附加」不簽合約（與現場續約相同，orderRef.skipContract）；只有會員票券頁線上續約才產生合約
    if (!payment.orderRef?.skipContract) (async () => {
      try {
        await require('./passContractService').issuePassContract({
          memberId: payment.memberId, memberName: payment.memberName || cur.memberName || '',
          passTypeName: pt.name, scope: cur.scope, targetGymId: cur.targetGymId || null,
          startDate: cur.startDate, endDate: newEndDate,
          fee: payment.amount, paymentMethod: payment.provider,
          gymId: payment.gymId,
          portraitSignature: payment.orderRef?.portraitSignature || null,
          guardianSignature: payment.orderRef?.guardianSignature || null,
        });
      } catch (e) { console.error('[定期票合約] 續約呼叫失敗:', e.message); }
    })();
    return { relatedId: id };
  },
  installment: async (db, payment) => {
    const { planId, seq } = payment.orderRef || {};
    if (!planId || seq == null) return { ok: false };
    const installmentService = require('./installmentService');
    const method = postEffects().ledgerMethod(payment.provider);
    try {
      await installmentService.markInstallmentPaid({ planId, seq, paymentMethod: method, staffId: null });
    } catch (e) { if (e.code !== 'ALREADY_PAID') throw e; }
    // markInstallmentPaid 已依分期規則記帳（課程認列最後一堂），通用記帳略過避免重複
    return { relatedId: planId, skipLedger: true };
  },
  rental: async (db, payment) => {
    const id = payment.orderRef?.rentalId;
    if (!id) return { ok: false };
    const method = postEffects().ledgerMethod(payment.provider);
    const ref = db.collection('equipmentRentals').doc(id);
    if (payment.orderRef?.feeOnly) {
      // 線上只付租金：押金取件時由櫃檯以現金／轉帳另收（付款方式沿用申請時所選的現金／轉帳）。
      // 租借維持「待取件確認」狀態，櫃檯確認取件時只需收押金。
      await ref.update({
        feePaidOnline: true, feePaymentMethod: method, feePaidAmount: payment.amount,
        paidVia: payment.provider, paymentId: payment.id, paidAt: new Date(), updatedAt: new Date(),
      });
    } else {
      await ref.update({
        paymentStatus: 'confirmed', status: 'active', paymentMethod: method,
        paidVia: payment.provider, paidAmount: payment.amount, paidAt: new Date(),
        paymentId: payment.id, updatedAt: new Date(),
      });
    }
    // 營收只記租金（押金是保證金、不算收入），type 'rental'——與櫃檯確認收款同一個函式；通用記帳略過
    try { await require('../routes/rentals').recordRentalRevenue(db, id, { staffId: null, staffName: '線上付款' }); }
    catch (e) { console.error('器材租借線上付款記帳失敗', e.message); }
    return { relatedId: id, skipLedger: true };
  },
  checkin: async (db, payment) => {
    const id = payment.orderRef?.checkInId;
    if (!id) return { ok: false };
    await db.collection('checkIns').doc(id).update({
      paymentStatus: 'confirmed',
      paidVia: payment.provider, paidAmount: payment.amount, paidAt: new Date(),
      paymentId: payment.id, updatedAt: new Date(),
    });
    return { relatedId: id };
  },
  // 入場（pay-first，見 docs/payment-integration-plan.md §10/§12）：付款當下沒有任何入場紀錄可更新
  // （跟 checkin orderType 不同——checkin 是更新既有 checkIns 文件，entry 是全新的 pay-first 流程），
  // 改直接開一張單次入場券（30 天內任一天可用，validDate 不設 → 不受「限當天」限制，見 §12 修正說明）。
  entry: async (db, payment) => {
    const { gymId, entryType, rentShoes, rentChalk, partnerVendor, partnerVendorId, partnerGymMember, partnerGymId, buyPassTypeId, discountCardId, baseEntryType,
      baseAmount, passContractPortraitSignature, passContractGuardianSignature, paymentPlan, fullPassPrice } = payment.orderRef || {};
    const memberId = payment.memberId;
    if (!memberId || !gymId || !entryType) return { ok: false };

    const memberService = require('./memberService');
    const member = await memberService.getMember(memberId).catch(() => null);

    const ticketId = uuidv4();
    const { taiwanToday } = require('../utils/taiwanDate');
    const issuedAt = taiwanToday();
    const expiresAt = dayjs(issuedAt).add(30, 'day').format('YYYY-MM-DD');
    const ticket = {
      id: ticketId,
      memberId, memberName: member?.name || payment.memberName || '',
      originalMemberId: memberId,
      gymId,
      baseEntryType: entryType,   // 線上預購當下選擇的入館身份（供追蹤用；redeem 時走一般單次券流程，不受此欄位限制）
      batchId: null, batchTotal: 1,
      issuedAt, expiresAt,
      validDate: null,           // 不限單日——30 天效期內任一天皆可用（與 getValidSingleEntryTickets 的「無 validDate 不受限」語意一致）
      status: 'active',          // 已透過線上金流付款，無需櫃檯審核，直接可用
      approvalDeadline: null, approvedAt: null, approvedBy: null,
      cancelledAt: null, cancelledBy: null, cancelReason: null,
      transferHistory: [],
      usedAt: null, usedCheckInId: null,
      amount: payment.amount, paymentMethod: payment.provider, paymentId: payment.id,
      // 不含租借的入場／卡／票本體金額（amount 含租借費）；供兌換時建卡價格、合約費用使用
      baseAmount: Number.isFinite(Number(baseAmount)) ? Number(baseAmount) : payment.amount,
      passContractPortraitSignature: entryType === 'buy_pass' ? (passContractPortraitSignature || null) : null,
      passContractGuardianSignature: entryType === 'buy_pass' ? (passContractGuardianSignature || null) : null,
      // 定期票分期購買：本券付款金額＝首期；兌換開通時依 fullPassPrice 建分期計畫（首期標已繳、不重複記帳）
      passPaymentPlan: entryType === 'buy_pass' && paymentPlan === 'installment' ? 'installment' : 'full',
      fullPassPrice: entryType === 'buy_pass' && paymentPlan === 'installment' ? (Number(fullPassPrice) || null) : null,
      // 2026-08-23：付款當下一併選了租借器材（金額已在 orderResolvers.entry 併入 payment.amount）——
      // 記在票上供 redeem（checkin/flow.js createPendingCheckIn）時權威判斷「租借已預繳、不再收費」，
      // 也讓自動產生 QR 那一步（會員 App 導回、React state 已因整頁重載被重置）知道要帶入哪些租借項目。
      rentShoes: !!rentShoes, rentChalk: !!rentChalk,
      // 2026-08-24：友館隊員(9折)/特約廠商(−N) 優惠——付款當下由會員自行申報（同一套 opts 已用於
      // orderResolvers.entry 算過折後金額），記在票上供 redeem（createPendingCheckIn）時權威覆寫
      // 掃碼提示旗標（金額不受影響，錢已照當初申報+折後金額收了；核對時機延後到櫃檯掃碼確認，
      // 與現金/pending-checkin 既有的「自行申報→櫃檯核對」信任模型一致）。
      partnerVendor: !!partnerVendor, partnerGymMember: !!partnerGymMember,
      partnerGymName: partnerGymMember ? (await require('./checkin/pricing').getPartnerGymMemberConfig().then(c => (c.gyms || []).find(g => g.id === partnerGymId)?.name || null).catch(() => null)) : null,
      partnerVendorName: partnerVendor ? (await require('./checkin/pricing').getPartnerVendorConfig().then(c => (c.vendors || []).find(v => v.id === partnerVendorId)?.name || null).catch(() => null)) : null,
      // 2026-08-24：線上購買的其實是「優惠折扣券」或「定期票」（僅一次付清；分期仍走櫃檯既有流程）
      // ——記在票上，redeem（checkin/flow.js confirmCheckIn）當下才實際建卡/建票，見該處註解。
      grantsDiscountCard: entryType === 'buy_discount_card',
      grantsPassTypeId: entryType === 'buy_pass' ? (buyPassTypeId || null) : null,
      // 2026-08-27：線上使用（已持有的）優惠折扣券入場——記在票上，redeem
      // （checkin/flow.js confirmCheckIn）當下才實際扣券（見該處 usesDiscountCardId 分支），
      // 避免付款當下就扣、萬一入場前又取消或這張卡在別處被用掉。
      usesDiscountCardId: entryType === 'discount_card' ? (discountCardId || null) : null,
      // ⚠️ 與上面既有的 baseEntryType（頂層 entryType='discount_card'，供追蹤用）不是同一件事——
      // 這裡存的是「所選身分」（成人/學生/兒童，決定8折基準價）本身，供 dailySettlements.js
      // resolveEntryRental 還原settlement分類時正確歸「成人使用優惠券」/「學生使用優惠券」
      // （而非落回 ENTRY_LABEL['discount_card'] 這個沒有身分區分的籠統分類）。
      discountCardBaseEntryType: entryType === 'discount_card' ? (baseEntryType || null) : null,
      source: 'online-entry', // 2026-08-22 由 'linepay-entry' 改中性命名（此路徑現由 jkopay 亦共用，非僅 linepay；write-only 欄位，前後端皆無讀取者，改名安全）
      notes: '會員線上付款預購入場',
      createdAt: new Date(), updatedAt: new Date(),
    };
    await db.collection(COLLECTIONS.SINGLE_ENTRY_TICKETS).doc(ticketId).set(ticket);
    return { relatedId: ticketId };
  },
  // 補租器材：付款成功即加租到該筆入場並記帳（addRentalToCheckIn 自己寫營收 → 略過通用記帳）
  rental_addon: async (db, payment) => {
    const { checkInId, addShoes, addChalk } = payment.orderRef || {};
    if (!checkInId) return { ok: false };
    const method = postEffects().ledgerMethod(payment.provider);
    try {
      await require('./checkin/flow').addRentalToCheckIn(checkInId, { addShoes, addChalk }, null, '會員線上付款', method);
      return { relatedId: checkInId, skipLedger: true };
    } catch (e) {
      // 付款已成功但加租失敗（例如付款期間已被補租）：標記需人工退款，不讓付款流程中斷
      console.error('[補租線上付款] 加租失敗，需人工退款:', payment.id, e.code || e.message);
      await db.collection('payments').doc(payment.id).update({ needsRefund: true, businessError: e.code || String(e.message || e), updatedAt: new Date() });
      return { relatedId: checkInId };
    }
  },
  // product ... 後續階段插入
};

// orderType → 後端權威解析（金額/場館/會員），前端不送這些值。未註冊者沿用傳入值（Phase 0 mock）。
const orderResolvers = {
  competition: async (db, orderRef) => {
    const regId = orderRef?.registrationId;
    if (!regId) throw { code: 'INVALID_ORDER', message: '缺少報名 id' };
    const doc = await db.collection('competitionRegistrations').doc(regId).get();
    if (!doc.exists) throw { code: 'REGISTRATION_NOT_FOUND', message: '找不到報名紀錄' };
    const reg = doc.data();
    if (reg.paymentStatus === 'confirmed') throw { code: 'ALREADY_PAID', message: '此報名已完成付款' };
    let gymId = null;
    try { const c = await db.collection('competitions').doc(reg.competitionId).get(); if (c.exists) gymId = c.data().gymId || null; } catch (e) {}
    return { amount: reg.registrationFee, gymId, memberId: reg.memberId, memberName: reg.memberName };
  },
  experience: async (db, orderRef) => {
    const id = orderRef?.bookingId;
    if (!id) throw { code: 'INVALID_ORDER', message: '缺少預約 id' };
    const doc = await db.collection('experienceBookings').doc(id).get();
    if (!doc.exists) throw { code: 'BOOKING_NOT_FOUND', message: '找不到體驗預約' };
    const b = doc.data();
    if (b.status === 'confirmed') throw { code: 'ALREADY_PAID', message: '此預約已完成付款' };
    return { amount: b.totalFee, gymId: b.gymId || null, memberId: b.memberId || null, memberName: b.contactName || '' };
  },
  course: async (db, orderRef) => {
    const id = orderRef?.enrollmentId;
    if (!id) throw { code: 'INVALID_ORDER', message: '缺少報名 id' };
    const doc = await db.collection('courseEnrollments').doc(id).get();
    if (!doc.exists) throw { code: 'ENROLLMENT_NOT_FOUND', message: '找不到報名紀錄' };
    const e = doc.data();
    if (e.paymentStatus === 'confirmed') throw { code: 'ALREADY_PAID', message: '此報名已完成付款' };
    // 工作坊保證金（有的話）隨本次一併收；課程費本身記營收、保證金不記
    const deposit = Number(e.depositAmount) || 0;
    // 分期報名：線上先付第一期（其餘各期日後走分期繳款）
    const plan = await findCourseFirstPeriodPlan(db, e);
    if (plan) {
      return { amount: plan.installments[0].amount + deposit, gymId: e.gymId || plan.gymId || null, memberId: e.memberId || null, memberName: e.memberName || '',
        orderRefExtra: { planId: plan.id, seq: 1 } };
    }
    return { amount: (Number(e.enrollmentFee) || 0) + deposit, gymId: e.gymId || null, memberId: e.memberId || null, memberName: e.memberName || '' };
  },
  pass: async (db, orderRef) => {
    const id = orderRef?.passId;
    if (!id) throw { code: 'INVALID_ORDER', message: '缺少定期票 id' };
    const doc = await db.collection('memberPasses').doc(id).get();
    if (!doc.exists) throw { code: 'PASS_NOT_FOUND', message: '找不到定期票' };
    const p = doc.data();
    if (p.paymentStatus === 'confirmed') throw { code: 'ALREADY_PAID', message: '此定期票已完成付款' };
    let price = 0;
    try { const t = await db.collection('passTypes').doc(p.passTypeId).get(); if (t.exists) price = t.data().price || 0; } catch (e) {}
    return { amount: price, gymId: p.gymId || null, memberId: p.memberId || null, memberName: p.memberName || '' };
  },
  // 定期票續約（見 orderHandlers.pass_renewal 說明）——金額＝後端權威續約折後價（沿用既有會員自助
  // 續約同一套計算，checkin/eligibility.js getRenewalInfo，14 天續約窗口/續約折扣皆與現場續約一致）。
  // memberId/memberName 採票的擁有者（非呼叫端 caller），比照 pass/course/experience/rental 既有
  // resolvers 不驗證呼叫端與資源擁有權關係的模式——天然支援家長代子女續約（子會員的票由家長帳號
  // 呼叫，最終付款記錄仍正確歸屬子會員）。
  pass_renewal: async (db, orderRef) => {
    const id = orderRef?.passId;
    if (!id) throw { code: 'INVALID_ORDER', message: '缺少定期票 id' };
    const doc = await db.collection('memberPasses').doc(id).get();
    if (!doc.exists) throw { code: 'PASS_NOT_FOUND', message: '找不到定期票' };
    const p = doc.data();
    if (p.status !== 'active') throw { code: 'RENEW_PASS_INACTIVE', message: '此定期票非有效狀態，無法續約' };
    const { attachEffectiveEndDates } = require('./passExpiryService');
    const [withEff] = await attachEffectiveEndDates([{ id: doc.id, ...p }]);
    const { getRenewalInfo } = require('./checkin/eligibility');
    const info = await getRenewalInfo(withEff);
    if (!info) throw { code: 'RENEW_NOT_OPEN', message: '尚未到可續約時間（到期前14天內），或此票種不支援續約' };
    if (!(info.renewalPrice > 0)) throw { code: 'INVALID_AMOUNT', message: '此票種續約金額為 0，無需線上付款' };
    // 分期續約（入場頁「續約附加」可選）：線上先付首期，其餘各期日後走分期繳款
    let payAmount = info.renewalPrice;
    if (orderRef?.plan === 'installment') {
      const ptDoc = await db.collection('passTypes').doc(p.passTypeId).get();
      const inst = ptDoc.exists ? ptDoc.data().installment : null;
      const { taiwanToday } = require('../utils/taiwanDate');
      const periods = inst?.enabled ? require('./installmentService').buildRenewalPeriods(inst, info.fullPrice, info.renewalPrice, taiwanToday()) : null;
      if (!periods || periods.length < 2) throw { code: 'INSTALLMENT_NOT_AVAILABLE', message: '此票種不支援分期續約' };
      payAmount = periods[0].amount;
    }
    return { amount: payAmount, gymId: p.gymId || p.targetGymId || null, memberId: p.memberId || null, memberName: p.memberName || '' };
  },
  // 入場後「補租器材」（岩鞋／粉袋）線上付款：金額由後端依租借價格設定算，只能補「這筆入場還沒租的項目」
  rental_addon: async (db, orderRef, callerId) => {
    const { checkInId, addShoes, addChalk } = orderRef || {};
    if (!callerId) throw { code: 'INVALID_ORDER', message: '缺少會員身份' };
    if (!checkInId) throw { code: 'INVALID_ORDER', message: '缺少入場紀錄' };
    const doc = await db.collection('checkIns').doc(checkInId).get();
    if (!doc.exists) throw { code: 'NOT_FOUND', message: '找不到此入場紀錄' };
    const c = doc.data();
    if (c.isCancelled) throw { code: 'ALREADY_CANCELLED', message: '此入場已取消' };
    if (c.memberId !== callerId) {
      // 家長可替名下子會員補租
      const own = await db.collection('members').doc(c.memberId).get();
      const m = own.exists ? own.data() : {};
      if (!(m.parentMemberId === callerId || (m.coParentIds || []).includes(callerId))) throw { code: 'FORBIDDEN', message: '只能為自己的入場紀錄補租器材' };
    }
    const newShoes = !!addShoes && !c.rentShoes;
    const newChalk = !!addChalk && !c.rentChalk;
    if (!newShoes && !newChalk) throw { code: 'NOTHING_TO_ADD', message: '沒有可補租的項目（可能已租過）' };
    const { getRentalPrice } = require('./checkin/pricing');
    const amount = (newShoes ? await getRentalPrice('shoes') : 0) + (newChalk ? await getRentalPrice('chalk') : 0);
    return { amount, gymId: c.gymId, memberId: c.memberId, memberName: c.memberName || '',
      orderRefExtra: { addShoes: newShoes, addChalk: newChalk },
      // 供 createPayment 檢查：補租會把這筆入場的付款方式改成補租的付款方式（入場「一筆一種付款方式」是發票／結帳／更正付款方式共用的設計）
      checkInPaidAmount: Number(c.amountPaid) || 0, checkInPaymentMethod: c.paymentMethod || null };
  },
  installment: async (db, orderRef) => {
    const { planId, seq } = orderRef || {};
    if (!planId || seq == null) throw { code: 'INVALID_ORDER', message: '缺少分期計畫/期數' };
    const doc = await db.collection('installmentPlans').doc(planId).get();
    if (!doc.exists) throw { code: 'PLAN_NOT_FOUND', message: '找不到分期計畫' };
    const plan = doc.data();
    const inst = (plan.installments || []).find(i => i.seq === seq);
    if (!inst) throw { code: 'INSTALLMENT_NOT_FOUND', message: '找不到此期數' };
    if (inst.status === 'paid') throw { code: 'ALREADY_PAID', message: '此期已繳款' };
    return { amount: inst.amount, gymId: plan.gymId || null, memberId: plan.memberId || null, memberName: plan.memberName || '' };
  },
  rental: async (db, orderRef) => {
    const id = orderRef?.rentalId;
    if (!id) throw { code: 'INVALID_ORDER', message: '缺少租借 id' };
    const doc = await db.collection('equipmentRentals').doc(id).get();
    if (!doc.exists) throw { code: 'RENTAL_NOT_FOUND', message: '找不到租借申請' };
    const r = doc.data();
    if (r.paymentStatus === 'confirmed' || r.feePaidOnline) throw { code: 'ALREADY_PAID', message: '此租借已完成付款' };
    // 押金付款方式限制（systemSettings/rentalItems.depositPaymentMethods，預設只能現金／轉帳）：
    // 設定不含任何線上付款方式時，線上只付「租金」，押金取件時以現金或轉帳另收。
    const rentals = require('../routes/rentals');
    const setDoc = await db.collection('systemSettings').doc('rentalItems').get();
    const depositOnline = rentals.depositMethodsOf(setDoc.exists ? setDoc.data() : null).some(m => rentals.ONLINE_METHODS.includes(m));
    const fee = Number(r.totalRentalFee) || 0, dep = Number(r.totalDeposit) || 0;
    if (!depositOnline && dep > 0) {
      return { amount: fee, gymId: r.gymId || null, memberId: r.memberId || null, memberName: r.memberName || '', orderRefExtra: { feeOnly: true } };
    }
    return { amount: fee + dep, gymId: r.gymId || null, memberId: r.memberId || null, memberName: r.memberName || '' };
  },
  checkin: async (db, orderRef) => {
    const id = orderRef?.checkInId;
    if (!id) throw { code: 'INVALID_ORDER', message: '缺少入場 id' };
    const doc = await db.collection('checkIns').doc(id).get();
    if (!doc.exists) throw { code: 'CHECKIN_NOT_FOUND', message: '找不到入場紀錄' };
    const c = doc.data();
    if (c.paymentStatus === 'confirmed') throw { code: 'ALREADY_PAID', message: '此入場已完成付款' };
    return { amount: c.amountPaid || 0, gymId: c.gymId || null, memberId: c.memberId || null, memberName: c.memberName || '' };
  },
  // 入場 pay-first：付款前沒有既有紀錄可查，orderRef 直接帶 { gymId, entryType }（會員自選館別+入館身份）；
  // memberId 一律信任 createPayment 呼叫端傳入的認證身份（見下方 createPayment 呼叫處第三參數），不信 orderRef。
  entry: async (db, orderRef, memberId) => {
    const { gymId, entryType, rentShoes, rentChalk, partnerVendor, partnerGymMember, buyPassTypeId, discountCardId, baseEntryType } = orderRef || {};
    if (!memberId) throw { code: 'INVALID_ORDER', message: '缺少會員身份' };
    if (!gymId || !entryType) throw { code: 'INVALID_ORDER', message: '缺少場館或入館身份' };
    // 開放身份：單純付費入館三種＋購買優惠折扣券入場＋購買定期票入場＋使用（已持有的）優惠折扣券
    // 入場（2026-08-27 補；僅一次付清，2026-08-24 拍板：分期購買仍走既有櫃檯流程，不接線上）——
    // 黑卡/紅利/免費資格等本就有自己的（免費）入場路徑，不需要線上付款，不在此列。
    if (!['single_ticket', 'student_free', 'child_free', 'buy_discount_card', 'buy_pass', 'discount_card'].includes(entryType))
      throw { code: 'INVALID_ENTRY_TYPE', message: '此入館身份不支援線上付款預購' };

    const memberService = require('./memberService');
    const member = await memberService.getMember(memberId);
    if (!member) throw { code: 'MEMBER_NOT_FOUND', message: '找不到會員資料' };

    // 入場關卡（同日重複/Waiver/墜測/分期逾期）先擋，避免付了錢卻卡在入場關卡用不了——
    // 與 checkin/flow.js 的 createPendingCheckIn 共用同一份權威邏輯；redeem 該筆單次券時仍會再次通過此關卡。
    const { runEntryGates } = require('./checkin/gates');
    const gate = await runEntryGates(memberId, gymId);
    if (gate.blocked) throw { code: gate.code, message: gate.message };

    const { computePaidEntryAmount, computeBuyDiscountCardAmount, computeUseDiscountCardAmount, computeBuyPassAmount, getRentalPrice } = require('./checkin/pricing');
    let amount;
    let fullPassPrice = null;
    if (entryType === 'discount_card') {
      // 使用（已持有的）優惠折扣券入場——付款前先驗證這張券真的屬於此會員、目前仍有效（未停用/
      // 未過期/仍有次數），與現場入場（checkin/flow.js createPendingCheckIn）同一套驗證來源
      // （getValidDiscountCards），扣點延到實際入場/確認那一刻才做（見 confirmCheckIn 的
      // usesDiscountCardId 分支），避免付款當下就扣掉、萬一入場前又被取消或這張卡在別處被用掉。
      if (!discountCardId) throw { code: 'DISCOUNT_CARD_REQUIRED', message: '請選擇要使用的優惠折扣券' };
      const { getValidDiscountCards } = require('./discountCardService');
      const cards = await getValidDiscountCards(memberId);
      if (!cards.some(c => c.id === discountCardId)) throw { code: 'DISCOUNT_CARD_INVALID', message: '此優惠折扣券無效、已用完或不屬於此會員' };
      amount = (await computeUseDiscountCardAmount(member, baseEntryType)).amount;
    } else if (entryType === 'buy_discount_card') {
      // 兒童不適用折扣券（後端權威，與現金流程 createPendingCheckIn 同一擋）
      const { isChild } = require('../utils/age');
      if (isChild(member)) throw { code: 'CHILD_NO_DISCOUNT_CARD', message: '兒童不適用折扣券，無法購買' };
      amount = (await computeBuyDiscountCardAmount(member)).amount;
    } else if (entryType === 'buy_pass') {
      const { isChild } = require('../utils/age');
      if (isChild(member)) throw { code: 'CHILD_NO_PASS', message: '未滿 13 歲無法購買定期票' };
      amount = (await computeBuyPassAmount(db, buyPassTypeId, gymId, member)).amount;
      // 分期購買（線上先付首期，其餘各期日後走分期繳款）：付款金額＝首期；全額記在 fullPassPrice 供兌換時建分期計畫
      if (orderRef?.paymentPlan === 'installment') {
        const ptDoc = await db.collection('passTypes').doc(buyPassTypeId).get();
        const pt = ptDoc.exists ? ptDoc.data() : null;
        if (!pt?.installment?.enabled || !(amount > 0)) throw { code: 'INSTALLMENT_NOT_AVAILABLE', message: '此票種不支援分期' };
        const { taiwanToday } = require('../utils/taiwanDate');
        const periods = require('./installmentService').buildPeriodsFromConfig(pt.installment, amount, taiwanToday());
        if (!periods || periods.length < 2) throw { code: 'INSTALLMENT_NOT_AVAILABLE', message: '此票種不支援分期' };
        fullPassPrice = amount;
        amount = periods[0].amount;
      }
    } else {
      // 後端權威金額（含有效隊員 9 折 + 舊卡8折不適用線上；友館隊員(9折)/特約廠商(−N) 為會員自行申報，
      // 2026-08-24 起線上付款亦支援——與現金/pending-checkin 走同一套 computePaidEntryAmount opts，
      // 核對證件延後到櫃檯掃碼確認才做（而非付款當下），與其餘系統一貫的「自行申報→櫃檯視覺核對」
      // 信任模型一致，非因線上付款就跳過核對）
      const computed = await computePaidEntryAmount(entryType, member, {
        partnerVendor: !!partnerVendor, partnerGymMember: !!partnerGymMember,
      });
      if (!computed || !(computed.amount > 0)) throw { code: 'INVALID_ENTRY_TYPE', message: '此入館身份無法線上付款' };
      amount = computed.amount;
    }

    // 2026-08-23 修正真實漏收案例：租借器材（岩鞋/粉袋）若在付款前已勾選，須併入線上付款總額——
    // 前端「租借器材」步驟本就在「選擇付款方式」之前，選完全部資訊才走到這裡，故 orderRef 帶來的
    // rentShoes/rentChalk 就是會員最終確認的選擇；後端權威加總金額（不信前端算好的 amount）。
    // 2026-09-12：改用 getRentalPrice()（管理員可調的動態設定），與現金/QR自助/事後補租共用
    // 同一份權威來源（原本這裡寫死 100/50，跟其他路徑各自維護、管理員調價只有部分路徑生效）。
    const rentalAmount = (rentShoes ? await getRentalPrice('shoes') : 0) + (rentChalk ? await getRentalPrice('chalk') : 0);
    // 購買定期票必須帶合約簽名（本人；未成年另需法定代理人）——付款頁整頁導轉後前端狀態會消失，
    // 簽名隨 orderRef 存進付款單，入場兌換券時（flow.js grantsPassTypeId 分支）才產生合約 PDF。
    if (entryType === 'buy_pass') {
      if (!orderRef.passContractPortraitSignature) throw { code: 'CONTRACT_SIGNATURE_REQUIRED', message: '購買定期票須先簽署服務同意書' };
      const { isMinor } = require('../utils/age');
      if (typeof isMinor === 'function' && isMinor(member) && !orderRef.passContractGuardianSignature)
        throw { code: 'CONTRACT_GUARDIAN_REQUIRED', message: '未成年購買定期票須有法定代理人簽名' };
    }
    return { amount: amount + rentalAmount, gymId, memberId, memberName: member.name || '',
      orderRefExtra: { baseAmount: amount, rentalAmount, ...(fullPassPrice ? { fullPassPrice } : {}) } };
  },
};

// orderType → revenue.js 既有的 transaction type（報表分類用）
const TYPE_MAP = {
  mock: 'product',
  competition: 'competition',
  experience: 'product',
  course: 'course',
  pass: 'pass',
  pass_renewal: 'pass',
  installment: 'pass',
  rental: 'product',
  checkin: 'checkin',
  entry: 'checkin',
  rental_addon: 'checkin',
  // product: 'product',
};

const PROVIDERS = Object.keys(adapters);

// 各館的金流商戶設定（LinePay/街口/台灣Pay 帳號因館別而異），存於 gyms/{gymId}.paymentSettings。
// 機密只在後端執行期取用，不存進 payment 文件、不回傳前端。
async function loadGymPaymentSettings(db, gymId) {
  if (!gymId) return {};
  try {
    const doc = await db.collection('gyms').doc(gymId).get();
    return doc.exists ? (doc.data().paymentSettings || {}) : {};
  } catch (e) { return {}; }
}

// 各 gateway 的顯示資訊與「該館需具備哪些金鑰」才算已設定
const PROVIDER_META = {
  linepay:   { label: 'LinePay', icon: '💚', credKeys: ['linePayChannelId', 'linePayChannelSecret'] },
  jkopay:    { label: '街口',    icon: '🔵', credKeys: ['jkoPayStoreId', 'jkoPayApiKey', 'jkoPaySecret'] },
  taiwanpay: { label: '台灣Pay', icon: '🇹🇼', credKeys: ['taiwanPayMerchantId', 'taiwanPayBankApiKey'] },
};

// 某館「可用的線上付款方式」= 全域啟用(env PAYMENT_PROVIDERS) ∩ 該館已填金鑰。
// 分段開放：加入 PAYMENT_PROVIDERS 啟用某 gateway、填某館金鑰啟用某館，皆無需改程式。
// ── 付款方式開關（權威）─────────────────────────────────────────
// 與 GET/PUT /settings/payment-methods 同源（systemSettings/paymentMethods.enabled）。
// 電子支付（linepay/jkopay/taiwanpay）預設關閉，金流 API 對接後由管理員開啟；
// rail 層在此做「權威驗證」：未開放的 provider 一律擋（不信前端顯示層）。
const PAYMENT_TOGGLE_DEFAULTS = { cash: true, transfer: true, linepay: false, jkopay: false, taiwanpay: false };
async function getEnabledPaymentToggles(db) {
  try {
    const doc = await db.collection('systemSettings').doc('paymentMethods').get();
    return { ...PAYMENT_TOGGLE_DEFAULTS, ...(doc.exists ? (doc.data().enabled || {}) : {}) };
  } catch (e) { return { ...PAYMENT_TOGGLE_DEFAULTS }; }
}

// 正式環境小範圍實測：systemSettings/paymentMethods.testMemberIds（會員 id 陣列）內的會員，街口線上付款對「他自己」視為開放
// （付款方式開關與入場流程開關皆放行），其他會員完全不受影響。只對 jkopay 生效；清單為空／不存在＝無人例外。
async function isJkopayTestMember(db, memberId) {
  if (!memberId) return false;
  try {
    const pm = await db.collection('systemSettings').doc('paymentMethods').get();
    const ids = pm.exists && Array.isArray(pm.data().testMemberIds) ? pm.data().testMemberIds : [];
    return ids.includes(memberId);
  } catch (e) { return false; }
}

async function getAvailableMethods(gymId, memberId = null) {
  const db = getDb();
  const settings = await loadGymPaymentSettings(db, gymId);
  const enabled = (process.env.PAYMENT_PROVIDERS || '').split(',').map(s => s.trim()).filter(Boolean);
  const toggles = await getEnabledPaymentToggles(db); // 系統設定開關（未開放者不列）
  if (await isJkopayTestMember(db, memberId)) toggles.jkopay = true;
  const methods = [];
  for (const key of enabled) {
    const meta = PROVIDER_META[key];
    if (toggles[key] === false) continue;
    if (meta && meta.credKeys.every(k => settings[k])) {
      methods.push({ key, label: meta.label, icon: meta.icon });
    }
  }
  // 非正式環境加入 mock 供測試（正式環境永不出現）
  if (process.env.NODE_ENV !== 'production') {
    methods.unshift({ key: 'mock', label: '測試付款', icon: '🧪' });
  }
  return methods;
}

// ── 建立付款 ──────────────────────────────────────────────────────
// ── 付款完成後瀏覽器導回的網址（統一由後端組，前端不傳；各付款商共用）────────────────────
// 之前由前端傳 returnUrls，但路由從未轉給 createPayment，adapter 只能 fallback 到前端根本沒有的
// /payment/cancel，客人付完款（尤其 iPhone 停在街口 App 時）看不到任何結果。
//   - 街口：result_url（server→server POST）維持預設的 /payments/jkopay/callback，不給 confirmUrl；
//           result_display_url（瀏覽器導回）＝前端付款結果頁。
//   - LINE Pay：用戶端以 GET 導回 confirmUrl，所以指到後端 /payments/linepay/return（確認請款後再導向結果頁）；
//           cancelUrl（用戶取消）＝前端付款結果頁。
function buildReturnUrls(provider, paymentId) {
  const client = (process.env.CLIENT_URL || 'https://app.redrocktaiwan.com').replace(/\/$/, '');
  const api = (process.env.API_URL || 'https://api.redrocktaiwan.com').replace(/\/$/, '');
  const resultUrl = `${client}/payment/result?paymentId=${encodeURIComponent(paymentId)}`;
  const urls = { cancelUrl: resultUrl, resultUrl };
  if (provider === 'linepay') urls.confirmUrl = `${api}/payments/linepay/return`;
  return urls;
}

async function createPayment({ provider = 'mock', orderType, orderRef = {}, gymId = null, memberId = null, memberName = '', amount, returnUrls = {} }) {
  const db = getDb();
  if (!adapters[provider]) throw { code: 'INVALID_PROVIDER', message: '不支援的付款方式' };
  // 權威驗證：付款方式須於系統設定開放（顯示層 gate 之外的後端把關；mock 僅測試用不受控）
  if (provider !== 'mock') {
    const toggles = await getEnabledPaymentToggles(db);
    if (provider === 'jkopay' && await isJkopayTestMember(db, memberId)) toggles.jkopay = true;
    if (toggles[provider] === false) throw { code: 'METHOD_DISABLED', message: '此付款方式尚未開放' };
  }
  if (!orderType) throw { code: 'MISSING_ORDER_TYPE', message: '缺少 orderType' };
  // 入場 pay-first 的流程開關（systemSettings/paymentMethods.onlineFlows.entry）：後端權威把關，不只靠前端藏入口。
  // 讀取失敗時視為關閉（寧可擋也不要在管理員已關閉時放行）；僅 entry，其他流程沿用既有行為。
  if ((orderType === 'entry' || orderType === 'rental_addon') && provider !== 'mock') {
    let entryOn = false;
    try {
      const pm = await db.collection('systemSettings').doc('paymentMethods').get();
      entryOn = pm.exists && pm.data().onlineFlows?.entry === true;
    } catch (e) { entryOn = false; }
    if (!entryOn && provider === 'jkopay' && await isJkopayTestMember(db, memberId)) entryOn = true;
    if (!entryOn) throw { code: 'ONLINE_FLOW_DISABLED', message: orderType === 'entry' ? '入場線上付款目前未開放，請至櫃檯付款' : '補租器材線上付款目前未開放，請至櫃檯付款' };
  }
  // 已註冊的 orderType 一律後端權威解析金額/場館/會員（前端不送）；未註冊者（mock）沿用傳入值
  let finalAmount = amount, finalGymId = gymId, finalMemberId = memberId, finalMemberName = memberName;
  let storedOrderRef = orderRef;
  if (orderResolvers[orderType]) {
    // 第三參數 memberId：僅 entry（pay-first）用得到，取當下呼叫端的認證身份（不信 orderRef 內容）；
    // 其餘既有 resolver 不宣告第三參數，多傳不影響。
    const ctx = await orderResolvers[orderType](db, orderRef, finalMemberId);
    finalAmount = ctx.amount;
    if (ctx.gymId != null) finalGymId = ctx.gymId;
    if (ctx.memberId != null) finalMemberId = ctx.memberId;
    if (ctx.memberName) finalMemberName = ctx.memberName;
    if (ctx.orderRefExtra) storedOrderRef = { ...orderRef, ...ctx.orderRefExtra };
    // 補租線上付款：若這筆入場已用「別種付款方式」收過入場費（例如現金入場），線上補租會讓整筆入場的付款方式被改成線上，
    // 入場費的現金就被錯標、之後取消／開發票／結帳都對不上（2026-12-29 查證）→ 擋下，請會員到櫃檯補租（櫃檯可在同一筆入場一併處理）。
    if (orderType === 'rental_addon' && provider !== 'mock' && ctx.checkInPaidAmount > 0
        && ctx.checkInPaymentMethod && ctx.checkInPaymentMethod !== require('./postPaymentEffects').ledgerMethod(provider)) {
      throw { code: 'RENTAL_ADDON_METHOD_CONFLICT', message: '這筆入場已用其他付款方式付款，補租器材請至櫃檯一併辦理（線上補租僅限入場費為 0 元，或入場本身就是同一種線上付款）' };
    }
  }
  if (!(Number(finalAmount) > 0)) throw { code: 'INVALID_AMOUNT', message: '金額不正確' };

  const paymentId = uuidv4();
  const now = new Date();
  const payment = {
    id: paymentId,
    provider, status: 'pending',
    amount: Number(finalAmount), currency: 'TWD',
    gymId: finalGymId, memberId: finalMemberId, memberName: finalMemberName,
    // 實際發起付款的登入者（家長代子女付款時 memberId 是被付款的子女，查詢付款結果要認發起者）
    payerMemberId: memberId || null,
    orderType, orderRef: storedOrderRef,
    relatedId: null, providerTxnId: null, paymentUrl: null,
    idempotencyKey: paymentId,
    rawCallback: null,
    createdAt: now, updatedAt: now, paidAt: null,
    expiresAt: new Date(now.getTime() + 15 * 60 * 1000),
  };

  // 用「該館」的商戶設定建立付款（各館 LinePay/街口/台灣Pay 帳號不同）
  const gymSettings = await loadGymPaymentSettings(db, finalGymId);
  const r = await adapters[provider].createPayment({
    orderId: paymentId, amount: payment.amount,
    productName: `${orderType} 付款`,
    memberInfo: { memberId: finalMemberId, memberName: finalMemberName },
    returnUrls: buildReturnUrls(provider, paymentId), gymSettings,
  });
  payment.paymentUrl = r.paymentUrl || null;
  payment.providerTxnId = r.providerTxnId || null;

  await db.collection('payments').doc(paymentId).set(payment);
  return payment;
}

// ── 試算（不建立付款單）：畫面顯示用金額與實際付款同一個來源（resolver），避免前端自己算的金額與後端不一致 ──
async function quotePayment({ orderType, orderRef = {}, memberId = null }) {
  const db = getDb();
  if (!orderResolvers[orderType]) return null;
  const ctx = await orderResolvers[orderType](db, orderRef, memberId);
  return { amount: Number(ctx.amount) || 0 };
}

// ── 查詢付款 ──────────────────────────────────────────────────────
async function getPayment(id) {
  const db = getDb();
  const doc = await db.collection('payments').doc(id).get();
  return doc.exists ? doc.data() : null;
}

// ── gateway 回呼處理：驗簽 → 冪等更新 → 記帳 + 完成業務 ──────────────
async function handleCallback(provider, req) {
  const db = getDb();
  const adapter = adapters[provider];
  if (!adapter) throw { code: 'INVALID_PROVIDER', message: '不支援的付款方式' };

  // 1) 從 callback 取出我方訂單 id（不需金鑰）
  const orderId = adapter.extractOrderId ? adapter.extractOrderId(req) : null;
  if (!orderId) throw { code: 'INVALID_CALLBACK', message: 'callback 缺少訂單 id' };

  const ref = db.collection('payments').doc(orderId);
  const snap0 = await ref.get();
  if (!snap0.exists) throw { code: 'PAYMENT_NOT_FOUND', message: '找不到付款單' };
  const payment0 = snap0.data();
  if (payment0.status === 'paid') return { payment: payment0, alreadyPaid: true }; // 冪等：已付不重複 confirm/請款

  // 2) 用「該館」設定驗章 / 對 gateway 做 Confirm（LinePay 在此實際請款，金額以 payment 文件為準）
  const gymSettings = await loadGymPaymentSettings(db, payment0.gymId);
  const verified = await adapter.verifyCallback(req, gymSettings, payment0); // { success, providerTxnId, raw }

  // 3) transaction 內冪等更新狀態
  const result = await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) throw { code: 'PAYMENT_NOT_FOUND', message: '找不到付款單' };
    const payment = snap.data();
    if (payment.status === 'paid') return { payment, alreadyPaid: true };
    if (!verified.success) {
      tx.update(ref, { status: 'failed', updatedAt: new Date(), rawCallback: verified.raw || null });
      return { payment: { ...payment, status: 'failed' }, failed: true };
    }
    tx.update(ref, {
      status: 'paid', paidAt: new Date(),
      providerTxnId: verified.providerTxnId || payment.providerTxnId,
      updatedAt: new Date(), rawCallback: verified.raw || null,
    });
    return { payment: { ...payment, status: 'paid' }, justPaid: true };
  });

  if (result.justPaid) {
    const payment = result.payment;
    // 1) 完成業務動作（建立報名/購票…）
    let business = null;
    const handler = orderHandlers[payment.orderType];
    if (handler) business = await handler(db, payment);
    const relatedId = business?.relatedId || payment.relatedId || payment.id;
    if (relatedId !== (payment.relatedId || null)) {
      await ref.update({ relatedId });
    }
    // 2) 寫入統一營收帳（業務動作已自行依規則記帳者 skipLedger → 略過，避免重複計營收）
    if (!business?.skipLedger) await recordTransaction(db, {
      gymId: payment.gymId,
      type: TYPE_MAP[payment.orderType] || 'product',
      totalAmount: payment.amount,
      paymentMethod: payment.provider,
      memberId: payment.memberId,
      memberName: payment.memberName,
      relatedId,
      notes: `線上付款（${payment.provider}）`,
    });
  }

  return result;
}

// ── 退款「線上付費預購入場」單次入場券（2026-08-22，見 docs/payment-integration-plan.md §10）──
// 僅限 orderHandlers.entry 開出、尚未使用（status==='active'）的票——直接呼叫原付款 provider 的
// refundPayment 真的退錢回會員的支付帳戶，而非既有「只做內部帳務沖銷」的手動退費模式
// （見 checkin/cancel.js、passes.js /single-entry/:id/reject 兩處既有 refund：那兩處都只是內部
// 帳上沖銷，從未真的呼叫金流退款 API）。目前僅 jkopay adapter 有 refundPayment 實作，其餘 provider
// 會擋 REFUND_NOT_SUPPORTED（非硬編死 provider 名單，未來 linepay/taiwanpay 補上 refundPayment 即自動可用）。
async function refundEntryTicket(ticketId, { staffId = null, staffName = null, reason = '', manual = false } = {}) {
  const db = getDb();
  const ticketRef = db.collection(COLLECTIONS.SINGLE_ENTRY_TICKETS).doc(ticketId);
  const ticketDoc = await ticketRef.get();
  if (!ticketDoc.exists) throw { code: 'TICKET_NOT_FOUND', message: '找不到入場券' };
  const ticket = ticketDoc.data();
  if (ticket.status !== 'active') throw { code: 'TICKET_NOT_ACTIVE', message: `此票券狀態為 ${ticket.status}，無法線上退款` };
  if (!ticket.paymentId) throw { code: 'NOT_ONLINE_PAYMENT', message: '此票券非線上付款購買，無法自動退款' };

  const paymentDoc = await db.collection('payments').doc(ticket.paymentId).get();
  if (!paymentDoc.exists) throw { code: 'PAYMENT_NOT_FOUND', message: '找不到原始付款紀錄' };
  const payment = paymentDoc.data();
  if (payment.status !== 'paid') throw { code: 'PAYMENT_NOT_PAID', message: `原始付款狀態為 ${payment.status}，無法退款` };

  const adapter = adapters[payment.provider];
  let refundResult = { refundTradeNo: null };
  if (!manual) {
    if (!adapter || typeof adapter.refundPayment !== 'function') {
      throw { code: 'REFUND_NOT_SUPPORTED', message: `${PROVIDER_META[payment.provider]?.label || payment.provider} 尚未支援自動線上退款` };
    }
    const gymSettings = await loadGymPaymentSettings(db, payment.gymId);
    refundResult = await adapter.refundPayment({
      platformOrderId: payment.id, // 對齊 createPayment：建立付款當下 platform_order_id 送的就是我方 payments/{id}
      refundOrderId: `refund-${ticketId}`,
      refundAmount: payment.amount,
      gymSettings,
    });
  }

  const now = new Date();
  await ticketRef.update({
    status: 'cancelled',
    cancelledAt: now, cancelledBy: staffId,
    cancelReason: reason || '線上退款',
    refundedAt: now, refundProviderTxnId: refundResult.refundTradeNo || null,
    updatedAt: now,
  });
  await db.collection('payments').doc(ticket.paymentId).update({ status: 'refunded', refundedAmount: Number(payment.amount), refundedAt: now, refundedBy: staffId, refundedByName: staffName || '', refundMethod: manual ? 'manual' : 'api', refundTradeNo: refundResult.refundTradeNo || null, needsRefund: false, updatedAt: now });

  await recordTransaction(db, {
    gymId: ticket.gymId, type: 'refund', totalAmount: -Number(payment.amount),
    paymentMethod: payment.provider, memberId: ticket.memberId, memberName: ticket.memberName,
    relatedId: ticketId, notes: `線上付款入場券退款（${payment.provider}${manual ? '・手動' : ''}）${reason ? '：' + reason : ''}`,
    staffId, staffName: staffName || '',
  });

  return { ticketId, provider: payment.provider, amount: payment.amount, method: manual ? 'manual' : 'api', refundTradeNo: refundResult.refundTradeNo || null };
}

// 哪些付款方式有「自動線上退款」（adapter 有實作 refundPayment）——列表／畫面用，不寫死 provider 名單
function supportsAutoRefund(provider) {
  return typeof adapters[provider]?.refundPayment === 'function' && provider !== 'taiwanpay';
}

// ── 處理「需要退款」的線上付款（付款成功但業務已無法完成，例如補租重複付款；payments.needsRefund=true）──
// manual=true：館方已用其他方式（匯款等）退給會員，只標記完成；否則呼叫 provider 的退款 API 真的退。
// 兩者都會：付款單標 refunded、記一筆負向營收（沖銷付款時入帳的那筆）。冪等：已退款者擋下。
async function refundOnlinePayment(paymentId, { staffId = null, staffName = null, reason = '', manual = false, amount = null, force = false, skipLedger = false } = {}) {
  const db = getDb();
  const ref = db.collection('payments').doc(paymentId);
  const doc = await ref.get();
  if (!doc.exists) throw { code: 'PAYMENT_NOT_FOUND', message: '找不到付款單' };
  const payment = doc.data();
  if (payment.status === 'refunded') throw { code: 'ALREADY_REFUNDED', message: '此付款已退款' };
  if (payment.status !== 'paid') throw { code: 'PAYMENT_NOT_PAID', message: `付款狀態為 ${payment.status}，無法退款` };
  // 只處理被系統標記「需退款」的付款，避免誤退業務已正常完成的付款（入場券退款另走 refundEntryTicket）
  if (!force && payment.needsRefund !== true) throw { code: 'NOT_FLAGGED_FOR_REFUND', message: '此付款沒有被標記為需退款，無法在這裡退款' };
  const refundAmount = amount == null ? Number(payment.amount) : Number(amount);
  if (!(refundAmount > 0) || refundAmount > Number(payment.amount)) throw { code: 'INVALID_REFUND_AMOUNT', message: `退款金額需介於 1 到 NT$${payment.amount}` };

  let refundTradeNo = null;
  if (!manual) {
    const adapter = adapters[payment.provider];
    if (!supportsAutoRefund(payment.provider)) throw { code: 'REFUND_NOT_SUPPORTED', message: `${payment.provider} 尚未支援自動線上退款，請改用「已手動退款」` };
    const gymSettings = await loadGymPaymentSettings(db, payment.gymId);
    const r = await adapter.refundPayment({
      platformOrderId: payment.id, providerTxnId: payment.providerTxnId,
      refundOrderId: `refund-${payment.id}`, refundAmount, gymSettings,
    });
    refundTradeNo = r.refundTradeNo || null;
  }
  const now = new Date();
  await ref.update({
    status: 'refunded', needsRefund: false, refundedAmount: refundAmount, refundedAt: now, refundedBy: staffId, refundedByName: staffName || '',
    refundMethod: manual ? 'manual' : 'api', refundTradeNo, refundReason: reason || payment.businessError || '', updatedAt: now,
  });
  if (payment.gymId && !skipLedger && !payment.refundLedgerHandled) { // refundLedgerHandled：原業務流程（如體驗取消）已自行沖銷營收，不重複記
    await recordTransaction(db, {
      gymId: payment.gymId, type: 'refund', totalAmount: -refundAmount,
      paymentMethod: payment.provider, memberId: payment.memberId, memberName: payment.memberName,
      relatedId: payment.relatedId || payment.id,
      notes: `線上付款退款（${payment.provider}${manual ? '・手動' : ''}）${reason ? '：' + reason : (payment.businessError ? '：' + payment.businessError : '')}`,
      staffId, staffName: staffName || '',
    });
  }
  return { paymentId, amount: refundAmount, provider: payment.provider, method: manual ? 'manual' : 'api', refundTradeNo };
}

// 員工處理「退費」時，若該筆報名／預約是線上付款（有 paymentId 且付款單仍為已付款）→ 同步原路退回。
// 金額＝員工核定的退款金額，上限為該筆線上付款金額（超過的部分需另行處理，回傳 remainder）；
// 帳務沖銷由呼叫端原本的退費記帳負責（這裡 skipLedger，避免重複沖）。
// 供應商不支援自動退款（目前僅台灣Pay）或呼叫端指定 manual 時，只標記為已手動退款（員工須自行到金流商後台退）。
async function refundLinkedOnlinePayment(entity, { amount, manual = false, staffId = null, staffName = null, reason = '' } = {}) {
  const paymentId = entity && entity.paymentId;
  if (!paymentId || entity.paidOnline !== true) return null;
  const db = getDb();
  const doc = await db.collection('payments').doc(paymentId).get();
  if (!doc.exists || doc.data().status !== 'paid') return null;
  const pay = doc.data();
  const want = amount == null ? Number(pay.amount) : Number(amount);
  if (!(want > 0)) return { skipped: 'ZERO_AMOUNT', paymentId };
  const refundAmount = Math.min(want, Number(pay.amount));
  const useManual = manual || !supportsAutoRefund(pay.provider);
  const r = await refundOnlinePayment(paymentId, { staffId, staffName, reason, manual: useManual, amount: refundAmount, force: true, skipLedger: true });
  return { ...r, remainder: Math.max(0, want - refundAmount), manualRequired: useManual };
}

// ── 街口：沒收到 result_url 回呼時的主動補查 ─────────────────────────────────────────
// 回呼可能因後端重啟、網路瞬斷、白名單／憑證問題而沒送到，付款單就會一直停在 pending（客人已付款卻沒有入場券）。
// 做法：對仍為 pending 的街口付款單，問街口「這筆付了沒」；確定已付款才呼叫 handleCallback（與正常回呼同一條處理路徑，
// 已付款冪等、不會重複開券或重複記帳）。查不到或未付款一律維持 pending，不改狀態（避免誤判失敗）。
const _reconcileLast = new Map();   // paymentId → 上次補查時間（同一張單最少間隔 20 秒）
async function reconcileJkopayPayment(paymentId, { minGapMs = 20000 } = {}) {
  const db = getDb();
  const snap = await db.collection('payments').doc(paymentId).get();
  if (!snap.exists) return { checked: false };
  const p = snap.data();
  if (p.provider !== 'jkopay' || p.status !== 'pending') return { checked: false, status: p.status };
  const last = _reconcileLast.get(paymentId) || 0;
  if (Date.now() - last < minGapMs) return { checked: false, throttled: true };
  _reconcileLast.set(paymentId, Date.now());
  const gymSettings = await loadGymPaymentSettings(db, p.gymId);
  const r = await adapters.jkopay.inquiryPaid(p, gymSettings);
  if (!r.paid) return { checked: true, paid: false };
  await handleCallback('jkopay', { query: { platform_order_id: paymentId }, body: {} });
  return { checked: true, paid: true };
}

// 背景補查：最近 2 小時內、建立超過 1 分鐘、仍為 pending 的街口付款單（客人付完就關掉 App 的情況）
async function sweepPendingJkopayPayments() {
  const db = getDb();
  const now = Date.now();
  // 只讀最近 2 小時建立的付款單（單一欄位範圍查詢，免複合索引；舊的待付款單不重複掃）
  const snap = await db.collection('payments').where('createdAt', '>', new Date(now - 2 * 3600 * 1000)).get();
  const list = snap.docs.map(d => d.data()).filter(p => {
    if (p.provider !== 'jkopay' || p.status !== 'pending') return false;
    const t = p.createdAt?.toDate ? p.createdAt.toDate().getTime() : new Date(p.createdAt).getTime();
    return Number.isFinite(t) && now - t > 60000 && now - t < 2 * 3600 * 1000;
  });
  let recovered = 0;
  for (const p of list) {
    try { const r = await reconcileJkopayPayment(p.id, { minGapMs: 60000 }); if (r.paid) recovered++; }
    catch (e) { console.error('[街口補查] 失敗', p.id, e.code || e.message); }
  }
  return { checked: list.length, recovered };
}

module.exports = { reconcileJkopayPayment, sweepPendingJkopayPayments, quotePayment, supportsAutoRefund, refundOnlinePayment, refundLinkedOnlinePayment, findCourseFirstPeriodPlan, createPayment, getPayment, handleCallback, buildReturnUrls, getAvailableMethods, refundEntryTicket, PROVIDERS };
