/**
 * checkin/cancel.js — 入場取消：cancelCheckIn（退票券/沖銷退款）＋ revertRenewal（續約還原）
 * 由 checkinService.js 拆分（2026-07-13 refactor）；函式本體逐字搬移、行為不變。
 */
const { getDb, COLLECTIONS } = require('../../config/firebase');
const { refundBlackCard } = require('../legacyCardService');
const dayjs = require('dayjs');

const revertRenewal = async (db, checkIn, now) => {
  const meta = checkIn.renewMeta;
  if (!meta || !meta.passId || !meta.before) return;
  const passRef = db.collection(COLLECTIONS.MEMBER_PASSES).doc(meta.passId);
  const passDoc = await passRef.get();
  if (passDoc.exists) {
    await passRef.update({
      endDate: meta.before.endDate,
      status: meta.before.status,
      credits: meta.before.credits ?? null,
      originalCredits: meta.before.originalCredits ?? null,
      installmentPlanId: meta.before.installmentPlanId || null,
      updatedAt: now,
    });
  }
  if (meta.planId) {
    // 續約分期：作廢計畫 + 沖銷已繳期營收（首期由 createInstallmentPlan 認列，取消須沖）
    await require('../installmentService').cancelInstallmentPlan(db, meta.planId, { reason: '續約取消' }).catch(() => {});
  }
  if (meta.plan === 'full' && meta.renewalPrice > 0) {
    const { recordTransaction } = require('../../utils/revenueLedger');
    await recordTransaction(db, {
      gymId: checkIn.gymId, type: 'refund', totalAmount: -Math.abs(meta.renewalPrice),
      paymentMethod: checkIn.paymentMethod || 'cash',
      memberId: checkIn.memberId, memberName: checkIn.memberName || '',
      relatedId: meta.passId, notes: '定期票續約取消沖銷',
    }).catch(() => {});
  }
};

// ── 取消入場通知（同館 gym_manager＋super_admin；失敗不阻斷主流程）─────────
// 直接取消（此函式）過去完全不通知管理員（2026-08-06 補上，見下方 notifyCancelCheckin 呼叫）。
// 原本另有一條「申請取消→管理員核准」的審核流程（cancelCheckin.js），但全前端從未呼叫過、
// 正式環境 0 筆資料，已於 2026-08-17 確認為死碼並整條移除，不再是兩條並存的路徑。
const notifyCancelCheckin = ({ gymId, memberName, staffName, force, staffId }) => {
  const { notifyGymManagers } = require('../notificationService');
  const body = `${staffName || '員工'} 取消了 ${memberName || '會員'} 的入場記錄${force ? '（強制取消，已超過10分鐘時限）' : ''}`;
  return notifyGymManagers({ gymId, type: 'checkin_cancelled', title: '入場已取消', body, excludeStaffId: staffId });
};

