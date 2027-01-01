// 櫃檯修正「尚未完成註冊」會員的聯絡資料（2027-01-01 新增）
//
// 起因：會員註冊時打錯 Email／電話／家長 Email，信收不到、卡在登入與簽署，原本只能請管理員改資料庫。
// 開放範圍（嚴格限縮，避免變成任意改身分的後門）：
//   ① Email      ：Email 尚未驗證的會員 → 改完自動重寄驗證信
//   ② 家長 Email ：聲明書仍在等法定代理人簽署 → 改完（本人已簽者）自動重寄家長簽署連結
//   ③ 電話       ：僅限「剛註冊（7 天內）、自助註冊、Email 未驗證、非家庭成員、沒有家庭成員掛在底下、
//                  且沒有任何入場／課程／票券／付款等紀錄」，新電話不得與其他會員重複
// 每次修改寫 memberContactFixLogs（誰、何時、舊值、新值）。
const { getDb } = require('../config/firebase');
const { phoneVariants } = require('./memberService');

const LOG = 'memberContactFixLogs';
const PHONE_FIX_WINDOW_DAYS = 7;
const PHONE_RE = /^09\d{8}$|^\+\d{7,15}$/;
const EMAIL_RE = /^[^\s@一-鿿]+@[^\s@一-鿿]+\.[^\s@一-鿿]+$/;

// 有這些紀錄就視為「已經在使用」，不可改電話（[集合, 會員欄位]）
const ACTIVITY_COLLECTIONS = [
  ['checkIns', 'memberId'], ['pendingCheckIns', 'memberId'], ['courseEnrollments', 'memberId'],
  ['courseRegistrations', 'memberId'], ['memberPasses', 'memberId'], ['singleEntryTickets', 'memberId'],
  ['discountCards', 'ownerMemberId'], ['legacyBlackCards', 'memberId'], ['transactions', 'memberId'],
  ['payments', 'memberId'], ['transferRecords', 'memberId'], ['installmentPlans', 'memberId'],
  ['competitionRegistrations', 'memberId'], ['experienceBookings', 'memberId'], ['equipmentRentals', 'memberId'],
  ['fallTestBookings', 'memberId'], ['fallTests', 'memberId'], ['teamApplications', 'memberId'],
];

const toMs = (t) => (t?.toMillis ? t.toMillis() : (t instanceof Date ? t.getTime() : (t?._seconds ? t._seconds * 1000 : null)));

const findActivity = async (db, memberId) => {
  const hits = await Promise.all(ACTIVITY_COLLECTIONS.map(async ([col, field]) => {
    const s = await db.collection(col).where(field, '==', memberId).select().limit(1).get();
    return s.empty ? null : col;
  }));
  return hits.filter(Boolean);
};

// 三個欄位各自是否可改（給畫面顯示用，也是 apply 的權威判斷）
const getEligibility = async (memberId) => {
  const db = getDb();
  const mDoc = await db.collection('members').doc(memberId).get();
  if (!mDoc.exists) throw { status: 404, code: 'NOT_FOUND', message: '找不到會員' };
  const m = mDoc.data();
  const wDoc = await db.collection('waivers').doc(memberId).get();
  const w = wDoc.exists ? wDoc.data() : null;

  const out = { memberId, name: m.name, phone: m.phone, email: m.email || null, emailVerified: m.emailVerified === true,
    parentEmail: w?.parentEmail || null };

  // ① Email
  out.canEditEmail = m.emailVerified !== true && m.isChildAccount !== true;
  out.emailReason = out.canEditEmail ? null : (m.isChildAccount ? '家庭成員沒有獨立 Email' : 'Email 已驗證，不可由櫃檯修改');

  // ② 家長 Email
  const waitingParent = !!(w && w.parentRequired === true && w.isComplete !== true && !w.parentSignedAt);
  out.canEditParentEmail = waitingParent;
  out.parentEmailReason = waitingParent ? null : (w?.parentRequired ? '法定代理人已簽署，不可修改' : '此會員不需要法定代理人簽署');

  // ③ 電話
  let phoneReason = null;
  const ageMs = Date.now() - (toMs(m.createdAt) || 0);
  if (m.isChildAccount === true) phoneReason = '家庭成員與家長共用電話，請至家長帳號處理';
  else if (m.registeredBy !== 'self') phoneReason = '非會員自助註冊的帳號，請由管理員處理';
  else if (m.emailVerified === true) phoneReason = 'Email 已驗證，不可由櫃檯修改電話';
  else if (!toMs(m.createdAt) || ageMs > PHONE_FIX_WINDOW_DAYS * 86400e3) phoneReason = `註冊已超過 ${PHONE_FIX_WINDOW_DAYS} 天，請由管理員處理`;
  if (!phoneReason) {
    const kids = await db.collection('members').where('parentMemberId', '==', memberId).select().limit(1).get();
    if (!kids.empty) phoneReason = '此帳號底下已有家庭成員，不可修改電話';
  }
  if (!phoneReason) {
    const act = await findActivity(db, memberId);
    if (act.length) phoneReason = `已有使用紀錄（${act.join('、')}），不可修改電話`;
  }
  out.canEditPhone = !phoneReason;
  out.phoneReason = phoneReason;
  return { out, m, w };
};

