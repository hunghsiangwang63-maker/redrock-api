/**
 * 付款確認後的共用「後續效果」（離線確認收款與線上付款成功共用同一份，避免兩邊各寫一套漂移）
 *
 * 規則：不論錢是怎麼收的（櫃檯現金、轉帳確認、LINE Pay／街口線上付款），某類訂單「付款確認」之後
 * 要做的事都在這裡——呼叫端只負責「把訂單標成已付款」與「記營收」這兩件跟收款方式有關的事。
 * 全部不拋錯（呼叫端的收款確認不能被通知／補償失敗擋住）。
 */

// 課程／工作坊報名付款確認後：定期票×課程重疊補償、header 同步、工作坊保證金、含入場券、確認通知信
// staffNote：員工在確認時填的備註（線上付款傳 undefined）；fb：找不到資料時的備援欄位
async function afterCoursePaymentConfirmed(db, enrollmentId, { staffNote, fb = {} } = {}) {
  const now = new Date();
  // 定期票 × 課程免費期間重疊補償（政策 2026-07-17；收款確認後才套、冪等、不阻斷）
  try {
    const enDoc = await db.collection('courseEnrollments').doc(enrollmentId).get();
    if (enDoc.exists) {
      const en = enDoc.data();
      await require('../services/passOverlapService').applyCourseOverlapPassExtension({ memberId: en.memberId, courseId: en.courseId });
      // 雙寫（Phase 1）：連動更新 header 的 paymentStatus（+staffNote，若這次有填）
      try {
        const { updateRegistrationStatusByCourseMember } = require('../services/courseRegistrationService');
        await updateRegistrationStatusByCourseMember(db, en.memberId, en.courseId, {
          paymentStatus: 'confirmed', paymentConfirmed: true,
          ...(staffNote !== undefined ? { staffNote } : {}),
        });
      } catch (e2) { console.error('[雙寫] header 付款確認更新失敗（不影響收款確認）:', e2.message); }
      // 工作坊保證金：收款確認當下才記入抽屜（比照器材租借押金收取時機，非報名當下）；冪等。
      // ⚠️ 只有實際以現金收取才進「當日結帳」現金加減項——轉帳/線上支付的保證金錢從未進過
      // 抽屜，若無條件當現金記，會讓當日現金虛增（陳錦漩案例：轉帳付款卻被記成＋現金200）。
      // `en.paymentMethod` 讀的是本次確認後的最終值（含上面的 pmOverride 更正），故管理員
      // 若在確認收款當下把付款方式改成轉帳，這裡會正確跟著不記現金。
      if (Number(en.depositAmount) > 0 && !en.depositCollectedAdjDone) {
        try {
          // 2026 整併第二階段：改呼叫共用 recordDepositMovement，「非現金不記」的判斷收斂在該函式內。
          await require('../services/paymentRecording').recordDepositMovement({
            gymId: en.gymId, sign: '+', type: '保證金收取', amount: en.depositAmount,
            paymentMethod: en.paymentMethod,
            note: `${en.memberName || ''}（${en.courseName || ''}）`,
          });
          await db.collection('courseEnrollments').doc(enrollmentId).update({ depositCollectedAdjDone: true, updatedAt: now });
        } catch (e3) { console.error('保證金收取記帳失敗（收款已確認）:', e3.message); }
      }
      // 工作坊「含入場」：收款確認當下自動發一張當天有效入場券（僅一般價/友館價設了 includesEntry
      // 才會走到這；冪等，見 en.entryTicketIssued）
      if (en.needsEntryTicket && !en.entryTicketIssued) {
        try {
          await require('../services/courseService').issueCourseEntryTicket(db, { ...en, id: enrollmentId });
          await db.collection('courseEnrollments').doc(enrollmentId).update({ entryTicketIssued: true, updatedAt: now });
        } catch (e4) { console.error('工作坊入場券發放失敗（收款已確認）:', e4.message); }
      }
    }
  } catch (e) { console.error('課程重疊補償失敗（收款已確認）:', e.message); }
  // 課程/工作坊確認收款通知信（運動按摩附注意事項；附場次清單）
  try {
    const enDoc2 = await db.collection('courseEnrollments').doc(enrollmentId).get();
    const en2 = enDoc2.exists ? enDoc2.data() : {};
    const cDoc = en2.courseId ? await db.collection('courses').doc(en2.courseId).get() : null;
    const c2 = cDoc && cDoc.exists ? cDoc.data() : {};
    const _rn = require('../services/registrationNotify');
    const itemName = c2.name || fb.courseName || en2.courseName || '課程';
    // 該報名對象此課程的場次清單（非取消、非補課/試上；依日期排序）
    // ⚠ 用 en2.memberId（該筆報名記錄本身的擁有者）而非 fb.memberId：家長代子女報名時，
    // transferRecords.memberId 出於防偽造安全考量固定是登入會員本人（家長），
    // 但實際報名對象（courseEnrollments.memberId）才是子女——若用 fb.memberId 查場次會查到 0 筆。
    let sessions = null;
    if (en2.courseId && en2.memberId) {
      const enAll = await db.collection('courseEnrollments')
        .where('courseId', '==', en2.courseId).where('memberId', '==', en2.memberId)
        .where('status', 'in', ['confirmed', 'leave'])
        .select('date', 'startTime', 'endTime', 'isMakeup', 'isTrial').get();
      sessions = enAll.docs.map(d => d.data()).filter(e => !e.isMakeup && !e.isTrial && e.date)
        .map(e => ({ date: e.date, startTime: e.startTime, endTime: e.endTime }))
        .sort((a, b) => (a.date || '').localeCompare(b.date || '') || (a.startTime || '').localeCompare(b.startTime || ''));
    }
    _rn.notifyRegConfirmed({
      // memberId 改用 en2.memberId（實際報名對象，可能是子會員）——registrationNotify 的
      // resolveMemberEmails 對子會員會解析「主家長＋全部共同家長」的 email，兩邊都收得到；
      // 若只用上傳轉帳單的 fb.memberId（登入操作者），共同家長中沒操作的那位會收不到。
      memberId: en2.memberId || fb.memberId, memberName: en2.memberName || fb.memberName || '',
      typeLabel: c2.type === 'workshop' ? '工作坊' : '課程',
      itemName, gymId: fb.gymId || c2.gymId, massage: _rn.isMassage(itemName),
      sessions,
    });
  } catch (e) { console.error('[Email] 課程確認通知', e.message); }
}


