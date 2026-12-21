/**
 * Waiver Service
 */
const { getDb, getStorage, COLLECTIONS, FieldPath } = require('../config/firebase');
const { v4: uuidv4 } = require('uuid');
const dayjs = require('dayjs');

// ── 簽名圖：內嵌 base64 存 Firestore（消除 Firebase Storage 硬依賴）────────
// 早期版本上傳 Firebase Storage；但 Storage 在部署環境取 token 會失敗（oauth2 token
// 錯誤），且上傳在寫入 waiver 文件之前 → 整個簽署 throw、完全沒建 waiver 記錄，
// 卡死新會員入場前置流程。比照會員 QR（1.x「移除 QR 上傳 Storage」）改為直接內嵌
// base64 data URL：簽名屬個資，存 Firestore 私有文件即可，顯示時 <img> 直接吃 data URL
// （signFields 對 data:/http 值原樣放行）。舊資料的 Storage 路徑仍由 signFields 正常簽名。
const uploadSignature = async (memberId, type, base64Data) => {
  if (!base64Data || typeof base64Data !== 'string') return '';
  return base64Data.startsWith('data:')
    ? base64Data
    : `data:image/png;base64,${base64Data.replace(/^data:image\/\w+;base64,/, '')}`;
};

// ── 建立/更新 Waiver ─────────────────────────────────────────────
const signWaiver = async ({ memberId, memberName, isMinor, isChildAccount, signatureData, parentEmail, parentName, parentPhone, parentRelation, staffId, ip }) => {
  const db = getDb();

  // 檢查是否已簽（鎖定後不可修改）——只需要 isComplete 一個欄位；DocumentReference 沒有 .select()，
  // 改用 collection query + documentId() 過濾（QuerySnapshot：.empty/.docs[0] 取代 .exists/.data()）
  // （與下方「waiver 內容範本」讀取互不相依 → 同時發出；已鎖定的少數情況多讀一筆範本，2026-10-14）
  const [existingSnap, contentDoc] = await Promise.all([
    db.collection(COLLECTIONS.WAIVERS)
      .where(FieldPath.documentId(), '==', memberId).select('isComplete').limit(1).get(),
    // 取得目前的 waiver 內容範本，作為簽署當下的文字快照（之後即使範本內容更新，
    // 已簽署紀錄仍會顯示簽署當時的版本，確保簽署紀錄的法律效力不受後續編輯影響）
    db.collection('systemSettings').doc('waiver').get(),
  ]);
  if (!existingSnap.empty && existingSnap.docs[0].data().isComplete) {
    throw { code: 'WAIVER_LOCKED', message: 'Waiver 已簽署完成，不可修改' };
  }

  const contentSnapshot = contentDoc.exists ? { zh: contentDoc.data().zh || '', en: contentDoc.data().en || '', ja: contentDoc.data().ja || '' } : { zh: '', en: '', ja: '' };

  // 上傳簽名圖
  const memberSignatureUrl = await uploadSignature(memberId, 'member', signatureData);

  const now = new Date();
  const waiver = {
    memberId,
    memberName,
    memberSignatureUrl,
    memberSignedAt: now,
    memberSignedIp: ip || null,
    memberSignedBy: staffId || 'self',
    parentRequired: isMinor,
    isComplete: !isMinor || !!isChildAccount, // 成年或子會員代簽直接完成
    source: 'new',
    lockedAt: isMinor ? null : now,
    createdAt: now,
    contentSnapshot, // 簽署當下的條款文字快照
  };

  if (isMinor && !isChildAccount) {
    // 產生家長簽名 token（子會員不需要額外的家長簽名流程）
    const token = uuidv4();
    const expiry = dayjs().add(parseInt(process.env.WAIVER_PARENT_TOKEN_HOURS) || 72, 'hour').toDate();

    Object.assign(waiver, {
      parentName: parentName || null,
      parentEmail: parentEmail,
      parentPhone: parentPhone || null,
      parentRelation: parentRelation || null,
      parentSignToken: token,
      parentSignTokenExpiry: expiry,
    });
  }

  await db.collection(COLLECTIONS.WAIVERS).doc(memberId).set(waiver, { merge: true });

  // 更新封鎖狀態
  const memberService = require('./memberService');
  const blockReasons = await memberService.refreshBlockStatus(memberId);

  // 家長簽名 Email：改為「本人 waiver + 墜測同意書皆簽完」才寄一封統一連結（見 maybeSendParentSignEmail）。
  // 此處不再直接寄；若此時墜測同意書也已簽 → helper 會立即寄，否則等墜測簽完那端觸發。
  if (isMinor && !isChildAccount && parentEmail) {
    try { await maybeSendParentSignEmail(memberId); }
    catch (e) { console.error('家長簽署 Email 觸發失敗（會員本人簽署已保存）:', e.message); }
  }

  return { waiver, parentRequired: isMinor, blockReasons };
};