const writeLog = (db, staff, memberId, memberName, field, before, after, extra = {}) =>
  db.collection(LOG).add({ memberId, memberName, field, before, after, staffId: staff.id || null, staffName: staff.name || '',
    staffRole: staff.role || null, staffType: staff.type || null, at: new Date(), ...extra });

// body: { email?, parentEmail?, phone? }，欄位沒帶就不動；回傳各欄位結果
const applyFix = async (memberId, body, staff) => {
  const db = getDb();
  const { out: el, m, w } = await getEligibility(memberId);
  const results = {};
  const ref = db.collection('members').doc(memberId);

  const wantEmail = body.email !== undefined && String(body.email).trim() !== '';
  const wantParent = body.parentEmail !== undefined && String(body.parentEmail).trim() !== '';
  const wantPhone = body.phone !== undefined && String(body.phone).trim() !== '';
  if (!wantEmail && !wantParent && !wantPhone) throw { status: 400, code: 'NOTHING_TO_UPDATE', message: '請填寫要修正的欄位' };

  // 先全部驗證，再開始寫入（避免改一半）
  let email, parentEmail, phone;
  if (wantEmail) {
    email = String(body.email).trim().toLowerCase();
    if (!EMAIL_RE.test(email)) throw { status: 400, code: 'INVALID_EMAIL', message: 'Email 格式不正確' };
    if (!el.canEditEmail) throw { status: 403, code: 'EMAIL_LOCKED', message: el.emailReason };
  }
  if (wantParent) {
    parentEmail = String(body.parentEmail).trim().toLowerCase();
    if (!EMAIL_RE.test(parentEmail)) throw { status: 400, code: 'INVALID_PARENT_EMAIL', message: '家長 Email 格式不正確' };
    if (!el.canEditParentEmail) throw { status: 403, code: 'PARENT_EMAIL_LOCKED', message: el.parentEmailReason };
  }
  if (wantPhone) {
    phone = String(body.phone).replace(/[\s\-().]/g, '');
    if (!PHONE_RE.test(phone)) throw { status: 400, code: 'INVALID_PHONE', message: '請輸入台灣手機（09 開頭 10 碼）或國際格式（+ 開頭）' };
    if (!el.canEditPhone) throw { status: 403, code: 'PHONE_LOCKED', message: el.phoneReason };
    if (phone === m.phone) throw { status: 400, code: 'SAME_PHONE', message: '新電話與目前相同' };
    const dup = await db.collection('members').where('phone', 'in', phoneVariants(phone)).limit(5).get();
    if (dup.docs.some(d => d.id !== memberId)) throw { status: 409, code: 'PHONE_EXISTS', message: '此電話號碼已被其他會員使用' };
  }

  const now = new Date();
  if (wantPhone) {
    await ref.update({ phone, phoneCorrectionNote: `${now.toISOString().slice(0, 10)} 櫃檯更正：原 ${m.phone}`, updatedAt: now });
    await writeLog(db, staff, memberId, m.name, 'phone', m.phone, phone);
    results.phone = { ok: true, before: m.phone, after: phone };
  }
  if (wantEmail) {
    await ref.update({ email, emailVerifyToken: null, emailVerifyExpiry: null,
      emailCorrectionNote: `${now.toISOString().slice(0, 10)} 櫃檯更正：原 ${m.email || ''}`, updatedAt: now });
    await writeLog(db, staff, memberId, m.name, 'email', m.email || null, email);
    let sent = false, sendError = null;
    try {
      const r = await require('./emailService').sendEmailVerification(memberId, email, m.name);
      sent = !!r?.success; if (!sent) sendError = r?.error || 'unknown';
    } catch (e) { sendError = e.message; }
    results.email = { ok: true, before: m.email || null, after: email, verificationSent: sent, sendError };
  }
  if (wantParent) {
    await db.collection('waivers').doc(memberId).update({ parentEmail, parentEmailCorrectionNote: `${now.toISOString().slice(0, 10)} 櫃檯更正：原 ${w?.parentEmail || ''}` });
    await writeLog(db, staff, memberId, m.name, 'parentEmail', w?.parentEmail || null, parentEmail);
    let sent = false, sendError = null, note = null;
    if (!w?.memberSignedAt) note = '會員本人尚未簽署，待簽署完成後系統會自動寄給家長';
    else {
      try { await require('./waiverService').resendParentWaiverLink(memberId, staff.id); sent = true; }
      catch (e) { sendError = e.message || e.code || String(e); }
    }
    results.parentEmail = { ok: true, before: w?.parentEmail || null, after: parentEmail, linkSent: sent, sendError, note };
  }
  return results;
};

module.exports = { getEligibility, applyFix, PHONE_FIX_WINDOW_DAYS };