// ── 取消入場（10分鐘內）────────────────────────────────────────
const cancelCheckIn = async (checkInId, staffId, force = false, staffName = null, opts = {}) => {
  const db = getDb();

  // 防護：Firestore 文件 id 限制（保留字 __x__、空值、含 "/"、"."、".." 會丟底層錯誤）
  // 提早回乾淨的 NOT_FOUND，避免把 Firestore 內部錯誤往外拋
  if (typeof checkInId !== 'string' || !checkInId.trim()
      || checkInId.includes('/') || checkInId === '.' || checkInId === '..'
      || /^__.*__$/.test(checkInId)) {
    throw { code: 'CHECKIN_NOT_FOUND', message: '入場紀錄不存在' };
  }

  const checkInRef = db.collection(COLLECTIONS.CHECK_INS).doc(checkInId);
  const checkInDoc = await checkInRef.get();

  if (!checkInDoc.exists) throw { code: 'CHECKIN_NOT_FOUND', message: '入場紀錄不存在' };

  const checkIn = checkInDoc.data();
  if (checkIn.isCancelled) throw { code: 'ALREADY_CANCELLED', message: '此入場紀錄已取消' };

  const minutesSince = dayjs().diff(dayjs(checkIn.checkedInAt.toDate()), 'minute');
  if (minutesSince > 10 && !force) throw { code: 'CANCEL_WINDOW_EXPIRED', message: '已超過10分鐘取消時限' };

  const now = new Date();

  // 退回票券（黑卡/單次券/折扣卡/購卡入場/紅利）
  if (checkIn.entryType === 'black_card' && checkIn.blackCardId) {
    await refundBlackCard(checkIn.blackCardId); // legacyBlackCards：與扣點同源
  } else if (checkIn.entryType === 'bonus' && checkIn.bonusId) {
    // 紅利入場取消 → 還原紅利（否則會員的免費入場永久消失）
    const bonusDoc = await db.collection('discountBonuses').doc(checkIn.bonusId).get();
    if (bonusDoc.exists) {
      await bonusDoc.ref.update({ isUsed: false, isActive: true, usedAt: null, usedAtGymId: null, updatedAt: now });
    }
  } else if (checkIn.entryType === 'single_entry_ticket' && checkIn.singleEntryTicketId) {
    await db.collection(COLLECTIONS.SINGLE_ENTRY_TICKETS).doc(checkIn.singleEntryTicketId).update({
      status: 'active',
      usedAt: null,
      usedCheckInId: null,
      updatedAt: now,
    });
  } else if (checkIn.entryType === 'discount_card' && checkIn.discountCardId) {
    // 退回優惠卡次數。若這次扣點剛好用罄卡片（remainingCredits 0→isActive:false，見
    // discountCardService.useDiscountCard），取消時要一併恢復 isActive，否則卡片會卡在
    // 「已停用」但其實還有次數可用（2026-09-16 踩雷：王妤㚬案例，remainingCredits 還原成1
    // 卻仍顯示已停用/移轉、無法再入場）。
    const cardDoc = await db.collection(COLLECTIONS.DISCOUNT_CARDS).doc(checkIn.discountCardId).get();
    if (cardDoc.exists) {
      const restoredCredits = cardDoc.data().remainingCredits + 1;
      await db.collection(COLLECTIONS.DISCOUNT_CARDS).doc(checkIn.discountCardId).update({
        remainingCredits: restoredCredits,
        isActive: restoredCredits > 0,
        updatedAt: now,
      });
    }
  } else if (checkIn.entryType === 'buy_discount_card') {
    // 購買折扣優惠卡入場取消：找到對應優惠卡並刪除（若尚未轉讓）
    const cardSnap = await db.collection(COLLECTIONS.DISCOUNT_CARDS)
      .where('paymentId', '==', checkInId)
      .limit(1).get();
    if (!cardSnap.empty) {
      const card = cardSnap.docs[0].data();
      // 若已轉讓，不可取消
      if (card.transferHistory && card.transferHistory.length > 0) {
        throw { code: 'CARD_TRANSFERRED', message: '折扣優惠卡已轉讓，無法取消入場' };
      }
      if (card.ownerMemberId !== card.originalOwnerMemberId) {
        throw { code: 'CARD_TRANSFERRED', message: '折扣優惠卡已轉讓，無法取消入場' };
      }
      // 若已使用部分次數，不可取消
      if (card.totalUsedCredits > 0) {
        throw { code: 'CARD_USED', message: '折扣優惠卡已使用，無法取消入場' };
      }
      // 作廢優惠卡
      await db.collection(COLLECTIONS.DISCOUNT_CARDS).doc(cardSnap.docs[0].id).update({
        isActive: false,
        cancelledAt: now,
        cancelReason: '入場取消',
        updatedAt: now,
      });
    }
  } else if (checkIn.entryType === 'buy_pass') {
    // 購買新定期票入場取消：作廢對應定期票（此入場即該票的購買點，10 分鐘內取消）
    const passSnap = await db.collection(COLLECTIONS.MEMBER_PASSES)
      .where('paymentId', '==', checkInId)
      .limit(1).get();
    if (!passSnap.empty) {
      const passDoc = passSnap.docs[0];
      await passDoc.ref.update({
        status: 'cancelled', cancelledAt: now, cancelReason: '入場取消', updatedAt: now,
      });
      // 分期購票：作廢分期計畫 + 沖銷已繳期營收（否則留孤兒計畫、且首期票價營收未沖 → 報表多算）
      const planId = passDoc.data().installmentPlanId;
      if (planId) {
        await require('../installmentService').cancelInstallmentPlan(db, planId, { reason: '入場取消' }).catch(() => {});
      }
    }
  }

  // 續約附加還原（獨立於 entryType）
  await revertRenewal(db, checkIn, now);

  // 標記取消
  await checkInRef.update({
    isCancelled: true,
    cancelledAt: now,
    cancelledBy: staffId,
  });

  // 入場費沖銷：原本 confirmCheckIn 對 amountPaid>0 記了一筆 checkin 交易，
  // 取消時須記負向 refund 沖銷，否則營收報表（認列制）會多算已取消入場。
  // （續約款已由 revertRenewal 沖銷；票券/卡退回不涉及金流交易，故只沖 amountPaid。）
  if (checkIn.amountPaid > 0) {
    const { recordTransaction } = require('../../utils/revenueLedger');
    // 沖銷明細（負值）：入場費/岩鞋粉袋分開沖，讓營收日報表 entry/rental 欄對稱拆分
    const _shoes = checkIn.shoesPrice || 0, _chalk = checkIn.chalkPrice || 0;
    const _entryPortion = (checkIn.entryFee != null) ? checkIn.entryFee : Math.max(0, checkIn.amountPaid - _shoes - _chalk);
    await recordTransaction(db, {
      gymId: checkIn.gymId,
      type: 'refund',
      entryType: checkIn.entryType || null,
      totalAmount: -checkIn.amountPaid,
      entryFee: -_entryPortion,        // 反向沖入場費
      shoesPrice: -(_shoes + _chalk),  // 反向沖岩鞋+粉袋
      paymentMethod: checkIn.paymentMethod || 'cash',
      memberId: checkIn.memberId,
      memberName: checkIn.memberName,
      relatedId: checkInId,
      notes: '入場取消退款',
      staffId: staffId || null,
      staffName: null,
    });
  }

  // 更新對應 pendingCheckIn
  if (checkIn.qrToken) {
    await db.collection(COLLECTIONS.PENDING_CHECK_INS).doc(checkIn.qrToken).update({
      status: 'cancelled',
      cancelledAt: now,
      cancelledBy: staffId,
    });
  }

  // 通知同館管理員（不阻斷取消本身）
  await notifyCancelCheckin({ gymId: checkIn.gymId, memberName: checkIn.memberName, staffName, force, staffId }).catch(() => {});

  // 取消自動連動作廢發票（§4.1.3，先從商品銷售、再擴及入場；比照 products.js 的 return 端點；
  // 2026-08-10 定案：此功能本身也要等該館「實際有列印發票」（invoicePrintingEnabled 開啟）才正式
  // 開始，關閉時維持此功能上線前的原本行為）：§9 手動記帳版（invoiceRecords，sourceType:'checkin'）
  // ＋ P3 真實列印版（invoices）各查一次，有已開立的就作廢。入場費本身已由上面的 refund 交易沖銷
  // （見 §4.1 討論），voidRealInvoice 已修正不再疊加結帳加減項，故這裡不會重複扣款。查無/已作廢皆
  // 冪等略過，不阻斷取消本身。
  let invoiceVoided = false;
  const { isInvoicePrintingEnabled, voidRealInvoiceIfIssued } = require('../../routes/invoices');
  if (await isInvoicePrintingEnabled(db, checkIn.gymId)) {
    try {
      const invoiceService = require('../invoiceService');
      const legacyInv = await invoiceService.getActiveInvoice(db, 'checkin', checkInId);
      if (legacyInv) { await invoiceService.voidInvoice(db, legacyInv.id, staffId, staffName, '入場取消自動作廢'); invoiceVoided = true; }
      // 現場續約發票（sourceType:'checkin_renewal'，refId 同為 checkInId）——入場取消會連動沖銷續約款
      // （revertRenewal），對應發票也一併作廢，避免續約已退款、發票仍有效。
      const renewalInv = await invoiceService.getActiveInvoice(db, 'checkin_renewal', checkInId);
      if (renewalInv) { await invoiceService.voidInvoice(db, renewalInv.id, staffId, staffName, '入場取消自動作廢'); invoiceVoided = true; }
    } catch (e) { console.error('[入場取消連動作廢-手動記帳發票]', e.message); }
    try {
      const realInv = await voidRealInvoiceIfIssued(db, { sourceType: 'checkin', refId: checkInId }, staffId, staffName, '入場取消自動作廢');
      if (realInv) invoiceVoided = true;
      const realRenewalInv = await voidRealInvoiceIfIssued(db, { sourceType: 'checkin_renewal', refId: checkInId }, staffId, staffName, '入場取消自動作廢');
      if (realRenewalInv) invoiceVoided = true;
    } catch (e) { console.error('[入場取消連動作廢-真實發票]', e.message); }
  }

  // 線上付款（街口／LINE Pay 先付款再入場）開出的入場券：員工可選擇取消入場時「同時退款」
  // （opts.refundMode：'auto'＝呼叫金流商退款 API；'manual'＝已到金流商後台手動退款，只標記）。
  // 取消與券的還原已先完成（上面）；退款失敗不回滾取消，回傳 refundError 讓員工改用手動退款或稍後重試——
  // 券此時是 active（客人仍可再用），不會有「退了款券還在」以外的狀態。退款成功則券與 QR 一併作廢。
  let refund = null, refundError = null;
  if ((opts.refundMode === 'auto' || opts.refundMode === 'manual') && checkIn.entryType === 'single_entry_ticket' && checkIn.singleEntryTicketId) {
    try {
      refund = await require('../paymentService').refundEntryTicket(checkIn.singleEntryTicketId, {
        staffId, staffName, reason: '取消入場並退款', manual: opts.refundMode === 'manual',
      });
    } catch (e) { refundError = e.message || e.code || '退款失敗'; console.error('[取消入場退款]', checkInId, e.code || e.message); }
  }

  // 這筆入場若有「線上付款的補租」（payments.orderType==='rental_addon'、relatedId＝入場紀錄、已付款）：補租款已併入 checkIn.amountPaid，
  // 上面的取消沖銷已記一筆 −amountPaid 的退款營收（付款方式＝補租的線上付款方式），所以這裡的退款一律 skipLedger，避免重複沖銷。
  //  ‧ 員工選「退款（自動／手動）」→ 一併退回補租款（失敗只回報 rentalRefundError，不回滾取消）
  //  ‧ 沒選退款 → 把補租付款單標為「需退款」（待辦「線上付款需退款」可追蹤，refundLedgerHandled 避免日後處理時重複記帳），不會被遺忘
  let rentalRefunds = [], rentalRefundError = null, rentalFlagged = 0;
  try {
    const paySnap = await db.collection('payments').where('relatedId', '==', checkInId).get();
    const rentalPays = paySnap.docs.filter(d => d.data().orderType === 'rental_addon' && d.data().status === 'paid');
    for (const d of rentalPays) {
      const pay = d.data();
      if (opts.refundMode === 'auto' || opts.refundMode === 'manual') {
        try {
          const r = await require('../paymentService').refundOnlinePayment(d.id, {
            staffId, staffName, reason: '取消入場並退款（補租）', manual: opts.refundMode === 'manual', force: true, skipLedger: true,
          });
          rentalRefunds.push(r);
        } catch (e) { rentalRefundError = e.message || e.code || '補租款退款失敗'; console.error('[取消入場退補租款]', checkInId, e.code || e.message); }
      } else {
        await d.ref.update({ needsRefund: true, businessError: 'checkin_cancelled', refundLedgerHandled: true, updatedAt: now });
        rentalFlagged++;
      }
    }
  } catch (e) { console.error('[取消入場處理補租付款]', checkInId, e.message); }

  return {
    message: `入場已取消，${refund ? '線上付款已' + (refund.method === 'manual' ? '標記為手動退款' : '退款') + '、票券已作廢' : '票券已退回'}${invoiceVoided ? '，發票已自動作廢' : ''}`,
    checkInId, invoiceVoided, refund, refundError, rentalRefunds, rentalRefundError, rentalFlagged,
  };
};

// ── 今日統計 ────────────────────────────────────────────────────
module.exports = { revertRenewal, cancelCheckIn };