// ── 統一家長簽署 Email ────────────────────────────────────────────
// 未成年會員的「風險安全聲明書」與「墜落測驗同意書」家長簽名，統一成「本人兩份都簽完後
// 寄一封 email、家長進同一頁一次簽名套用兩份」。此 helper 在 waiver 簽署端與墜測同意書
// 簽署端各呼叫一次；只有當「本人 waiver 已簽 + 本人墜測同意書已簽 + 家長尚未簽 + 尚未寄過」
// 才真正寄出（冪等，避免重複寄；提醒改用 resendParentWaiverLink）。
const maybeSendParentSignEmail = async (memberId) => {
  const db = getDb();
  // DocumentReference 沒有 .select()——改用 collection query + documentId() 過濾
  // （QuerySnapshot：.empty/.docs[0] 取代 .exists/.data()，.docs[0].ref 取代原本的 waiverDoc.ref）
  const waiverSnap = await db.collection(COLLECTIONS.WAIVERS)
    .where(FieldPath.documentId(), '==', memberId)
    .select('parentRequired', 'isComplete', 'parentSignedAt', 'parentEmail', 'memberSignedAt',
      'parentEmailSentAt', 'parentSignToken', 'memberName', 'parentName').limit(1).get();
  if (waiverSnap.empty) return { sent: false, reason: 'no_waiver' };
  const waiverRef = waiverSnap.docs[0].ref;
  const w = waiverSnap.docs[0].data();
  if (!w.parentRequired || w.isComplete || w.parentSignedAt) return { sent: false, reason: 'not_required_or_done' };
  if (!w.parentEmail) return { sent: false, reason: 'no_parent_email' };
  if (!w.memberSignedAt) return { sent: false, reason: 'member_waiver_unsigned' };
  if (w.parentEmailSentAt) return { sent: false, reason: 'already_sent' }; // 冪等；提醒走 resend

  // 本人墜測同意書是否已簽（任一簽署紀錄存在即可）
  const ftSnap = await db.collection('fallTestSignatures').where('memberId', '==', memberId).select().limit(1).get();
  if (ftSnap.empty) return { sent: false, reason: 'consent_unsigned' };

  // 確保 token 存在
  let token = w.parentSignToken;
  if (!token) {
    token = uuidv4();
    await waiverRef.update({ parentSignToken: token, parentSignTokenExpiry: dayjs().add(72, 'hour').toDate() });
  }

  const emailService = require('./emailService');
  await emailService.sendParentWaiverLink(memberId, w.memberName, w.parentEmail, w.parentName, token);
  await waiverRef.update({ parentEmailSentAt: new Date() });
  return { sent: true };
};

// ── 重發家長簽名連結 ──────────────────────────────────────────────
const resendParentWaiverLink = async (memberId, staffId) => {
  const db = getDb();
  // DocumentReference 沒有 .select()——改用 collection query + documentId() 過濾
  const waiverSnap = await db.collection(COLLECTIONS.WAIVERS)
    .where(FieldPath.documentId(), '==', memberId)
    .select('isComplete', 'parentRequired', 'memberName', 'parentEmail', 'parentName').limit(1).get();

  if (waiverSnap.empty) throw { code: 'WAIVER_NOT_FOUND' };

  const waiverRef = waiverSnap.docs[0].ref;
  const waiver = waiverSnap.docs[0].data();
  if (waiver.isComplete) throw { code: 'WAIVER_LOCKED', message: '已完成簽署' };
  if (!waiver.parentRequired) throw { code: 'NO_PARENT_REQUIRED' };

  // 重新產生 token
  const token = uuidv4();
  const expiry = dayjs().add(72, 'hour').toDate();

  await waiverRef.update({
    parentSignToken: token,
    parentSignTokenExpiry: expiry,
  });

  const emailService = require('./emailService');
  await emailService.sendParentWaiverLink(
    memberId, waiver.memberName,
    waiver.parentEmail, waiver.parentName,
    token
  );

  return { message: '已重新發送法定代理人簽名連結' };
};