// 線上付款方式 → 帳務用付款方式（只認系統支援的，其餘（如 mock）當轉帳；全站單一來源）
function ledgerMethod(provider) {
  return require('./installmentService').VALID_PAYMENT_METHODS.includes(provider) ? provider : 'transfer';
}

// 課程營收認列日：最後一堂課（課程結束日；無則無限練習迄日；再無則最後場次日）——與報名當下記帳同規則
async function courseRecognitionDate(db, courseId) {
  const cDoc = await db.collection('courses').doc(courseId).get();
  const c = cDoc.exists ? cDoc.data() : {};
  if (c.endDate || c.unlimitedPracticeEnd) return c.endDate || c.unlimitedPracticeEnd;
  const ss = await db.collection('courseSessions').where('courseId', '==', courseId).get();
  const dates = ss.docs.map(d => d.data()).filter(x => x.status !== 'cancelled').map(x => x.date).filter(Boolean).sort();
  return dates.length ? dates[dates.length - 1] : null;
}

// 比賽報名付款確認後：預收營收（認列在比賽前一天）＋確認通知信（離線確認收款同一組）
async function afterCompetitionPaymentConfirmed(db, regId, { staff = null } = {}) {
  try { await require('./competitionService').recordCompetitionRevenue({ db, regId, sign: 1, staffId: staff?.id || null, staffName: staff?.name || '線上付款' }); }
  catch (e) { console.error('比賽記帳失敗', e.message); }
  try {
    const reg = (await db.collection('competitionRegistrations').doc(regId).get()).data() || {};
    const comp = reg.competitionId ? ((await db.collection('competitions').doc(reg.competitionId).get()).data() || {}) : {};
    require('./registrationNotify').notifyRegConfirmed({
      to: reg.email, memberId: reg.memberId, memberName: reg.name || reg.memberName || '',
      typeLabel: '比賽', itemName: comp.name || reg.competitionName || '比賽', gymId: comp.gymId, massage: false,
    });
  } catch (e) { console.error('[Email] 比賽確認通知', e.message); }
}

// 體驗／試上預約付款確認後：營收（認列活動日、扣保險）、試上名單標已付款並通知教練、發入場券、確認信。
// 教練排課（建立課程／場次／排班）仍由員工在「指定教練」時處理。冪等：營收、發券、信件都有各自的冪等保護。
async function afterExperiencePaymentConfirmed(db, bookingId, { staff = null, wasAlreadyConfirmed = false } = {}) {
  const { recordExperienceRevenue, syncExperienceTickets } = require('./experienceService');
  const ref = db.collection('experienceBookings').doc(bookingId);
  const booking = { id: bookingId, ...(await ref.get()).data() };
  if (booking.kind === 'trial' && booking.trialEnrollmentId) {
    try {
      const enRef = db.collection('courseEnrollments').doc(booking.trialEnrollmentId);
      const enDoc = await enRef.get();
      if (enDoc.exists && enDoc.data().status !== 'cancelled') {
        const wasPaid = enDoc.data().paymentStatus === 'paid';
        await enRef.update({ paymentStatus: 'paid', paymentDeadline: null, updatedAt: new Date() });
        if (!wasPaid) require('./courseService').notifyTrialPaidToCoaches({ id: enDoc.id, ...enDoc.data() });
      }
    } catch (e) { console.error('[試上名單標已付款]', e.message); }
  }
  await recordExperienceRevenue(db, ref, booking, staff).catch(e => console.error('[體驗營收]', e.message));
  await syncExperienceTickets(db, booking, staff, true).catch(e => console.error('[體驗發券]', e.message));
  if (!wasAlreadyConfirmed && booking.contactEmail) {
    try {
      const gymDoc = await db.collection('gyms').doc(booking.gymId).get();
      require('./emailService').sendExperienceBookingConfirmation(booking.contactEmail, booking.contactName, booking, gymDoc.exists ? gymDoc.data().email : undefined)
        .catch(e => console.error('[Email]', e.message));
    } catch (e) { console.error('[Email] 體驗確認通知', e.message); }
  }
}

module.exports = { afterCoursePaymentConfirmed, afterCompetitionPaymentConfirmed, afterExperiencePaymentConfirmed, ledgerMethod, courseRecognitionDate };