// ── 合併簽署：風險安全聲明書 + 墜落測驗同意書一次簽名（2026-09-26）───────────
// 不合併底層資料模型（waivers/fallTestSignatures 兩個集合、既有的入場關卡判斷、員工端
// 個別退回重簽/檢視副本機制全部不動）——只合併「簽署這個動作」：用同一張簽名圖，依序
// 呼叫既有的 signWaiver() 與 fallTestService.signConsent()，各自只在「這份還沒簽過」時才寫入，
// 讓「兩份都缺」「員工只退回其中一份」兩種情況都能用同一個端點正確處理。
const signEntryDocs = async ({
  memberId, memberName, isMinor, isChildAccount, signatureData, childSignatureData,
  parentEmail, parentName, parentPhone, parentRelation,
  watchPercent, agreedParagraphs, staffId, ip,
}) => {
  const db = getDb();

  // 「本人是否已簽過 waiver」看 memberSignedAt（比 isComplete 精準——isComplete 對「等家長」
  // 與「本人已簽」皆為 false，但 memberSignedAt 只在本人真的簽過才會有值）
  const fallTestService = require('./fallTestService');
  // 兩個檢查互不相依 → 同時發出（2026-10-14）
  const [waiverSnap, hasConsent] = await Promise.all([
    db.collection(COLLECTIONS.WAIVERS)
      .where(FieldPath.documentId(), '==', memberId).select('memberSignedAt', 'isComplete', 'parentRequired').limit(1).get(),
    fallTestService.hasConsentSignature(memberId),
  ]);
  // 殘留狀態防呆（2026-10-17，林佑誠）：舊版 waiver/reset 沒清 memberSignedAt，留下「isComplete=false
  // 但本人已簽時間仍在」且不需家長的矛盾資料 → 視為缺 waiver，允許重簽（需家長者 isComplete=false 是
  // 正常的「等家長」，不可重簽）
  const wd = waiverSnap.empty ? null : waiverSnap.docs[0].data();
  const needsWaiver = !wd || !wd.memberSignedAt || (!wd.isComplete && !wd.parentRequired);
  const needsFallTest = !hasConsent;

  if (!needsWaiver && !needsFallTest) {
    throw { code: 'ALREADY_COMPLETE', message: '兩份文件皆已完成簽署' };
  }

  let waiverResult = null;
  if (needsWaiver) {
    waiverResult = await signWaiver({
      memberId, memberName, isMinor, isChildAccount, signatureData,
      parentEmail, parentName, parentPhone, parentRelation, staffId, ip,
    });
  }

  let fallTestResult = null;
  if (needsFallTest) {
    fallTestResult = await fallTestService.signConsent({ memberId, signatureData, watchPercent, agreedParagraphs, isMinor });
  }

  // 子會員「小朋友自己的簽名」（保險要保書的被保險人簽名欄用；與家長代簽的簽名分開存，只有這次簽署有附才寫入，不補舊資料）
  if (childSignatureData && isChildAccount) {
    try {
      const childSignatureUrl = await uploadSignature(memberId, 'child', childSignatureData);
      await db.collection(COLLECTIONS.WAIVERS).doc(memberId).set({ childSignatureUrl, childSignedAt: new Date() }, { merge: true });
    } catch (e) { console.error('[入場文件簽署] 小朋友簽名存檔失敗（不影響簽署）:', e.message); }
  }

  // 兩份各自的寫入內部都已各自呼叫過 maybeSendParentSignEmail（沿用既有機制，冪等、
  // 只在兩份皆已存在時才真的寄出）；這裡再算一次最終 blockReasons 回傳給呼叫端。
  const memberService = require('./memberService');
  const blockReasons = await memberService.refreshBlockStatus(memberId);

  return { waiverResult, fallTestResult, blockReasons, parentRequired: isMinor };
};

module.exports = { signWaiver, signEntryDocs, uploadSignature, resendParentWaiverLink, maybeSendParentSignEmail };
