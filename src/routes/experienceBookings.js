const { taiwanToday } = require('../utils/taiwanDate');
const express = require('express');
const { blockOtherGym } = require('../utils/gymScope');
const router = express.Router();
const dayjs = require('dayjs');
const { v4: uuidv4 } = require('uuid');
const { authenticate, authenticateAny, requireManager, requireManagerOrStation } = require('../middleware/auth');
const { getDb, getStorage } = require('../config/firebase');
const XLSX = require('xlsx');
const { sanitizeSheet } = require('../utils/xlsxSafe');
const emailService = require('../services/emailService');
const courseService = require('../services/courseService');
const scheduleService = require('../services/scheduleService');
const memberService = require('../services/memberService');
const { uploadSignature } = require('../services/waiverService');
const { COURSE_TYPES, parseBookingTime, courseTypeLabel, addExperienceToCourseAndSchedule, reassignExperienceCoach,
        updateExperienceSchedule, EXP_TICKET_COLL,
        cleanupExperienceCourseAndSchedule, syncExperienceTickets, voidExperienceTickets, buildInsuranceXlsBuffer,
        defaultSettings, recordExperienceRevenue, reverseExperienceRevenue } = require('../services/experienceService');
const { isUnder4, isMinor, isYouthEligible } = require('../utils/age');
const multer = require('multer');
const { MAX_PARTICIPANTS, buildTemplateBuffer, parseParticipantsBuffer } = require('../utils/participantsSheet');
const sheetUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 2 * 1024 * 1024, files: 1 } });
const tooManyMsg = { code:'TOO_MANY_PARTICIPANTS', message:`參加人員最多 ${MAX_PARTICIPANTS} 人` };
const { checkMemberOwnership } = require('../utils/memberOwnership');
const { notifyRoleInGym } = require('../services/notificationService');
// 訪客體驗/試上原本 email 選填，導致寄不出「已收到預約」通知信（蘇晁永案例：填了預約但
// contactEmail 空白，emailService 呼叫前的 if(contactEmail) guard 靜默跳過寄送）——2026-09-19
// 起兩條訪客路徑（一般體驗 /public、試上 handleTrialBooking 訪客分支）皆改必填＋格式驗證。
const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

// ── 試上：綁定週課場次（另收試上費、免保險、佔名額）─────────────────────
// 共用給登入會員路徑（POST /、memberId 為真）與訪客公開路徑（POST /public、memberId 恆為 null）。
// memberId 恆為 null 時視為訪客：memberId 用不會碰撞的佔位字串 guest_<uuid>（而非字面 null），
// 避免多位訪客報名同一場次時被 Firestore 的 where(memberId==null) 誤判成同一人（ALREADY_ENROLLED / 名額計算漂移）。
async function handleTrialBooking(req, res, db, memberId) {
  const { contactName, contactEmail, contactPhone, paymentDate, bankLastFive, bankName, paidAmount, notes } = req.body;
  const sDoc = await db.collection('courseSessions').doc(req.body.trialSessionId).get();
  if (!sDoc.exists) return res.status(404).json({ code:'SESSION_NOT_FOUND', message:'找不到試上場次' });
  const session = sDoc.data();
  const cDoc = await db.collection('courses').doc(session.courseId).get();
  const course = cDoc.exists ? cDoc.data() : {};
  const category = await courseService.getCategoryOf(db, course.categoryId);
  // 試上開關/試上費走班別規則繼承（梯次可覆寫）
  const trialRules = courseService.resolveRules(course, category);
  if (trialRules.allowTrial !== true) return res.status(400).json({ code:'TRIAL_NOT_ALLOWED', message:'此課程未開放試上' });

  let trialMemberId, trialName, trialEmail, trialPhone, isGuestTrial = false;
  let consentSignatureUrl = null, guardianSignatureUrl = null;

  if (!memberId) {
    // ── 訪客（免登入）試上報名 ──
    isGuestTrial = true;
    const { guestName, guestPhone, guestEmail, guestBirthday, signatureData, guardianSignature } = req.body;
    if (!guestName || !String(guestName).trim()) return res.status(400).json({ code:'MISSING_CONTACT', message:'請填寫姓名' });
    if (!guestPhone || !String(guestPhone).trim()) return res.status(400).json({ code:'MISSING_PHONE', message:'請填寫聯絡電話' });
    if (!guestEmail || !EMAIL_RE.test(String(guestEmail).trim())) return res.status(400).json({ code:'MISSING_EMAIL', message:'請填寫有效的 Email' });
    if (!guestBirthday) return res.status(400).json({ code:'MISSING_BIRTHDAY', message:'請填寫生日' });
    if (isUnder4(guestBirthday)) return res.status(400).json({ code:'AGE_UNDER_5', message:'未滿 4 歲無法報名課程/體驗' });
    // 防呆：小蜘蛛人／青少年（班別大類 group==='youth'）限未滿18歲試上
    if (category?.group === 'youth' && !isYouthEligible(guestBirthday, category)) return res.status(400).json({ code:'YOUTH_COURSE_AGE_LIMIT', message:'此課程限未滿 18 歲學員報名，請確認生日是否填寫正確' });
    if (!signatureData) return res.status(400).json({ code:'CONSENT_REQUIRED', message:'請先完成簽名' });
    if (isMinor(guestBirthday) && !guardianSignature) return res.status(400).json({ code:'GUARDIAN_SIGNATURE_REQUIRED', message:'未滿 18 歲需法定代理人簽名' });
    if (!bankName || !String(bankName).trim()) return res.status(400).json({ code:'MISSING_BANK_NAME', message:'請填寫匯款銀行名稱' });
    if (!paymentDate || !String(paymentDate).trim()) return res.status(400).json({ code:'MISSING_PAYMENT_DATE', message:'請填寫轉帳日期' });
    if (!bankLastFive || !String(bankLastFive).trim()) return res.status(400).json({ code:'MISSING_TRANSFER', message:'請填寫匯款帳號末五碼' });
    if (!(Number(paidAmount) > 0)) return res.status(400).json({ code:'MISSING_PAID_AMOUNT', message:'請填寫實際匯款金額' });

    // 電話比對既有會員命中即直接歸戶（避免忘記登入的已註冊會員被永久卡在無主的訪客佔位 id 上，
    // 詳見 memberService.resolveGuestOrMemberId 註解）；isGuestTrial 維持 true——此旗標控制的是
    // 「這是免登入表單送出」這件事本身（決定要不要伺服器端代建待收款單等），與有沒有找到真實身分無關。
    trialMemberId = (await memberService.resolveGuestOrMemberId(db, guestPhone, 'guest_', guestName)).memberId;
    trialName = String(guestName).trim();
    trialEmail = (guestEmail || '').trim();
    trialPhone = String(guestPhone).trim();
    consentSignatureUrl = await uploadSignature(trialMemberId, 'member', signatureData);
    if (guardianSignature) guardianSignatureUrl = await uploadSignature(trialMemberId, 'guardian', guardianSignature);
  } else {
    // 額滿不再直接擋：報名即佔位、滿了列候補（候補也滿由 enrollTrial 擋 WAITLIST_FULL）
    if (req.body.consentSigned !== true) return res.status(400).json({ code:'CONSENT_REQUIRED', message:'請先簽署免責同意書' });
    // 家長代子帳號報名試上：綁定到子會員（驗證擁有權，比照 /checkin/qr/create）。
    // booking / 名單 / 單日券的 memberId 皆綁子會員，入場時子帳號才拿得到自己的券。
    trialMemberId = memberId;
    trialName = contactName || req.member?.name || '';
    trialEmail = contactEmail || req.member?.email || '';
    trialPhone = contactPhone || req.member?.phone || '';
    if (req.body.childMemberId && req.body.childMemberId !== memberId) {
      const childDoc = await db.collection('members').doc(req.body.childMemberId).get();
      const childData = childDoc.exists ? childDoc.data() : null;
      // 含共同家長 coParentIds（比照 utils/memberOwnership.js checkMemberOwnership 同一套判斷；
      // 此處已先取得 childDoc 供下方姓名/聯絡資訊使用，故直接內嵌判斷避免重複查詢）
      const isMyChild = childData && (childData.parentMemberId === memberId || (Array.isArray(childData.coParentIds) && childData.coParentIds.includes(memberId)));
      if (!isMyChild) {
        return res.status(403).json({ code:'FORBIDDEN', message:'只能為自己或自己的子會員報名試上' });
      }
      const child = childData;
      trialMemberId = req.body.childMemberId;
      trialName = contactName || child.name || '';
      trialEmail = contactEmail || child.email || req.member?.email || '';
      trialPhone = contactPhone || child.phone || req.member?.phone || '';
    }

    // 後端權威：未滿 4 歲無法報名試上（實際參加者＝trialMemberId，家長代子時為子會員）
    const _trialMember = await memberService.getMember(trialMemberId).catch(() => null);
    if (isUnder4(_trialMember)) return res.status(400).json({ code:'AGE_UNDER_5', message:'未滿 4 歲無法報名課程/體驗' });
    // 防呆：小蜘蛛人／青少年限未滿18歲試上——避免家長忘記選子女、用自己身分報名（同 handleEnrollAll 邏輯）
    if (category?.group === 'youth' && !isYouthEligible(_trialMember, category)) {
      return res.status(400).json({ code:'YOUTH_COURSE_AGE_LIMIT', message:'此課程限未滿 18 歲學員報名，請確認報名對象是否正確選擇子女／生日是否填寫正確' });
    }
  }

  const trialFee = courseService.getEffectiveTrialPrice(course, trialRules);
  const id = `trial_${Date.now()}_${Math.random().toString(36).slice(2,6)}`;

  // 報名當下即佔名額（pending 待繳費）：滿→候補。
  // 政策（2026-09-09）：不再設自動取消用的繳費期限——sweepExpiredTrialPayments 已停止排程
  // （陳君秀案例：已在期限內轉帳，只是館方沒點確認收款，就被自動取消整筆試上），改一律人工
  // 在待收款頁確認/處理。courseService.trialPaymentDeadline() 函式本體保留、暫不使用。
  const paymentDeadline = null;
  let trialEnroll;
  try {
    trialEnroll = await courseService.enrollTrial({
      memberId: trialMemberId, memberName: trialName,
      sessionId: req.body.trialSessionId, gymId: session.gymId,
      trialFee, bookingId: id, staffId: null,
      paymentStatus: 'pending', paymentDeadline,
      maxWaitlist: course.maxWaitlist ?? null,
    });
  } catch (e) {
    const code = e.code || 'TRIAL_ENROLL_FAILED';
    return res.status(400).json({ code, message: e.message || '試上報名失敗' });
  }
  const isWaitlist = trialEnroll.status === 'waitlist';
  await db.collection('experienceBookings').doc(id).set({
    id, memberId: trialMemberId, bookedByMemberId: isGuestTrial ? null : memberId, gymId: session.gymId, kind: 'trial',
    trialCourseId: session.courseId, trialSessionId: req.body.trialSessionId, courseName: session.courseName,
    bookingDate: session.date, bookingTime: `${session.startTime||''}~${session.endTime||''}`,
    courseType: 'trial',
    contactName: trialName,
    contactEmail: trialEmail,
    contactPhone: trialPhone,
    participants: [{ name: trialName }],
    numParticipants: 1,
    totalFee: trialFee,
    paymentDate: paymentDate||null, bankLastFive: bankLastFive||null, bankName: bankName||null,
    paymentMethod: isGuestTrial ? 'transfer' : (req.body.paymentMethod || 'transfer'),
    memberPaidAmount: paidAmount ? Number(paidAmount) : null, // 訪客/會員自填實際匯款金額
    consentSigned: true, needsInsurance: false,
    isGuest: isGuestTrial, source: isGuestTrial ? 'public' : null,
    consentSignatureUrl, guardianSignatureUrl,
    notes: notes||'',
    trialEnrollmentId: trialEnroll.enrollmentId,
    isWaitlist, paymentDeadline,
    status: 'pending', createdAt: new Date(), updatedAt: new Date(),
  });

  // 訪客一律轉帳、無登入 session 無法呼叫 /transfers/upload，改由伺服器端直接建立待收款紀錄
  // （否則驗證完的匯款資訊會被丟棄、館方看不到可確認的轉帳單，同 courses.js 訪客路徑的修法）
  if (isGuestTrial && !isWaitlist && trialFee > 0) {
    try {
      const trId = uuidv4();
      await db.collection('transferRecords').doc(trId).set({
        id: trId, orderType: 'experience', refId: id,
        memberId: trialMemberId, memberName: trialName,
        gymId: session.gymId, orderName: '課程試上',
        amount: trialFee, paymentMethod: 'transfer', status: 'pending',
        bankName: (bankName || '').trim() || null,
        bankLastFive: (bankLastFive || '').trim() || null,
        paymentDate: paymentDate || null,
        paidAmount: paidAmount ? Number(paidAmount) : null,
        submittedAt: new Date(), createdAt: new Date(), updatedAt: new Date(),
      });
    } catch (e) { console.error('訪客試上轉帳待收款建立失敗', e.message); }
  }

  // 報名收到 → 寄「繳費通知」給聯絡人（cc 該館）；候補/免費不寄（候補尚不用繳費）。
  // 非同步、失敗不阻斷（2026-09-07：試上原本從未寄過此信，比照一般體驗補齊）。
  if (!isWaitlist && trialFee > 0 && trialEmail) {
    try {
      const _settingsDoc = await db.collection('systemSettings').doc('experienceCourses').get();
      const _settings = _settingsDoc.exists ? _settingsDoc.data() : defaultSettings();
      const _bankKey = session.gymId === 'gym-hsinchu' ? 'hsinchu' : 'shilin';
      const _bank = (_settings.bankInfo || _settings.bank || {})[_bankKey] || null;
      const _gymDoc = await db.collection('gyms').doc(session.gymId).get();
      const _gymCc = _gymDoc.exists ? _gymDoc.data().email : undefined;
      emailService.sendExperienceBookingReceived(
        trialEmail, trialName,
        { kind: 'trial', courseName: session.courseName, bookingDate: session.date, bookingTime: `${session.startTime || ''}~${session.endTime || ''}`, gymId: session.gymId, totalFee: trialFee, isGuest: isGuestTrial, participants: [{ name: trialName }] },
        { bank: _bank, cc: _gymCc, deadline: paymentDeadline },
      ).catch(e => console.error('[Email] 試上報名通知', e.message));
    } catch (e) { console.error('[Email] 試上報名通知', e.message); }
  }

  return res.status(201).json({
    success:true, id, isTrial:true, totalFee: trialFee,
    isWaitlist, paymentDeadline, // 2026-09-09 起一律 null（不再自動取消，見上方 handleTrialBooking 開頭註解）
    message: isWaitlist
      ? '此場次已額滿，已為您排入候補；有名額釋出將依序轉正'
      : '試上預約已送出，名額已為您保留，請於期限內完成付款',
  });
}

router.post('/', authenticateAny, async (req, res) => {
  try {
    const db = getDb();
    const memberId = req.member?.id || req.body.memberId;
    // 🧪 模擬報名：短路，不建真實預約/課程/排班（不佔名額）
    {
      const _sm = memberId ? await require('../services/memberService').getMember(memberId).catch(() => null) : null;
      if (_sm?.isSimulation) return res.json(await require('../services/simulationService').handleSimulatedRegistration(getDb(), { type: 'experience', member: _sm, targetId: req.body.courseType, payload: req.body }));
    }
    const {
      gymId, bookingDate, bookingTime, courseType,
      contactName, contactEmail, contactPhone, facebookName,
      participants, // [{ name, idNumber, birthday, nationality }]
      totalFee, paymentDate, bankLastFive, paymentMethod, notes,
    } = req.body;

    if (req.body.trialSessionId) return handleTrialBooking(req, res, db, memberId);

    if (!gymId) return res.status(400).json({ code:'MISSING_GYM', message:'請選擇場館' });
    if (!bookingDate) return res.status(400).json({ code:'MISSING_DATE', message:'請填寫體驗日期' });
    if (!participants?.length) return res.status(400).json({ code:'MISSING_PARTICIPANTS', message:'請填寫參加人員資料' });
    if (participants.length > MAX_PARTICIPANTS) return res.status(400).json(tooManyMsg);

    // 後端權威：未滿 4 歲無法報名體驗。解析參加者——
    //  1) 若帶 childMemberId → 該子會員；否則登入會員本人（memberId）。
    //  2) 參加者名單 participants 各自帶 birthday（含非會員 walk-in）→ 任一未滿 4 歲亦擋。
    //     參加者生日為前端民國格式（如 "920110"＝民國92年）；也相容 ISO YYYY-MM-DD。
    const _partUnder4 = (s) => {
      if (!s) return false;
      const str = String(s).trim();
      let d;
      if (str.includes('-')) d = dayjs(str);                 // ISO
      else {
        const digits = str.replace(/\D/g, '');
        if (digits.length < 5) return false;                 // 需 年(2-3碼)+MMDD(4碼)
        const year = parseInt(digits.slice(0, -4), 10) + 1911; // 民國→西元
        const mmdd = digits.slice(-4);
        d = dayjs(`${year}-${mmdd.slice(0, 2)}-${mmdd.slice(2, 4)}`);
      }
      return d.isValid() && dayjs().diff(d, 'year') < 4;
    };
    const _bookerId = req.body.childMemberId || memberId;
    if (_bookerId) {
      const _bookerMember = await memberService.getMember(_bookerId).catch(() => null);
      if (isUnder4(_bookerMember)) return res.status(400).json({ code:'AGE_UNDER_5', message:'未滿 4 歲無法報名課程/體驗' });
    }
    if ((participants || []).some(p => _partUnder4(p?.birthday))) {
      return res.status(400).json({ code:'AGE_UNDER_5', message:'未滿 4 歲無法報名課程/體驗' });
    }

    // 後端權威計算費用（不信任前端傳入的 totalFee）：用與前端相同的設定來源
    const _settingsDoc = await db.collection('systemSettings').doc('experienceCourses').get();
    const _settings = _settingsDoc.exists ? _settingsDoc.data() : defaultSettings();
    const _courseTypes = _settings.courseTypes || defaultSettings().courseTypes;
    const _ct = _courseTypes.find(c => c.id === (courseType || 'general'));
    if (!_ct || _ct.active === false) return res.status(400).json({ code:'INVALID_COURSE_TYPE', message:'此體驗課程類型未開放（請改由課程試上報名）' });
    const _n = participants.length;
    let _unitPrice = 0;
    if (_ct.pricingType === 'tiered' && Array.isArray(_ct.tiers)) {
      const _tier = _ct.tiers.find(t => _n >= t.min && _n <= t.max);
      _unitPrice = _tier ? _tier.price : (_ct.tiers[_ct.tiers.length - 1]?.price || 0);
    } else {
      _unitPrice = _ct.price || 0;
    }
    const computedFee = _unitPrice * _n;

    const id = `exp_${Date.now()}_${Math.random().toString(36).slice(2,6)}`;
    await db.collection('experienceBookings').doc(id).set({
      id, memberId, gymId, bookingDate, bookingTime, courseType: courseType||'general',
      contactName: contactName || req.member?.name || '',
      contactEmail: contactEmail || req.member?.email || '',
      contactPhone: contactPhone || req.member?.phone || '',
      facebookName: facebookName||'',
      participants, // 含姓名/身分證/生日/國籍
      numParticipants: participants.length,
      totalFee: computedFee,
      paymentDate: paymentDate||null,
      bankLastFive: bankLastFive||null,
      paymentMethod: paymentMethod || 'transfer', // cash/transfer/linepay/jkopay/taiwanpay；未帶則沿用預設轉帳（供 recordExperienceRevenue 記正確付款方式）
      memberPaidAmount: req.body.paidAmount ? Number(req.body.paidAmount) : null, // 會員自填實際匯款金額
      notes: notes||'',
      status: 'pending', // pending | confirmed | cancelled
      createdAt: new Date(), updatedAt: new Date(),
    });
    // 報名收到 → 寄「繳費通知」給聯絡人（cc 該館）；含應繳金額＋該館匯款帳號。非同步、失敗不阻斷。
    const _bookingEmail = contactEmail || req.member?.email;
    if (_bookingEmail) {
      try {
        const _bankKey = gymId === 'gym-hsinchu' ? 'hsinchu' : 'shilin';
        const _bank = (_settings.bankInfo || _settings.bank || {})[_bankKey] || null;
        const _gymDoc2 = await db.collection('gyms').doc(gymId).get();
        const _gymCc2 = _gymDoc2.exists ? _gymDoc2.data().email : undefined;
        emailService.sendExperienceBookingReceived(
          _bookingEmail, contactName || req.member?.name || '',
          { bookingDate, bookingTime, gymId, numParticipants: participants.length, totalFee: computedFee, participants },
          { bank: _bank, cc: _gymCc2, insuranceFee: _settings.insuranceFee ?? 175 }
        ).catch(e => console.error('[Email] 體驗報名通知', e.message));
      } catch (e) { console.error('[Email] 體驗報名通知', e.message); }
    }
    res.status(201).json({ success:true, id, message:'預約已送出，請於3日內完成匯款' });
  } catch(err) { res.status(500).json({ error:'SERVER_ERROR', message:err.message }); }
});

// ── 參加人員 Excel 範本下載／上傳解析（免登入；員工端、會員端、公開預約頁共用）──
// 只在記憶體解析、不存檔、不寫 log（內含身分證字號）。解析結果由前端填入名單，客人確認後才送出預約。
router.get('/participants-template', (req, res) => {
  const buf = buildTemplateBuffer();
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', "attachment; filename*=UTF-8''" + encodeURIComponent('體驗課程參加人員範本.xlsx'));
  res.send(buf);
});
router.post('/participants-parse', (req, res) => {
  sheetUpload.single('file')(req, res, async (uerr) => {
    if (uerr) return res.status(400).json({ code:'UPLOAD_ERROR', message: uerr.code === 'LIMIT_FILE_SIZE' ? '檔案過大（上限 2MB）' : '上傳失敗' });
    if (!req.file) return res.status(400).json({ code:'NO_FILE', message:'請選擇 Excel 檔案' });
    if (!/\.(xlsx|csv)$/i.test(req.file.originalname || '')) return res.status(400).json({ code:'BAD_TYPE', message:'僅支援 .xlsx／.csv 檔案（舊式 .xls 請另存為 .xlsx）' });
    try {
      res.json({ success: true, ...(await parseParticipantsBuffer(req.file.buffer, req.file.originalname || '')) });
    } catch (e) {
      const known = ['EMPTY_FILE', 'TOO_MANY', 'BAD_FORMAT', 'BAD_TYPE', 'TOO_LARGE'].includes(e.code);
      res.status(400).json({ code: known ? e.code : 'PARSE_ERROR', message: known ? e.message : '無法讀取檔案，請使用範本格式' });
    }
  });
});

// ── GET /experience-bookings/public-settings - 公開讀取（免登入，供公開預約頁顯示課程類型/價格/場館）──
router.get('/public-settings', async (req, res) => {
  try {
    const db = getDb();
    const doc = await db.collection('systemSettings').doc('experienceCourses').get();
    const settings = doc.exists ? doc.data() : defaultSettings();
    const courseTypes = (settings.courseTypes || defaultSettings().courseTypes)
      .filter(c => c.active !== false)
      .map(c => ({ id: c.id, name: c.name, pricingType: c.pricingType || 'fixed', price: c.price || 0, tiers: c.tiers || null }));
    const gymsSnap = await db.collection('gyms').get();
    const gyms = gymsSnap.docs.map(d => ({ id: d.id, name: d.data().name })).filter(g => g.name);
    const bank = settings.bankInfo || settings.bank || null; // 匯款帳號資訊（若有設定）
    res.json({ courseTypes, gyms, insuranceFee: settings.insuranceFee ?? 175, bankInfo: bank, description: settings.description || '' });
  } catch (err) { res.status(500).json({ error: 'SERVER_ERROR', message: err.message }); }
});

// ── POST /experience-bookings/public - 公開預約（免登入、訪客、先轉帳；IP 限流見 index.js）──
// 非會員也能預約體驗課；不建帳號。填的電話若已是註冊會員則直接歸戶（見 resolveGuestOrMemberId），
// 否則 memberId:null，之後註冊用電話認領（claimGuestExperienceBookings）。金額後端權威。
router.post('/public', async (req, res) => {
  try {
    const db = getDb();
    // 訪客試上報名（免登入，memberId 恆為 null → handleTrialBooking 內走訪客分支）
    if (req.body.trialSessionId) return handleTrialBooking(req, res, db, null);

    const {
      gymId, bookingDate, bookingTime, courseType,
      contactName, contactEmail, contactPhone, facebookName,
      participants, paymentDate, bankLastFive, bankName, paidAmount, notes, agreedTerms,
    } = req.body;
    if (!contactName || !String(contactName).trim()) return res.status(400).json({ code:'MISSING_CONTACT', message:'請填寫聯絡人姓名' });
    if (!contactPhone || !String(contactPhone).trim()) return res.status(400).json({ code:'MISSING_PHONE', message:'請填寫聯絡電話' });
    if (!contactEmail || !EMAIL_RE.test(String(contactEmail).trim())) return res.status(400).json({ code:'MISSING_EMAIL', message:'請填寫有效的 Email' });
    if (!gymId) return res.status(400).json({ code:'MISSING_GYM', message:'請選擇場館' });
    if (!bookingDate) return res.status(400).json({ code:'MISSING_DATE', message:'請選擇體驗日期' });
    if (!participants?.length) return res.status(400).json({ code:'MISSING_PARTICIPANTS', message:'請填寫參加人員資料' });
    if (participants.length > MAX_PARTICIPANTS) return res.status(400).json(tooManyMsg);
    if (!bankName || !String(bankName).trim()) return res.status(400).json({ code:'MISSING_BANK_NAME', message:'請填寫匯款銀行名稱' });
    if (!paymentDate || !String(paymentDate).trim()) return res.status(400).json({ code:'MISSING_PAYMENT_DATE', message:'請填寫轉帳日期' });
    if (!bankLastFive || !String(bankLastFive).trim()) return res.status(400).json({ code:'MISSING_TRANSFER', message:'請填寫匯款帳號末五碼' });
    if (!(Number(paidAmount) > 0)) return res.status(400).json({ code:'MISSING_PAID_AMOUNT', message:'請填寫實際匯款金額' });
    if (agreedTerms !== true) return res.status(400).json({ code:'TERMS_REQUIRED', message:'請閱讀並同意注意事項' });

    // 未滿 4 歲擋（參加者生日；公開頁送 ISO 西元 YYYY-MM-DD）
    const _under4 = (s) => { const d = s ? require('dayjs')(String(s)) : null; return d && d.isValid() && require('dayjs')().diff(d, 'year') < 4; };
    if ((participants || []).some(p => _under4(p?.birthday))) return res.status(400).json({ code:'AGE_UNDER_5', message:'未滿 4 歲無法報名體驗' });

    // 後端權威計費（同會員預約邏輯）
    const _sDoc = await db.collection('systemSettings').doc('experienceCourses').get();
    const _settings = _sDoc.exists ? _sDoc.data() : defaultSettings();
    const _courseTypes = _settings.courseTypes || defaultSettings().courseTypes;
    const _ct = _courseTypes.find(c => c.id === (courseType || 'general'));
    if (!_ct || _ct.active === false) return res.status(400).json({ code:'INVALID_COURSE_TYPE', message:'此體驗課程類型未開放' });
    const _n = participants.length;
    let _unit = 0;
    if (_ct.pricingType === 'tiered' && Array.isArray(_ct.tiers)) {
      const _t = _ct.tiers.find(t => _n >= t.min && _n <= t.max);
      _unit = _t ? _t.price : (_ct.tiers[_ct.tiers.length - 1]?.price || 0);
    } else { _unit = _ct.price || 0; }
    const computedFee = _unit * _n;

    // 電話比對既有會員命中即直接歸戶（否則沿用原本的 memberId:null 訪客佔位；一般體驗預約無
    // guest_<uuid> 那套機制，見 memberService.resolveGuestOrMemberId 註解）；isGuest 維持 true——
    // 表示「這是免登入表單送出」，與有沒有找到真實身分無關。
    const { memberId: _resolvedMemberId } = await memberService.resolveGuestOrMemberId(db, contactPhone, null);

    const id = `exp_${Date.now()}_${Math.random().toString(36).slice(2,6)}`;
    await db.collection('experienceBookings').doc(id).set({
      id, memberId: _resolvedMemberId, isGuest: true, source: 'public',
      gymId, bookingDate, bookingTime: bookingTime || '', courseType: courseType || 'general',
      contactName: String(contactName).trim(),
      contactEmail: (contactEmail || '').trim(),
      contactPhone: String(contactPhone).trim(),
      facebookName: facebookName || '',
      participants, numParticipants: _n,
      totalFee: computedFee,
      paymentMethod: 'transfer',
      paymentDate: paymentDate || null,
      bankLastFive: String(bankLastFive).trim(),
      bankName: String(bankName).trim(),
      memberPaidAmount: paidAmount ? Number(paidAmount) : null,
      notes: notes || '',
      agreedTerms: true,
      status: 'pending',
      createdAt: new Date(), updatedAt: new Date(),
    });

    // 訪客一律轉帳、無登入 session 無法呼叫 /transfers/upload，改由伺服器端直接建立待收款紀錄
    // （否則驗證完的匯款資訊會被丟棄、館方看不到可確認的轉帳單，同其他訪客路徑的修法）
    if (computedFee > 0) {
      try {
        const trId = uuidv4();
        await db.collection('transferRecords').doc(trId).set({
          id: trId, orderType: 'experience', refId: id,
          memberId: _resolvedMemberId, memberName: String(contactName).trim(),
          gymId, orderName: '體驗課程',
          amount: computedFee, paymentMethod: 'transfer', status: 'pending',
          bankName: String(bankName).trim(),
          bankLastFive: String(bankLastFive).trim(),
          paymentDate: paymentDate || null,
          paidAmount: paidAmount ? Number(paidAmount) : null,
          submittedAt: new Date(), createdAt: new Date(), updatedAt: new Date(),
        });
      } catch (e) { console.error('訪客體驗轉帳待收款建立失敗', e.message); }
    }

    // 訪客報名原本完全沒有寄出任何確認信（畫面上的匯款資訊看完就沒了）——比照會員路徑補上，
    // 這裡也是「每一位入場體驗的人都需要有個人資料」提醒最需要出現的地方（訪客多半還沒有帳號）。
    if (contactEmail && String(contactEmail).trim()) {
      try {
        const _bankKey = gymId === 'gym-hsinchu' ? 'hsinchu' : 'shilin';
        const _bank = (_settings.bankInfo || _settings.bank || {})[_bankKey] || null;
        const _gymDoc3 = await db.collection('gyms').doc(gymId).get();
        const _gymCc3 = _gymDoc3.exists ? _gymDoc3.data().email : undefined;
        emailService.sendExperienceBookingReceived(
          String(contactEmail).trim(), String(contactName).trim(),
          { bookingDate, bookingTime: bookingTime || '', gymId, numParticipants: _n, totalFee: computedFee, participants },
          { bank: _bank, cc: _gymCc3, insuranceFee: _settings.insuranceFee ?? 175 }
        ).catch(e => console.error('[Email] 訪客體驗報名通知', e.message));
      } catch (e) { console.error('[Email] 訪客體驗報名通知', e.message); }
    }
    res.status(201).json({ success: true, id, totalFee: computedFee, message: '預約已送出！請於 3 日內完成匯款，我們確認後會與您聯繫。' });
  } catch (err) { res.status(500).json({ error: 'SERVER_ERROR', message: err.message }); }
});

// ── GET /experience-bookings - 員工查詢 ────────────────────────────
// 體驗/試上預約每筆的「已開立發票」狀態 join（依 bookingId 批次查，比照課程/比賽同款邏輯——優先
// 真實列印版 invoices，缺才退回過渡期 §9 手動記帳版 invoiceRecords，兩邊都有以真實列印版為準）。
// 供「🧾 開立發票」固定按鍵在列表上直接反白顯示狀態＋號碼。
const attachInvoiceStatus = async (db, bookings) => {
  const ids = [...new Set(bookings.map(b => b.id).filter(Boolean))];
  const chunks = [];
  for (let i = 0; i < ids.length; i += 10) chunks.push(ids.slice(i, i + 10));
  const invoiceMap = {};
  // 名單筆數多時（多批次查詢）原本逐批依序 await，一批批排隊會讓等待時間線性拉長；
  // 每批的兩個查詢彼此獨立、批次之間也彼此獨立，全部一次平行送出即可。
  const results = await Promise.all(chunks.map(chunk => Promise.all([
    db.collection('invoices').where('refId', 'in', chunk).get(),
    db.collection('invoiceRecords').where('refId', 'in', chunk).get(),
  ])));
  results.forEach(([realSnap, legacySnap]) => {
    legacySnap.docs.forEach(d => {
      const v = d.data();
      if (v.sourceType !== 'experience' || v.status === 'voided') return;
      invoiceMap[v.refId] = { invoiceNo: v.invoiceNo || '', amount: Number(v.amount) || 0 };
    });
    realSnap.docs.forEach(d => {
      const v = d.data();
      if (v.sourceType !== 'experience' || v.status !== 'issued') return;
      invoiceMap[v.refId] = { invoiceNo: v.invoiceNo || '', amount: Number(v.amount) || 0 };
    });
  });
  bookings.forEach(b => {
    const info = invoiceMap[b.id];
    if (info) { b.invoiceNo = info.invoiceNo; b.invoicedAmount = info.amount; }
  });
};

router.get('/', authenticate, async (req, res) => {
  try {
    const db = getDb();
    const { gymId, status, from, to } = req.query;
    const effectiveGymId = req.staff.role==='super_admin' ? gymId : req.staff.gymId;
    let ref = db.collection('experienceBookings');
    if (effectiveGymId) ref = ref.where('gymId','==',effectiveGymId);
    if (status) ref = ref.where('status','==',status);
    const snap = await ref.select(...STAFF_LIST_FIELDS).get();
    let bookings = snap.docs.map(d=>({ id:d.id,...d.data() }));
    if (from) bookings = bookings.filter(b=>b.bookingDate>=from);
    if (to)   bookings = bookings.filter(b=>b.bookingDate<=to);
    bookings.sort((a,b)=>a.bookingDate.localeCompare(b.bookingDate));
    await attachInvoiceStatus(db, bookings);
    res.json({ bookings, courseTypes: COURSE_TYPES });
  } catch(err) { res.status(500).json({ error:'SERVER_ERROR', message:err.message }); }
});

// ── GET /experience-bookings/my - 會員查自己的 ─────────────────────
// ⚠️ /my 用「白名單投影」排除肥欄位（consentSignatureUrl/guardianSignatureUrl 簽名圖 base64 ~100KB+、
// staffNote 系列員工備註）——此端點一個會員 session 會被打 4 次（首頁/onboarding gate/課程頁/體驗頁），
// 訪客試上線上簽名（3.180.0）被電話認領後簽名圖會掛到會員名下、隨時間累積。
// 【維護注意】booking 文件若新增「會員端要顯示」的欄位，必須同步加進這份白名單，否則會員端會靜默看不到
// （2026-08-27 補投影；清單＝正式資料全欄位 ∪ 程式會寫入的欄位 − 上述肥欄位，當時已逐一核對）。
const MY_BOOKING_FIELDS = [
  'agreedTerms', 'bankLastFive', 'bookedByMemberId', 'bookingDate', 'bookingTime', 'claimedFromGuest',
  'coachFee', 'coachFeeAdjDone', 'coachFeeSetAt', 'coachFeeSetBy', 'coachId', 'coachName',
  'confirmedAt', 'confirmedBy', 'confirmedByName', 'consentSigned', 'contactEmail', 'contactName', 'contactPhone',
  'correctionNote', 'courseId', 'courseName', 'courseType', 'createdAt', 'editedAt', 'editedBy', 'editedByName',
  'facebookName', 'financeFixNote', 'financeUpdatedAt', 'financeUpdatedBy', 'financeUpdatedByName',
  'gymId', 'id', 'insuranceNote', 'insuranceSkipped', 'invoiceAmount', 'isGuest', 'isWaitlist', 'kind',
  'memberId', 'memberPaidAmount', 'needsInsurance', 'notes', 'numParticipants', 'participants',
  'paymentConfirmed', 'paymentDate', 'paymentDeadline', 'paymentMethod', 'paymentRejectReason', 'paymentRejectedAt',
  'paymentStatus', 'revenueAmount', 'revenueRecorded', 'revenueReversed', 'scheduleShiftId', 'sessionId', 'source',
  'status', 'ticketsIssued', 'ticketsIssuedAt', 'totalFee', 'trialCourseId', 'trialEnrollmentId', 'trialSessionId',
  'updatedAt', 'cancelReason', 'cancelledAt', 'paidAt',
  'wasReturned', 'lastReturnType', 'lastReturnReason', 'lastReturnByName', 'lastReturnAt',
  'refundRequested', 'refundAmount', 'refundAccount', 'refundBankCode', 'refundBankName', 'refundAccountName', 'refundHandlingFee',
  'refundStatus', 'finalRefund', 'refundSentDate', 'refundSentLastFive', 'paidOnline', 'refundViaOnline',
];
// 員工端主列表白名單：MY_BOOKING_FIELDS（會員端已核對過的欄位聯集）＋員工專屬欄位
// （staffNote 員工備註、memberName 顯示是誰預約的）——同一份肥欄位排除原則。
const STAFF_LIST_FIELDS = [...MY_BOOKING_FIELDS, 'staffNote', 'memberName', 'lastInsuranceSentAt', 'lastInsuranceSentBy', 'lastInsuranceSentByName',
  'insuranceFormStatus', 'insuranceFormStatusUpdatedAt', 'insuranceFormStatusUpdatedBy'];

router.get('/my', authenticateAny, async (req, res) => {
  try {
    const db = getDb();
    const memberId = req.member?.id;
    if (!memberId) return res.status(401).json({ error:'UNAUTHORIZED' });
    const snap = await db.collection('experienceBookings').where('memberId','==',memberId)
      .select(...MY_BOOKING_FIELDS).get();
    const bookings = snap.docs.map(d=>({ id:d.id, ...d.data() }))
      .sort((a,b)=>(b.createdAt?._seconds||0)-(a.createdAt?._seconds||0));
    res.json({ bookings });
  } catch(err) { res.status(500).json({ error:'SERVER_ERROR', message:err.message }); }
});

// ── 解析預約時間字串 → { startTime, endTime } ─────────────────────
// 預約時間為自由文字（如 "16:00-17:30"、"14:00"、"下午兩點"）。
// 抓得到兩個時刻→視為起訖；只有一個→以該時刻起、+2 小時為迄；抓不到→null（改用整天班）。
router.post('/:id/confirm', authenticate, async (req, res) => {
  try {
    const db = getDb();
    const ref = db.collection('experienceBookings').doc(req.params.id);
    const doc = await ref.get();
    if (!doc.exists) return res.status(404).json({ error: 'NOT_FOUND', message: '查無此預約' });
    const booking = { id: doc.id, ...doc.data() };
    if (blockOtherGym(req, res, booking.gymId)) return;  // 跨館檢查：只能確認自己館的預約收款
    const _gymCcDoc = await db.collection('gyms').doc(booking.gymId).get();
    const _gymCc = _gymCcDoc.exists ? _gymCcDoc.data().email : undefined; // 確認信副本給該館
    // 此端點也被「指定教練/改教練」按鈕重用（ExperienceBookingsPage 對已確認的預約改教練時
    // 仍呼叫同一支 /confirm）——確認信只該在「這次真的從未確認→確認」時寄一次，不能每次改教練
    // 都重寄「已確認收款」給會員（2026-08-14 案例：改教練/事後補教練誤重複通知會員）。
    // revenueRecorded/發券本身已冪等，僅信件需要額外擋。
    const _wasAlreadyConfirmed = booking.status === 'confirmed';
    // 管理員可編輯備註（選填；留空不動既有值）
    const noteUpdate = req.body.staffNote != null ? { staffNote: String(req.body.staffNote).trim() } : {};

    // ── 試上預約：確認收款 ──
    // 新流程：報名當下已佔位（pending）→ 確認收款只標 paymentStatus:'paid'；
    // 若名單已因逾期釋放（cancelled）→ 擋，請會員重新報名。
    if (booking.kind === 'trial') {
      if (booking.trialEnrollmentId) {
        const enDoc = await db.collection('courseEnrollments').doc(booking.trialEnrollmentId).get();
        if (!enDoc.exists || enDoc.data().status === 'cancelled') {
          return res.status(400).json({ error: 'TRIAL_EXPIRED', message: '此試上名額已因逾期未繳費釋出，請會員重新報名' });
        }
        const _trialWasPaid = enDoc.data().paymentStatus === 'paid';
        await enDoc.ref.update({ paymentStatus: 'paid', paymentDeadline: null, updatedAt: new Date() });
        // 付款確認後才通知帶課教練（冪等：名單原本就已付款——如改教練重呼叫 /confirm——不重複通知）
        if (!_trialWasPaid) courseService.notifyTrialPaidToCoaches({ id: enDoc.id, ...enDoc.data() });
        await ref.update({ status: 'confirmed', confirmedBy: req.staff.id, confirmedByName: req.staff.name, confirmedAt: new Date(), updatedAt: new Date(), ...noteUpdate });
        await recordExperienceRevenue(db, ref, booking, req.staff).catch(e => console.error('[體驗營收]', e.message));
        // 試上確認收款 → 自動發 1 張當日體驗券（冪等：sync 依已發張數補差；入場當日豁免墜測）
        await syncExperienceTickets(db, booking, req.staff, true).catch(e => console.error('[試上發券]', e.message));
        if (!_wasAlreadyConfirmed && booking.contactEmail) {
          emailService.sendExperienceBookingConfirmation(booking.contactEmail, booking.contactName, booking, _gymCc).catch(e => console.error('[Email]', e.message));
        }
        return res.json({ success:true, isTrial:true, enrollmentStatus: enDoc.data().status, message: enDoc.data().status === 'waitlist' ? '已確認收款（目前為候補，名額釋出將自動轉正）' : '已確認收款' });
      }
      let trialResult;
      try {
        trialResult = await courseService.enrollTrial({
          memberId: booking.memberId, memberName: booking.contactName,
          sessionId: booking.trialSessionId, gymId: booking.gymId,
          trialFee: booking.totalFee, bookingId: booking.id, staffId: req.staff.id,
        });
      } catch (e) {
        return res.status(400).json({ error: 'TRIAL_ENROLL_FAILED', message: e.message || e.code });
      }
      await ref.update({
        status: 'confirmed', confirmedBy: req.staff.id, confirmedByName: req.staff.name,
        confirmedAt: new Date(), updatedAt: new Date(), trialEnrollmentId: trialResult.enrollmentId, ...noteUpdate,
      });
      await recordExperienceRevenue(db, ref, booking, req.staff).catch(e => console.error('[體驗營收]', e.message));
      await syncExperienceTickets(db, booking, req.staff, true).catch(e => console.error('[試上發券]', e.message));
      if (!_wasAlreadyConfirmed && booking.contactEmail) {
        emailService.sendExperienceBookingConfirmation(booking.contactEmail, booking.contactName, booking, _gymCc).catch(e => console.error('[Email]', e.message));
      }
      return res.json({
        success: true, isTrial: true, ...trialResult,
        message: trialResult.status === 'waitlist' ? '已確認收款（場次已滿，列入候補）' : '已確認收款，已加入試上名單',
      });
    }

    const coachId = req.body.coachId || null;
    const coachName = (req.body.coachName || '').trim();

    const update = {
      status: 'confirmed', confirmedBy: req.staff.id, confirmedByName: req.staff.name,
      confirmedAt: new Date(), updatedAt: new Date(), ...noteUpdate,
    };

    // 教練處理（僅在有帶 coachName 時動教練相關欄位，避免覆蓋成空值造成 desync）：
    //   1) 尚未排課 → 建立課程/場次/排班
    //   2) 已排課且教練變更 → 同步既有課程/場次 + 換教練排班
    //   3) 同一教練重複確認 → 只更新收款欄位
    let created = null, reassigned = null;
    const coachChanged = coachName !== (booking.coachName || '') || (coachId || null) !== (booking.coachId || null);
    try {
      if (coachName && !booking.courseId) {
        created = await addExperienceToCourseAndSchedule(db, booking, req.staff, coachId, coachName);
        Object.assign(update, {
          coachId, coachName,
          courseId: created.courseId, sessionId: created.sessionId, scheduleShiftId: created.scheduleShiftId,
        });
      } else if (coachName && booking.courseId && coachChanged) {
        reassigned = await reassignExperienceCoach(db, booking, req.staff, coachId, coachName);
        Object.assign(update, { coachId, coachName, scheduleShiftId: reassigned.scheduleShiftId });
      } else if (coachName) {
        Object.assign(update, { coachId, coachName });
      }
    } catch (e) {
      return res.status(500).json({ error: 'COURSE_CREATE_FAILED', message: '排課/排班失敗：' + (e.message || e.code) });
    }

    await ref.update(update);
    await recordExperienceRevenue(db, ref, booking, req.staff).catch(e => console.error('[體驗營收]', e.message));

    // 確認收款當下直接逐參加者發放入場券（比照試上；姓名+生日比對，命中→發本人，
    // 未命中→待指派，由場館電腦當天指定發送或日後註冊自動認領）。冪等，不阻斷主流程。
    // 「發放入場券」手動鈕仍保留供補發（例如參加者名單事後調整）。
    let ticketResult = null;
    try {
      ticketResult = await syncExperienceTickets(db, booking, req.staff, true);
    } catch (e) { console.error('[體驗發券]', e.message); }

    // 發送確認信（僅這次真的從未確認過才寄；已確認的預約改教練/重新指派不再重寄）
    if (!_wasAlreadyConfirmed && booking.contactEmail) {
      emailService.sendExperienceBookingConfirmation(booking.contactEmail, booking.contactName, booking, _gymCc).catch(e => console.error('[Email]', e.message));
    }
    const scheduleMsg = reassigned ? '已更新教練與排班' : created ? '，並加入課程與教練排班' : '';
    const ticketMsg = ticketResult?.issued > 0 ? `，已發放 ${ticketResult.issued} 張入場券` : '';
    res.json({
      success: true, coachName, ...(created || {}), ...(reassigned || {}),
      ticketsIssued: ticketResult?.issued || 0,
      message: reassigned ? scheduleMsg : `已確認收款${scheduleMsg}${ticketMsg}`,
    });
  } catch(err) { res.status(500).json({ error:'SERVER_ERROR', message:err.message }); }
});

// ── POST /experience-bookings/:id/cancel - 取消預約 ────────────────
router.post('/:id/cancel', authenticate, async (req, res) => {
  try {
    const db = getDb();
    const ref = db.collection('experienceBookings').doc(req.params.id);
    const snap = await ref.get();
    if (!snap.exists) return res.status(404).json({ error: 'NOT_FOUND', message: '查無此預約' });
    const booking = { id: snap.id, ...snap.data() };

    await ref.update({
      status:'cancelled', cancelReason:req.body.reason||'', cancelledAt:new Date(), updatedAt:new Date(),
    });
    await reverseExperienceRevenue(db, ref, booking).catch(e => console.error('[體驗沖銷]', e.message));
    // 員工取消已線上付款的預約 → 標記付款「需退款」，員工待辦會列出（可自動原路退或手動退）
    if (booking.paidOnline === true && booking.paymentId && booking.status === 'confirmed') {
      await db.collection('payments').doc(booking.paymentId).update({ needsRefund: true, businessError: 'experience_cancelled', refundLedgerHandled: true, updatedAt: new Date() }).catch(e => console.error('[體驗取消] 標記需退款失敗', e.message));
    }
    // 退費/取消 → 該預約所有「未使用」體驗入場券作廢（含已轉出未用）；已使用不動
    const voided = await voidExperienceTickets(db, req.params.id, '體驗退費/取消');
    // 試上預約：移除該場次試上名單並釋放名額
    if (booking.kind === 'trial' && booking.trialEnrollmentId) {
      await courseService.removeTrialEnrollment(booking.trialEnrollmentId).catch(e => console.error('[試上取消] 移除名單失敗', e.message || e.code));
    }
    // 清理自動建立的課程/場次/教練排班（若當初有指定教練排課）
    const cleanup = await cleanupExperienceCourseAndSchedule(db, booking, req.staff);
    // 取消 → 自動連動作廢已開立發票（§4.1.3 同款，比照入場/商品/課程/比賽/租借；2026-08-10 定案：
    // 僅該館已開啟「發票列印」才會做，關閉時維持此功能上線前的原本行為）
    let invoiceVoided = false;
    try {
      const { isInvoicePrintingEnabled, voidRealInvoiceIfIssued } = require('./invoices');
      if (await isInvoicePrintingEnabled(db, booking.gymId)) {
        const invoiceService = require('../services/invoiceService');
        try {
          const legacyInv = await invoiceService.getActiveInvoice(db, 'experience', req.params.id);
          if (legacyInv) { await invoiceService.voidInvoice(db, legacyInv.id, req.staff.id, req.staff.name, '體驗預約取消自動作廢'); invoiceVoided = true; }
        } catch (e) { console.error('[體驗取消連動作廢-手動記帳發票]', e.message); }
        try {
          const realInv = await voidRealInvoiceIfIssued(db, { sourceType: 'experience', refId: req.params.id }, req.staff.id, req.staff.name, '體驗預約取消自動作廢');
          if (realInv) invoiceVoided = true;
        } catch (e) { console.error('[體驗取消連動作廢-真實發票]', e.message); }
      }
    } catch (e) { console.error('[體驗取消連動作廢]', e.message); }
    res.json({ success:true, voidedTickets: voided, cleanup, invoiceVoided });
  } catch(err) { res.status(500).json({ error:'SERVER_ERROR', message:err.message }); }
});

// ── 會員端操作共用：擁有權 + 活動一天前鎖定 ─────────────────────
async function memberBookingGuard(req, res) {
  const db = getDb();
  const ref = db.collection('experienceBookings').doc(req.params.id);
  const snap = await ref.get();
  if (!snap.exists) { res.status(404).json({ error:'NOT_FOUND', message:'查無此預約' }); return null; }
  const booking = { id: snap.id, ...snap.data() };
  // 擁有權：本人／家長代訂（bookedByMemberId）／子女（checkMemberOwnership）
  const me = req.member?.id;
  if (booking.memberId !== me && booking.bookedByMemberId !== me) {
    const deny = await checkMemberOwnership(req.member, booking.memberId, { onMissing: 403 });
    if (deny) { res.status(deny.status).json(deny.body); return null; }
  }
  if (!['pending','confirmed'].includes(booking.status)) {
    res.status(400).json({ error:'INVALID_STATUS', message:'此預約已取消或已結束' }); return null;
  }
  // 活動一天前鎖定：今天需早於活動日
  if (!booking.bookingDate || taiwanToday() >= booking.bookingDate) {
    res.status(400).json({ error:'DEADLINE_PASSED', message:'活動一天前已鎖定，如需異動請洽櫃檯' }); return null;
  }
  return { ref, booking };
}

// ── POST /experience-bookings/:id/member-cancel - 會員取消（已繳費須留退款帳號，扣手續費退回） ──
router.post('/:id/member-cancel', authenticateAny, async (req, res) => {
  try {
    const db = getDb();
    const g = await memberBookingGuard(req, res);
    if (!g) return;
    const { ref, booking } = g;
    // ⚠️ 2026-09-07 修復：原本讀 booking.paymentStatus 判斷「是否已繳費」，但 experienceBookings
    // 文件本身只有透過 PUT /transfers/:id/confirm（轉帳待收款佇列）確認收款時才會寫入這個欄位；
    // 走 POST /experience-bookings/:id/confirm（員工「確認收款」按鈕，試上唯一、一般體驗也常用的
    // 路徑）只會把 paymentStatus 寫進關聯的 courseEnrollments 文件，booking 本身完全沒有這欄位，
    // 導致這條路徑確認過款的預約取消時 paid 恆為 false——完全不會要求填退款帳號、不會建立退費追蹤、
    // 不會通知管理員（真實案例：朱智萩兩筆已繳費試上皆走此路徑取消、皆漏記退費）。改用 booking.status
    // ==='confirmed'（兩條確認路徑皆會設定此欄位，是唯一可靠的「已確認收款」訊號）。
    const paid = booking.status === 'confirmed';
    const upd = { status:'cancelled', cancelReason:'會員自行取消', cancelledAt:new Date(), cancelledBy:'member', updatedAt:new Date() };
    let refundAmount = 0, fee = 0;
    if (paid && (booking.totalFee || 0) > 0) {
      const { refundBankCode, refundAccount, refundAccountName, refundBankName } = req.body;
      const paidOnlineBk = booking.paidOnline === true && !!booking.paymentId; // 線上付款：員工退費時原路退回，不需填帳號
      if (!paidOnlineBk && (!refundBankCode || !refundAccount)) {
        return res.status(400).json({ error:'MISSING_REFUND_ACCOUNT', message:'已繳費之預約取消需填寫退款帳號（銀行代碼＋帳號）' });
      }
      const _sd = await db.collection('systemSettings').doc('experienceCourses').get();
      fee = Number((_sd.exists ? _sd.data() : {}).refundHandlingFee ?? 100);
      refundAmount = Math.max(0, (booking.totalFee || 0) - fee);
      Object.assign(upd, {
        refundRequested: true, refundViaOnline: paidOnlineBk, refundBankCode: refundBankCode || null, refundAccount: refundAccount || null,
        refundAccountName: refundAccountName || '', refundBankName: refundBankName || '',
        refundHandlingFee: fee, refundAmount, refundStatus: 'pending',
      });
    }
    await ref.update(upd);
    await reverseExperienceRevenue(db, ref, booking).catch(e => console.error('[體驗沖銷]', e.message));
    // 與員工取消同一套清理：作廢未用票券、釋放試上名額、清課程/場次/排班
    const voided = await voidExperienceTickets(db, booking.id, '會員取消預約');
    if (booking.kind === 'trial' && booking.trialEnrollmentId) {
      await courseService.removeTrialEnrollment(booking.trialEnrollmentId).catch(e => console.error('[會員取消試上] 移除名單失敗', e.message || e.code));
    }
    await cleanupExperienceCourseAndSchedule(db, booking, null).catch(e => console.error('[會員取消] 清理失敗', e.message));
    // 作廢 pending 轉帳單（避免殘留待收款）
    try {
      const ts = await db.collection('transferRecords').where('refId','==',booking.id).get();
      const batch = db.batch();
      ts.docs.filter(d=>d.data().status==='pending')
        .forEach(d=>batch.update(d.ref,{ status:'void', voidReason:'booking_cancelled', updatedAt:new Date() }));
      await batch.commit();
    } catch(e) {}
    // 會員自行取消 → 自動連動作廢已開立發票（同款，見員工取消端點註解）
    let invoiceVoided = false;
    try {
      const { isInvoicePrintingEnabled, voidRealInvoiceIfIssued } = require('./invoices');
      if (await isInvoicePrintingEnabled(db, booking.gymId)) {
        const invoiceService = require('../services/invoiceService');
        try {
          const legacyInv = await invoiceService.getActiveInvoice(db, 'experience', booking.id);
          if (legacyInv) { await invoiceService.voidInvoice(db, legacyInv.id, null, '會員自行取消', '會員取消預約自動作廢'); invoiceVoided = true; }
        } catch (e) { console.error('[會員取消連動作廢-手動記帳發票]', e.message); }
        try {
          const realInv = await voidRealInvoiceIfIssued(db, { sourceType: 'experience', refId: booking.id }, null, '會員自行取消', '會員取消預約自動作廢');
          if (realInv) invoiceVoided = true;
        } catch (e) { console.error('[會員取消連動作廢-真實發票]', e.message); }
      }
    } catch (e) { console.error('[會員取消連動作廢]', e.message); }
    // 已繳費退款 → 通知同館管理員處理
    if (upd.refundRequested) {
      try {
        await notifyRoleInGym({ gymId: booking.gymId, role:'gym_manager', type:'experience_refund',
          title:'體驗/試上取消退款', body:`${booking.memberName || booking.contactName} 取消 ${booking.bookingDate} 預約，應退 NT$${refundAmount}（已扣手續費 NT$${fee}），${upd.refundViaOnline ? '此筆為線上付款，按「確認退款」時會原路退回（街口需手動）' : `退款帳號 ${upd.refundBankCode}-${upd.refundAccount}`}`,
          referenceId: booking.id, referenceType:'experienceBooking' });
      } catch(e) {}
    }
    res.json({ success:true, voidedTickets: voided, refundRequested: !!upd.refundRequested, refundAmount, fee,
      message: upd.refundRequested ? (upd.refundViaOnline ? `已取消，退款 NT$${refundAmount}（已扣手續費 NT$${fee}）將由館方原路退回您付款的帳戶` : `已取消，退款 NT$${refundAmount}（已扣手續費 NT$${fee}）將由館方匯至您提供的帳號`) : '預約已取消' });
  } catch(err) { res.status(500).json({ error:'SERVER_ERROR', message:err.message }); }
});

// ── PUT /experience-bookings/:id/member-edit - 會員修改（體驗改日期/時段；試上換場次同價） ──
router.put('/:id/member-edit', authenticateAny, async (req, res) => {
  try {
    const db = getDb();
    const g = await memberBookingGuard(req, res);
    if (!g) return;
    const { ref, booking } = g;
    if (booking.kind === 'trial') {
      // 試上：換場次（新場次須同試上費；名額/候補由 enrollTrial 權威判定）
      const newSessionId = req.body.sessionId;
      if (!newSessionId) return res.status(400).json({ error:'MISSING_SESSION', message:'請選擇新場次' });
      if (newSessionId === booking.sessionId) return res.status(400).json({ error:'SAME_SESSION', message:'已是此場次' });
      const sDoc = await db.collection('courseSessions').doc(newSessionId).get();
      if (!sDoc.exists) return res.status(400).json({ error:'SESSION_NOT_FOUND', message:'找不到新場次' });
      const sess = sDoc.data();
      if (!sess.date || taiwanToday() >= sess.date) return res.status(400).json({ error:'INVALID_DATE', message:'新場次需晚於今天' });
      // 同館 + 同試上費才可直接改期（費用不同請取消後重新報名）
      if (sess.gymId && booking.gymId && sess.gymId !== booking.gymId) {
        return res.status(400).json({ error:'GYM_MISMATCH', message:'僅能改期至同館場次' });
      }
      const targetCourse = sess.courseId ? (await db.collection('courses').doc(sess.courseId).get()).data() : null;
      const targetRules = courseService.resolveRules(targetCourse || {}, await courseService.getCategoryOf(db, targetCourse?.categoryId));
      const targetPrice = courseService.getEffectiveTrialPrice(targetCourse || {}, targetRules);
      if ((booking.totalFee || 0) !== targetPrice) {
        return res.status(400).json({ error:'PRICE_MISMATCH', message:'新場次試上費不同，請取消後重新報名' });
      }
      const enDoc = booking.trialEnrollmentId ? await db.collection('courseEnrollments').doc(booking.trialEnrollmentId).get() : null;
      const curPayStatus = enDoc?.exists ? (enDoc.data().paymentStatus || 'pending') : 'pending';
      const curDeadline = enDoc?.exists ? (enDoc.data().paymentDeadline || null) : null;
      const trial = await courseService.enrollTrial({
        memberId: booking.memberId, memberName: booking.memberName || booking.contactName || '',
        sessionId: newSessionId, gymId: booking.gymId, trialFee: booking.totalFee || 0,
        bookingId: booking.id, paymentStatus: curPayStatus, paymentDeadline: curDeadline,
      });
      if (booking.trialEnrollmentId) {
        await courseService.removeTrialEnrollment(booking.trialEnrollmentId).catch(e => console.error('[試上改期] 移除原名單失敗', e.message || e.code));
      }
      const isWaitlist = trial.status === 'waitlist';
      const newBookingDate = sess.date || booking.bookingDate;
      await ref.update({
        sessionId: newSessionId, courseId: sess.courseId || booking.courseId,
        bookingDate: newBookingDate,
        bookingTime: `${sess.startTime||''}~${sess.endTime||''}`,
        trialEnrollmentId: trial.enrollmentId, isWaitlist,
        editedAt: new Date(), editedBy: req.member.id, editedByName: req.member.name || '', updatedAt: new Date(),
      });
      // 2026-09-07 修復：改期試上原本漏同步已發入場券的 validDate/expiresAt（比照一般體驗改期
      // updateExperienceSchedule 步驟4）——導致券仍停在舊場次日期，之後用券入場或查詢會一直顯示舊日期
      // （真實案例：康晟恩試上券改期後仍卡在改期前的日期，看起來像「又變回舊日期」）。
      try {
        const tk = await db.collection(EXP_TICKET_COLL)
          .where('experienceBookingId', '==', booking.id).where('status', '==', 'active').get();
        if (!tk.empty) {
          const tb = db.batch();
          tk.forEach(d => tb.update(d.ref, { validDate: newBookingDate, expiresAt: newBookingDate, updatedAt: new Date() }));
          await tb.commit();
        }
      } catch (e) { console.error('[試上改期] 同步入場券日期失敗（不阻斷改期）', e.message || e.code); }
      return res.json({ success:true, isWaitlist,
        message: isWaitlist ? '已改期（該場次額滿，已列入候補）' : '已改期至新場次' });
    }
    // 一般體驗：改日期/時段（連動課程/場次/教練排班/票券效期）
    const bookingDate = (req.body.bookingDate || '').trim();
    const bookingTime = (req.body.bookingTime || '').trim();
    if (!bookingDate) return res.status(400).json({ error:'MISSING_DATE', message:'請填寫體驗日期' });
    if (taiwanToday() >= bookingDate) return res.status(400).json({ error:'INVALID_DATE', message:'新日期需晚於今天' });
    await ref.update({ bookingDate, bookingTime, editedAt:new Date(), editedBy:req.member.id, editedByName:req.member.name || '', updatedAt:new Date() });
    const b = { id: booking.id, ...booking, bookingDate, bookingTime };
    const r = await updateExperienceSchedule(db, b, null);
    if ((r.scheduleShiftId || null) !== (booking.scheduleShiftId || null)) {
      await ref.update({ scheduleShiftId: r.scheduleShiftId || null });
    }
    res.json({ success:true, bookingDate, bookingTime, message:'已更新預約日期/時段' });
  } catch(err) {
    if (err.code) return res.status(400).json(err);
    res.status(500).json({ error:'SERVER_ERROR', message:err.message });
  }
});

// ── PUT /experience-bookings/:id/staff-note - 員工備註（會員看不到；/my 已剔除） ──
router.put('/:id/staff-note', authenticate, async (req, res) => {
  try {
    const db = getDb();
    await db.collection('experienceBookings').doc(req.params.id).update({
      staffNote: String(req.body.staffNote || ''),
      staffNoteBy: req.staff.name || req.staff.id, staffNoteAt: new Date(), updatedAt: new Date(),
    });
    res.json({ success:true, message:'備註已儲存' });
  } catch(err) { res.status(500).json({ error:'SERVER_ERROR', message:err.message }); }
});

// ── POST /experience-bookings/:id/refund - 確認退款已實際處理（僅管理員/館別電腦） ──
// 退費「申請」（refundRequested/refundAmount/refundBankCode 等）在取消當下（member-cancel／
// 員工取消）就已寫入且已連動作廢發票，此端點只補「款項真的匯出去了」這道確認手續，不重複
// 觸發任何金流/發票副作用。比照課程/比賽退費，實際退款金額可由 admin 調整、不強制等於估算值。
router.post('/:id/refund', authenticate, requireManagerOrStation, async (req, res) => {
  try {
    const db = getDb();
    const ref = db.collection('experienceBookings').doc(req.params.id);
    const doc = await ref.get();
    if (!doc.exists) return res.status(404).json({ error:'NOT_FOUND', message:'找不到此預約' });
    const b = doc.data();
    if (!b.refundRequested) return res.status(400).json({ error:'NO_REFUND_REQUESTED', message:'此預約無待處理的退款申請' });
    if (b.refundStatus === 'done') return res.status(400).json({ error:'ALREADY_REFUNDED', message:'此筆已標記為已退款' });
    const finalRefund = req.body.finalRefund !== undefined ? Number(req.body.finalRefund) : (b.refundAmount || 0);
    if (!Number.isFinite(finalRefund) || finalRefund < 0) return res.status(400).json({ error:'INVALID_REFUND', message:'退款金額無效' });
    // 線上付款：先原路退回（失敗就中止）
    let onlineRefund = null;
    if (b.refundViaOnline) {
      try {
        onlineRefund = await require('../services/paymentService').refundLinkedOnlinePayment(b, {
          amount: finalRefund, manual: req.body.onlineRefundManual === true, staffId: req.staff.id, staffName: req.staff.name, reason: '體驗預約取消退款',
        });
      } catch (e) { return res.status(400).json({ error: e.code || 'ONLINE_REFUND_FAILED', message: `線上付款退款失敗：${e.message || e.code}（請稍後重試；若持續失敗，請勾選「手動退款」後自行到金流商後台退）` }); }
    }
    await ref.update({
      refundStatus: 'done', finalRefund,
      refundSentDate: req.body.refundSentDate || null,
      refundSentLastFive: req.body.refundSentLastFive || null,
      refundedBy: req.staff.id, refundedByName: req.staff.name, refundedAt: new Date(),
      updatedAt: new Date(),
    });
    res.json({ success:true, onlineRefund, message:`已標記退款 NT$${finalRefund} 完成${onlineRefund ? (onlineRefund.manualRequired ? '；線上付款需請您到金流商後台手動退款' : '；已原路退回') : ''}` });
  } catch(err) { res.status(500).json({ error:'SERVER_ERROR', message:err.message }); }
});

// ── 體驗課程/試上開立發票（預先建立，待日後發票機串接；手動記帳版，比照課程/比賽/入場/租借同一套）──
// 底層共用 invoiceService（sourceType:'experience'，refId=bookingId）。金額預填邏輯與
// recordExperienceRevenue 同一套：試上＝全額試上費；一般體驗＝發票金額（invoiceAmount ?? 總費−人數×175）。
router.get('/:id/invoices', authenticate, requireManagerOrStation, async (req, res) => {
  try {
    const db = getDb();
    const snap = await db.collection('invoiceRecords')
      .where('sourceType', '==', 'experience').where('refId', '==', req.params.id).get();
    const invoices = snap.docs.map(d => ({ id: d.id, ...d.data() }))
      .sort((a, b) => (b.issuedAt?._seconds || 0) - (a.issuedAt?._seconds || 0));
    res.json({ invoices });
  } catch (err) { res.status(500).json({ error: 'SERVER_ERROR', message: err.message }); }
});

router.post('/:id/invoices', authenticate, requireManagerOrStation, async (req, res) => {
  try {
    const db = getDb();
    const bookingDoc = await db.collection('experienceBookings').doc(req.params.id).get();
    if (!bookingDoc.exists) return res.status(404).json({ error: 'NOT_FOUND', message: '找不到預約記錄' });
    const b = bookingDoc.data();
    const n = Number(b.numParticipants) || 0;
    const defaultAmount = b.kind === 'trial' ? (b.totalFee || 0) : (b.invoiceAmount != null ? b.invoiceAmount : Math.max(0, (b.totalFee || 0) - n * 175));
    const { itemName, amount, taxId, note, issuedAt, track, number } = req.body;
    await require('./invoices').checkInvoiceIssuanceTiming(db, 'experience', req.params.id); // 須等活動當天才能開票
    const invoiceService = require('../services/invoiceService');
    const record = await invoiceService.createInvoice(db, {
      sourceType: 'experience', refId: req.params.id,
      memberId: b.memberId || null, memberName: b.memberName || b.contactName || '',
      itemName: itemName || (b.kind === 'trial' ? '課程試上費' : '體驗課程費用'), amount: amount ?? defaultAmount,
      taxId, note, gymId: b.gymId, issuedAt, track, number,
      staffId: req.staff.id, staffName: req.staff.name || '',
      meta: { bookingId: req.params.id },
      paymentMethod: b.paymentMethod,
    });
    res.json({ success: true, invoice: record });
  } catch (err) {
    const map = { INVALID_AMOUNT: 400, MISSING_FIELDS: 400, ALREADY_INVOICED: 400, INVALID_TRACK: 400, INVALID_NUMBER: 400, INVALID_TAX_ID: 400, INVOICE_TOO_EARLY: 400 };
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

router.post('/:id/issue-tickets', authenticate, async (req, res) => {
  try {
    const db = getDb();
    const doc = await db.collection('experienceBookings').doc(req.params.id).get();
    if (!doc.exists) return res.status(404).json({ error: 'NOT_FOUND', message: '查無此預約' });
    const b = { id: doc.id, ...doc.data() };
    if (b.status === 'cancelled') return res.status(400).json({ error: 'CANCELLED', message: '此預約已取消，無法發放' });
    if (b.status !== 'confirmed') return res.status(400).json({ error: 'NOT_CONFIRMED', message: '請先確認收款再發放入場券' });
    const r = await syncExperienceTickets(db, b, req.staff, true);
    res.json({ success: true, ...r, message: r.issued > 0 ? `已發放 ${r.issued} 張體驗入場券` : '已是最新（無需補發）' });
  } catch (err) { res.status(500).json({ error: 'SERVER_ERROR', message: err.message }); }
});

// ── PUT /experience-bookings/:id/participants - 編輯參加人員（連動票券）──
router.put('/:id/participants', authenticate, async (req, res) => {
  try {
    const db = getDb();
    const ref = db.collection('experienceBookings').doc(req.params.id);
    const doc = await ref.get();
    if (!doc.exists) return res.status(404).json({ error: 'NOT_FOUND', message: '查無此預約' });
    const participants = Array.isArray(req.body.participants) ? req.body.participants : [];
    if (participants.length > MAX_PARTICIPANTS) return res.status(400).json(tooManyMsg);
    await ref.update({ participants, numParticipants: participants.length, updatedAt: new Date() });
    const b = { id: doc.id, ...doc.data(), participants, numParticipants: participants.length };
    // 已發過券才連動（加人補發/減人作廢未用票）
    const r = await syncExperienceTickets(db, b, req.staff, false);
    res.json({ success: true, numParticipants: participants.length, ...r });
  } catch (err) { res.status(500).json({ error: 'SERVER_ERROR', message: err.message }); }
});

// ── PUT /experience-bookings/:id/schedule - 編輯課程日期/時段（連動 課程/場次/教練排班/入場券）──
router.put('/:id/schedule', authenticate, async (req, res) => {
  try {
    const db = getDb();
    const ref = db.collection('experienceBookings').doc(req.params.id);
    const doc = await ref.get();
    if (!doc.exists) return res.status(404).json({ error: 'NOT_FOUND', message: '查無此預約' });
    const bookingDate = (req.body.bookingDate || '').trim();
    const bookingTime = (req.body.bookingTime || '').trim();
    if (!bookingDate) return res.status(400).json({ error: 'MISSING_DATE', message: '請填寫體驗日期' });
    // 2026-08-15：原本這裡只更新日期/時段本身，沒有記錄是誰改的——事後想追查「這筆日期是誰改的」
    // 完全無從查起（只能從連動建立的教練排班 createdBy 間接推測，不可靠）。補上 editedBy/editedByName/
    // editedAt，比照下方 /member-edit 會員自助改期的既有記錄方式（該處記 'member'，這裡改記實際員工）。
    await ref.update({ bookingDate, bookingTime, editedBy: req.staff.id, editedByName: req.staff.name || '', editedAt: new Date(), updatedAt: new Date() });
    const b = { id: doc.id, ...doc.data(), bookingDate, bookingTime };
    const r = await updateExperienceSchedule(db, b, req.staff);
    if ((r.scheduleShiftId || null) !== (b.scheduleShiftId || null)) {
      await ref.update({ scheduleShiftId: r.scheduleShiftId || null });
    }
    res.json({ success: true, bookingDate, bookingTime, ...r });
  } catch (err) { res.status(500).json({ error: 'SERVER_ERROR', message: err.message }); }
});

// ── PUT /experience-bookings/:id/finance - 管理員填教練費/發票金額 ──
router.put('/:id/finance', authenticate, requireManager, async (req, res) => {
  try {
    const db = getDb();
    const ref = db.collection('experienceBookings').doc(req.params.id);
    const coachFee = req.body.coachFee === '' || req.body.coachFee == null ? null : Number(req.body.coachFee);
    const invoiceAmount = req.body.invoiceAmount === '' || req.body.invoiceAmount == null ? null : Number(req.body.invoiceAmount);
    if (coachFee != null && (!Number.isFinite(coachFee) || coachFee < 0)) return res.status(400).json({ error: 'INVALID_VALUE', message: '教練費無效' });
    if (invoiceAmount != null && (!Number.isFinite(invoiceAmount) || invoiceAmount < 0)) return res.status(400).json({ error: 'INVALID_VALUE', message: '發票金額無效' });

    // b＝更新前快照——教練費是否需要「首次記帳」或「修正金額」都要拿更新前的值當比較基準
    // （coachFeeAdjDone===true 時，b.coachFee 即代表「目前結帳/人事報酬記錄裡實際反映的金額」，
    // 這個不變量由本函式自己維護：每次金額有變動都會同步結帳/人事報酬，下次比較才會準）。
    // ⚠️ 「讀取舊值→判斷是否首次→寫入 coachFeeAdjDone」這段用 transaction 包起來、原子完成——
    // 2026-09-19 真實案例：黎晉瑋體驗教練費原本先存了400、隨即又改存0（很可能連續按了兩次儲存），
    // 若只是普通 `doc.get()` 再各自 `ref.update()`，兩次請求可能都在對方寫入 coachFeeAdjDone 之前
    // 讀到「還沒設過」的舊快照——先送達的那次把 400 記進結帳沒問題，但後送達、金額改成0的那次
    // 若也自認是「第一次」，會落進「首次設 >0 才記」的判斷式（`newFeeNum>0` 為 false）什麼都不做，
    // 修正金額的沖銷分支完全沒被觸發，結帳因此白白多扣一筆早該被沖銷回0的400元。改用 transaction
    // 後，Firestore 會保證兩個交錯的請求其中一個必須在另一個已提交的最新資料上重新判斷，不會再
    // 兩邊都誤判成「第一次」。
    const { b, isFirstTime } = await db.runTransaction(async (tx) => {
      const doc = await tx.get(ref);
      if (!doc.exists) throw Object.assign(new Error('查無此預約'), { httpStatus: 404, code: 'NOT_FOUND' });
      const snapshot = doc.data();
      const wasAdjDone = !!snapshot.coachFeeAdjDone;
      const newFeeNum0 = coachFee != null ? Number(coachFee) : 0;
      const update = {
        coachFee, invoiceAmount,
        financeUpdatedBy: req.staff.id, financeUpdatedByName: req.staff.name || '', financeUpdatedAt: new Date(),
        updatedAt: new Date(),
      };
      // 首次設定且金額>0 → 在同一個 transaction 內立刻佔下 coachFeeAdjDone，讓任何交錯進來、
      // 之後才提交的請求一定會讀到「已佔用」，落入修正分支而非重複判定成第一次。
      if (!wasAdjDone && newFeeNum0 > 0) update.coachFeeAdjDone = true;
      tx.update(ref, update);
      return { b: snapshot, isFirstTime: !wasAdjDone };
    });
    const newFeeNum = coachFee != null ? Number(coachFee) : 0;
    const oldFeeNum = b.coachFee != null ? Number(b.coachFee) : 0;

    if (isFirstTime) {
      // 教練費（現金支出）→ 當日結帳加減項（−教練費；首次設 >0 才記、冪等）
      if (newFeeNum > 0) {
        try {
          // 教練費一定是實際從抽屜付出的現金支出，與這筆體驗預約當初怎麼收款無關，故固定傳
          // paymentMethod:'cash'（維持原本無條件記帳的行為；2026 整併第二階段改呼叫共用
          // recordDepositMovement，其餘押金類呼叫點才是靠 paymentMethod 判斷是否要記）。
          await require('../services/paymentRecording').recordDepositMovement({
            gymId: b.gymId, sign: '-', type: '教練費', amount: newFeeNum, paymentMethod: 'cash',
            note: `${b.contactName || ''} 體驗教練費`.trim(),
            targetDate: b.bookingDate, // 記在活動當天，而非管理員填寫教練費金額的當下（2026-08-11 案例）
            refId: b.id, // 改上課日時靠它把這筆搬到新日期（見 experienceService.updateExperienceSchedule）
          });
        } catch (e) { console.error('體驗教練費寫入結帳加減項失敗', e.message); }
        // 同步一筆人事報酬記錄（供 /payouts 報稅查詢用，2026-09-14）——教練姓名已知（b.coachName）才建，
        // 沒指定教練的體驗課不強塞空白姓名。用 sourceBookingId 標記來源（區隔結帳頁手動填寫那批
        // sourceSettlementId 的紀錄），與上面的結帳加減項同一個冪等旗標 coachFeeAdjDone 一起把關。
        if (b.coachName && String(b.coachName).trim()) {
          try {
            const now = new Date();
            const payoutId = uuidv4();
            await db.collection('payoutRecords').doc(payoutId).set({
              id: payoutId, date: b.bookingDate, payeeName: String(b.coachName).trim(),
              amount: newFeeNum, category: '教練費', gymId: b.gymId,
              note: `${b.contactName || ''} 體驗教練費`.trim(), sourceBookingId: b.id,
              recordedBy: req.staff.id, recordedByName: req.staff.name || '',
              createdAt: now, updatedAt: now, createdAtMs: now.getTime(),
            });
          } catch (e) { console.error('體驗教練費同步人事報酬記錄失敗', e.message); }
        }
      }
    } else if (newFeeNum !== oldFeeNum) {
      // 已同步過、這次是修正金額（2026-09-17 新增，原本此分支完全沒有——教練費改了，結帳/人事報酬
      // 卻永遠停在第一次填的舊金額，真實案例：鄭庭昀體驗教練費 420 改成 220，兩邊都沒跟著動）。
      // ① 結帳加減項比照既有「系統自動記錄不可直接改掉」政策（2026-08-10，見 dailySettlements.js
      //   findRemovedOrAlteredAutoDeductions）——不去動原本那筆，改另外補一筆差額（金額變大→再扣
      //   一筆差額；變小→補回一筆差額），淨額加總起來會等於最新的教練費，原始事件仍完整保留可稽核。
      //   （沿用同一個 recordDepositMovement，已結帳的日子一樣會自動順延到下一個未結帳日——與
      //   「首次」那筆的既有行為一致，非新增的例外。）
      // ② 人事報酬記錄（無此政策約束、單純報稅用途）→ 直接更新既有那筆金額，避免同一人同一場
      //   體驗出現多筆「看起來像分次付款」的報酬紀錄，混淆報稅金額。
      const delta = newFeeNum - oldFeeNum;
      if (delta !== 0) {
        try {
          await require('../services/paymentRecording').recordDepositMovement({
            gymId: b.gymId, sign: delta > 0 ? '-' : '+', type: '教練費', amount: Math.abs(delta), paymentMethod: 'cash',
            note: `${b.contactName || ''} 體驗教練費金額修正（${oldFeeNum}→${newFeeNum}）`.trim(),
            targetDate: b.bookingDate,
            refId: b.id,
          });
        } catch (e) { console.error('體驗教練費結帳加減項修正失敗', e.message); }
      }
      if (b.coachName && String(b.coachName).trim()) {
        try {
          const payoutSnap = await db.collection('payoutRecords').where('sourceBookingId', '==', b.id).limit(1).get();
          if (!payoutSnap.empty) await payoutSnap.docs[0].ref.update({ amount: newFeeNum, updatedAt: new Date() });
        } catch (e) { console.error('體驗教練費同步人事報酬記錄修正失敗', e.message); }
      }
    }
    res.json({ success: true, coachFee, invoiceAmount });
  } catch (err) {
    if (err.code === 'NOT_FOUND') return res.status(404).json({ error: 'NOT_FOUND', message: '查無此預約' });
    res.status(500).json({ error: 'SERVER_ERROR', message: err.message });
  }
});

// ── GET /experience-bookings/:id/tickets - 該預約的單日券清單（供指定發送 UI）──
router.get('/:id/tickets', authenticate, async (req, res) => {
  try {
    const db = getDb();
    const snap = await db.collection('singleEntryTickets').where('experienceBookingId', '==', req.params.id).get();
    const tickets = snap.docs.map(d => {
      const t = d.data();
      return {
        id: d.id, participantName: t.participantName || null, participantBirthday: t.participantBirthday || null,
        memberId: t.memberId || null, memberName: t.memberName || '', status: t.status,
        pendingAssign: !!t.pendingAssign, claimed: !!t.claimed, validDate: t.validDate || null,
      };
    }).filter(t => t.status !== 'cancelled');
    res.json({ tickets });
  } catch (err) { res.status(500).json({ error: 'SERVER_ERROR', message: err.message }); }
});

// ── POST /experience-bookings/:id/assign-ticket - 場館電腦/管理員 體驗當天指定發送待指派券 ──
router.post('/:id/assign-ticket', authenticate, requireManagerOrStation, async (req, res) => {
  try {
    const db = getDb();
    const { ticketId, memberId } = req.body;
    if (!ticketId || !memberId) return res.status(400).json({ error: 'MISSING_PARAM', message: '缺少票券或會員' });
    const bDoc = await db.collection('experienceBookings').doc(req.params.id).get();
    if (!bDoc.exists) return res.status(404).json({ error: 'NOT_FOUND', message: '查無此預約' });
    const booking = bDoc.data();
    // 限體驗課程「當天」指定發送（super_admin 例外，供彈性處理）
    const isSuper = (req.staff?.role) === 'super_admin';
    if (!isSuper && booking.bookingDate !== taiwanToday()) {
      return res.status(400).json({ error: 'NOT_EVENT_DAY', message: '僅限體驗課程當天指定發送' });
    }
    const tRef = db.collection('singleEntryTickets').doc(ticketId);
    const tDoc = await tRef.get();
    if (!tDoc.exists || tDoc.data().experienceBookingId !== req.params.id) return res.status(404).json({ error: 'TICKET_NOT_FOUND', message: '查無此票券' });
    const t = tDoc.data();
    if (t.status !== 'active') return res.status(400).json({ error: 'TICKET_INVALID', message: '票券已使用或作廢' });
    if (!t.pendingAssign) return res.status(400).json({ error: 'ALREADY_ASSIGNED', message: '此票券已指派' });
    const m = await memberService.getMember(memberId).catch(() => null);
    if (!m) return res.status(404).json({ error: 'MEMBER_NOT_FOUND', message: '查無此會員' });
    await tRef.update({
      memberId, memberName: m.name || '', originalMemberId: memberId,
      pendingAssign: false, claimed: true, claimedAt: new Date(),
      assignedBy: req.staff.id, assignedByName: req.staff.name || '', assignedAt: new Date(), updatedAt: new Date(),
    });
    res.json({ success: true, memberName: m.name || '', message: `已指定發送給 ${m.name || ''}` });
  } catch (err) { res.status(500).json({ error: 'SERVER_ERROR', message: err.message }); }
});

// ── GET /experience-bookings/download - 下載 XLS 名單 ─────────────
router.get('/download', authenticate, requireManager, async (req, res) => {
  try {
    const db = getDb();
    const { gymId, from, to } = req.query;
    const effectiveGymId = req.staff.role==='super_admin' ? gymId : req.staff.gymId;
    // ⚠️ .select() 排除 consentSignatureUrl/guardianSignatureUrl 等內嵌簽名圖大欄位（試上預約會有）
    // ——只投影下方 rows.push({...}) 實際用到的欄位（2026-09-25 查獲）
    let ref = db.collection('experienceBookings');
    if (effectiveGymId) ref = ref.where('gymId','==',effectiveGymId);
    const snap = await ref
      .select('gymId', 'bookingDate', 'bookingTime', 'courseType', 'numParticipants', 'status',
        'contactName', 'contactPhone', 'participants', 'totalFee', 'bankLastFive', 'notes', 'staffNote')
      .get();
    let bookings = snap.docs.map(d=>({ id:d.id,...d.data() }));
    if (from) bookings = bookings.filter(b=>b.bookingDate>=from);
    if (to)   bookings = bookings.filter(b=>b.bookingDate<=to);
    bookings.sort((a,b)=>a.bookingDate.localeCompare(b.bookingDate));

    // 課程類型標籤對照（一次查詢，避免匯出欄位直接印出原始 id，如 'general'）
    let ctLabelMap = {};
    try {
      const ctDoc = await db.collection('systemSettings').doc('experienceCourses').get();
      const ctList = (ctDoc.exists ? ctDoc.data().courseTypes : null) || defaultSettings().courseTypes;
      ctLabelMap = Object.fromEntries((ctList || []).map(c => [c.id, c.label]));
    } catch (e) {}

    // 展開每位參加者
    const rows = [];
    bookings.forEach(b => {
      const gymLabel = b.gymId==='gym-hsinchu'?'新竹館':'士林館';
      const statusLabel = { pending:'待確認', confirmed:'已確認', cancelled:'已取消' }[b.status]||b.status;
      (b.participants||[]).forEach((p, idx) => {
        rows.push({
          '場館': gymLabel,
          '預約日期': b.bookingDate,
          '預約時間': b.bookingTime||'',
          '課程類型': ctLabelMap[b.courseType] || b.courseType || '',
          '總人數': b.numParticipants,
          '狀態': statusLabel,
          '聯絡人': b.contactName,
          '聯絡電話': b.contactPhone,
          '序號': idx+1,
          '參加者姓名': p.name||'',
          '身分證字號': p.idNumber||'',
          '生日': p.birthday||'',
          '國籍': p.nationality||'台灣',
          '費用': idx===0 ? b.totalFee : '',
          '匯款末五碼': idx===0 ? (b.bankLastFive||'') : '',
          '備註': idx===0 ? (b.notes||'') : '',
          '員工備註': idx===0 ? (b.staffNote||'') : '',
        });
      });
    });

    if (rows.length===0) rows.push({ '場館':'無資料','預約日期':'','預約時間':'','課程類型':'','總人數':'','狀態':'','聯絡人':'','聯絡電話':'','序號':'','參加者姓名':'','身分證字號':'','生日':'','國籍':'','費用':'','匯款末五碼':'','備註':'','員工備註':'' });

    const ws = sanitizeSheet(XLSX.utils.json_to_sheet(rows));
    // 欄位寬度
    ws['!cols'] = [8,12,10,12,8,8,10,12,6,12,14,12,8,8,12,14,16].map(w=>({wch:w}));

    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, '體驗課程名單');
    const buf = XLSX.write(wb, { type:'buffer', bookType:'xlsx' });

    const today = taiwanToday();
    res.setHeader('Content-Type','application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition',`attachment; filename="experience_bookings_${today}.xlsx"`);
    res.send(buf);
  } catch(err) { res.status(500).json({ error:'SERVER_ERROR', message:err.message }); }
});

module.exports = router;

// ── 保險名冊 XLS 產生（下載與一鍵寄送共用）──────────────────────
router.get('/insurance-download', authenticate, requireManager, async (req, res) => {
  try {
    const db = getDb();
    const { bookingId, gymId, from, to } = req.query;
    const effectiveGymId = req.staff.role === 'super_admin' ? gymId : req.staff.gymId;
    let bookings = [];
    if (bookingId) {
      const doc = await db.collection('experienceBookings').doc(bookingId).get();
      if (doc.exists) bookings = [{ id: doc.id, ...doc.data() }];
    } else {
      // ⚠️ .select() 排除簽名圖大欄位——buildInsuranceXlsBuffer 只用 bookingDate/participants
      // ⚠️ `status != cancelled` 搭配 gymId 等值需要複合索引（未建→FAILED_PRECONDITION 500，2026-10-14 查獲；
      // 前端舊版又沒檢查回應、會把錯誤文字存成 .xls）。改只用 gymId 單一條件，狀態在記憶體排除（專案慣例，不加複合索引）。
      let ref = db.collection('experienceBookings');
      if (effectiveGymId) ref = ref.where('gymId', '==', effectiveGymId);
      const snap = await ref.select('bookingDate', 'participants', 'status').get();
      bookings = snap.docs.map(d => ({ id: d.id, ...d.data() })).filter(b => b.status !== 'cancelled');
      if (from) bookings = bookings.filter(b => b.bookingDate >= from);
      if (to)   bookings = bookings.filter(b => b.bookingDate <= to);
    }
    const buf = buildInsuranceXlsBuffer(bookings);
    const today = taiwanToday().replace(/-/g, '');
    res.setHeader('Content-Type', 'application/vnd.ms-excel');
    res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(`旅平險名冊_${today}.xls`)}`);
    res.send(buf);
  } catch (err) { res.status(500).json({ error: 'SERVER_ERROR', message: err.message }); }
});

// ── POST /experience-bookings/:id/send-insurance-email - 一鍵寄送單筆保險名冊 ──
router.post('/:id/send-insurance-email', authenticate, async (req, res) => {
  try {
    const db = getDb();
    const doc = await db.collection('experienceBookings').doc(req.params.id).get();
    if (!doc.exists) return res.status(404).json({ error: 'NOT_FOUND', message: '查無此預約' });
    const b = { id: doc.id, ...doc.data() };

    const sdoc = await db.collection('systemSettings').doc('experienceCourses').get();
    const settings = sdoc.exists ? sdoc.data() : {};
    const to = (settings.insuranceRecipientEmail || '').trim();
    if (!to) return res.status(400).json({ error: 'NO_RECIPIENT', message: '尚未設定保險名冊收件人 email（請至體驗課程設定填寫）' });
    // 副本收件人（選填；逗號/分號/空白分隔多個）
    const cc = String(settings.insuranceCcEmails || '').split(/[,;\s]+/).map(s => s.trim()).filter(s => /.+@.+\..+/.test(s));

    // 標題：{館}紅石：{年}年{月}月{日}日{首位姓名}等{N}人保險名冊（如「士林紅石：2026年8月23日王小明等5人保險名冊」）
    const gymName = b.gymId === 'gym-hsinchu' ? '新竹館' : b.gymId === 'gym-shilin' ? '士林館' : '';
    const gymPrefix = b.gymId === 'gym-hsinchu' ? '新竹紅石：' : b.gymId === 'gym-shilin' ? '士林紅石：' : '';
    const [yy, mm, dd] = String(b.bookingDate || '').split('-');
    const firstName = (b.participants && b.participants[0]?.name) || b.contactName || '';
    const count = b.numParticipants || (b.participants || []).length || 0;
    const title = `${gymPrefix}${yy || ''}年${mm ? parseInt(mm) : ''}月${dd ? parseInt(dd) : ''}日${firstName}等${count}人保險名冊`;

    const tpl = settings.insuranceEmailTemplate || '{title}';
    const body = tpl.replace(/{title}/g, title).replace(/{gym}/g, gymName)
      .replace(/{date}/g, b.bookingDate || '').replace(/{name}/g, firstName).replace(/{count}/g, count);

    const buf = buildInsuranceXlsBuffer([b]);
    const fileName = `${title}.xls`;

    const result = await emailService.sendEmail({
      to, cc, subject: title,
      html: `<div style="font-family:sans-serif;white-space:pre-wrap;font-size:14px">${emailService.esc(body)}</div>`,
      text: body,
      attachments: [{ filename: fileName, content: buf.toString('base64') }],
    });
    if (result.error) return res.status(502).json({ error: 'EMAIL_FAILED', message: '寄送失敗：' + result.error });

    // 上傳 Storage + 保存歷史紀錄
    let fileUrl = null, filePath = null;
    try {
      const bucket = getStorage().bucket();
      filePath = `insurance-rosters/${b.gymId}/${b.id}_${Date.now()}.xls`;
      const f = bucket.file(filePath);
      await f.save(buf, { metadata: { contentType: 'application/vnd.ms-excel' } });
      [fileUrl] = await f.getSignedUrl({ action: 'read', expires: '2035-01-01' });
    } catch (e) { console.error('insurance storage:', e.message); }

    await db.collection('insuranceExports').add({
      bookingId: b.id, gymId: b.gymId, courseType: b.courseType,
      title, recipient: to, cc, bookingDate: b.bookingDate, count, firstName,
      fileName, filePath, fileUrl,
      emailId: result.id || null, skipped: !!result.skipped,
      sentBy: req.staff.id, sentByName: req.staff.name, createdAt: new Date(),
    });
    // 記在預約本身，供列表按鈕顯示「MM/DD 已寄保險」（不用另外查 insuranceExports 才知道寄過沒有）
    const sentAt = new Date();
    await db.collection('experienceBookings').doc(b.id).update({
      lastInsuranceSentAt: sentAt, lastInsuranceSentBy: req.staff.id, lastInsuranceSentByName: req.staff.name,
    });

    res.json({ success: true, title, lastInsuranceSentAt: sentAt, message: result.skipped ? '已建立名冊並保存（Email 未設定 RESEND_API_KEY，未實際寄出）' : `已寄送至 ${to}` });
  } catch (err) { res.status(500).json({ error: 'SERVER_ERROR', message: err.message }); }
});

// ── POST /experience-bookings/:id/insurance-form-status - 記錄要保書收件狀態 ──
// 0=待收要保書（預設）／1=已有要保書／2=無需保險（人工覆寫，獨立於系統判斷的
// needsInsurance/ctNeedsInsurance——供實際上判定需要保險、但另有原因不用要保書的個案使用）。
// 純記錄性質，比照旁邊「寄送保險」按鈕同樣不設角色限制，任何登入員工皆可操作。
router.post('/:id/insurance-form-status', authenticate, async (req, res) => {
  try {
    const status = Number(req.body.status);
    if (![0, 1, 2].includes(status)) return res.status(400).json({ error: 'INVALID_STATUS', message: '狀態值需為 0、1 或 2' });
    const db = getDb();
    const ref = db.collection('experienceBookings').doc(req.params.id);
    const doc = await ref.get();
    if (!doc.exists) return res.status(404).json({ error: 'NOT_FOUND', message: '查無此預約' });
    await ref.update({
      insuranceFormStatus: status,
      insuranceFormStatusUpdatedAt: new Date(), insuranceFormStatusUpdatedBy: req.staff.name || '',
    });
    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: 'SERVER_ERROR', message: err.message }); }
});

// ── 保險要保文件（富邦旅平險）：上傳待簽 PDF → 全員建檔且體驗結束後，疊簽名與公司章產生 PDF ──
// 簽名與章只在後端處理；上傳／檢視狀態＝員工，產生下載與設定章＝管理員／館長。
const insuranceDocService = require('../services/insuranceDocService');
const insPdfUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 12 * 1024 * 1024, files: 1 } });
const insStampUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 800 * 1024, files: 4 } })
  // 新版只有 big／small；舊版前端還在送四格（bigTop…）時一律視為 big／small（相容，前端更新後可移除）
  .fields(['big', 'small', 'bigTop', 'bigBottom', 'smallTop', 'smallBottom'].map((name) => ({ name, maxCount: 1 })));
const insErr = (res, e) => {
  if (e && e.code && e.message && !e.stack) return res.status(e.code === 'NOT_FOUND' ? 404 : 400).json({ error: e.code, message: e.message });
  return res.status(500).json({ error: 'SERVER_ERROR', message: e && e.message });
};
async function insBookingGuard(req, res) {
  const doc = await getDb().collection('experienceBookings').doc(req.params.id).get();
  if (!doc.exists) { res.status(404).json({ error: 'NOT_FOUND', message: '查無此預約' }); return null; }
  if (blockOtherGym(req, res, doc.data().gymId)) return null;
  return doc.data();
}

// 公司大小章：只回傳已設定哪幾個（不回傳圖）
router.get('/insurance-stamps', authenticate, requireManager, async (req, res) => {
  try { const st = await insuranceDocService.getStampStatus(getDb()); res.json({ complete: st.complete, have: st.have }); }
  catch (e) { insErr(res, e); }
});
router.put('/insurance-stamps', authenticate, requireManager, (req, res) => {
  insStampUpload(req, res, async (err) => {
    if (err) return res.status(400).json({ error: 'UPLOAD_ERROR', message: err.code === 'LIMIT_FILE_SIZE' ? '章圖檔過大（單檔上限 800KB）' : err.message });
    try {
      const images = {};
      for (const [k, arr] of Object.entries(req.files || {})) {
        const f = arr[0];
        if (!/^image\/(png|jpeg)$/.test(f.mimetype)) return res.status(400).json({ error: 'BAD_IMAGE', message: `${k} 需為 PNG 或 JPEG` });
        const key = /^big/.test(k) ? 'big' : 'small';
        images[key] = `data:${f.mimetype};base64,${f.buffer.toString('base64')}`;
      }
      const have = await insuranceDocService.saveStamps(images, req.staff);
      res.json({ success: true, have });
    } catch (e) { insErr(res, e); }
  });
});

router.get('/:id/insurance-docs', authenticate, async (req, res) => {
  try {
    if (!(await insBookingGuard(req, res))) return;
    res.json({ docs: await insuranceDocService.list(req.params.id) });
  } catch (e) { insErr(res, e); }
});
router.post('/:id/insurance-docs', authenticate, (req, res) => {
  insPdfUpload.single('file')(req, res, async (err) => {
    if (err) return res.status(400).json({ error: 'UPLOAD_ERROR', message: err.code === 'LIMIT_FILE_SIZE' ? '檔案過大（上限 12MB）' : err.message });
    try {
      if (!(await insBookingGuard(req, res))) return;
      if (!req.file) return res.status(400).json({ error: 'NO_FILE', message: '請選擇 PDF 檔' });
      const out = await insuranceDocService.saveUpload({
        bookingId: req.params.id, label: req.body.label, fileName: req.file.originalname,
        buffer: req.file.buffer, mainName: req.body.mainName, staff: req.staff,
      });
      res.json({ success: true, ...out });
    } catch (e) { insErr(res, e); }
  });
});
// 產生簽好名、蓋好章的 PDF（force=1：缺項目仍產生，缺的留白；管理員／館長，或值班中的場館電腦帳號；本館預約才可操作，見 insBookingGuard）
router.get('/:id/insurance-docs/:docId/download', authenticate, requireManagerOrStation, async (req, res) => {
  try {
    if (!(await insBookingGuard(req, res))) return;
    const info = await insuranceDocService.inspect(req.params.docId);
    if (info.bookingId !== req.params.id) return res.status(404).json({ error: 'NOT_FOUND', message: '查無此文件' });
    const { buffer } = await insuranceDocService.generate(req.params.docId, { force: req.query.force === '1' });
    const name = `要保書_${info.eventDate || ''}_${info.label || ''}.pdf`.replace(/[\\/:*?"<>|]/g, '_');
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(name)}`);
    res.setHeader('Cache-Control', 'no-store');
    res.send(buffer);
  } catch (e) { insErr(res, e); }
});
router.delete('/:id/insurance-docs/:docId', authenticate, async (req, res) => {
  try {
    if (!(await insBookingGuard(req, res))) return;
    const info = await insuranceDocService.inspect(req.params.docId);
    if (info.bookingId !== req.params.id) return res.status(404).json({ error: 'NOT_FOUND', message: '查無此文件' });
    await insuranceDocService.remove(req.params.docId);
    res.json({ success: true });
  } catch (e) { insErr(res, e); }
});

// ── GET /experience-bookings/insurance-history - 歷史保險名冊（分館）──
router.get('/insurance-history', authenticate, async (req, res) => {
  try {
    const db = getDb();
    const gymId = req.staff.role === 'super_admin' ? (req.query.gymId || null) : req.staff.gymId;
    const snap = await db.collection('insuranceExports').get();
    let records = snap.docs.map(d => ({ id: d.id, ...d.data() }));
    if (gymId) records = records.filter(r => r.gymId === gymId);
    records.sort((a, b) => (b.createdAt?._seconds || 0) - (a.createdAt?._seconds || 0));
    res.json({ records: records.slice(0, 200) });
  } catch (err) { res.status(500).json({ error: 'SERVER_ERROR', message: err.message }); }
});

// ── GET /experience-bookings/settings - 取得課程設定 ──────────────
router.get('/settings', authenticateAny, async (req, res) => {
  try {
    const db = getDb();
    const doc = await db.collection('systemSettings').doc('experienceCourses').get();
    if (doc.exists) return res.json(doc.data());
    // 預設值
    res.json(defaultSettings());
  } catch(err) { res.status(500).json({ error:'SERVER_ERROR', message:err.message }); }
});

// ── PUT /experience-bookings/settings - 更新課程設定 ──────────────
router.put('/settings', authenticate, requireManager, async (req, res) => {
  try {
    const db = getDb();
    await db.collection('systemSettings').doc('experienceCourses').set({
      ...req.body, updatedAt: new Date(), updatedBy: req.staff.id,
    });
    res.json({ success: true });
  } catch(err) { res.status(500).json({ error:'SERVER_ERROR', message:err.message }); }
});

router.post('/expire-unpaid', authenticate, async (req, res) => {
  try {
    const db = getDb();
    const settings = await db.collection('systemSettings').doc('experienceCourses').get();
    const deadlineDays = settings.exists ? (settings.data().paymentDeadlineDays || 3) : 3;
    const cutoff = new Date(Date.now() - deadlineDays * 24 * 3600000);

    const snap = await db.collection('experienceBookings').where('status', '==', 'pending').select('createdAt').get();
    let cancelled = 0;
    for (const doc of snap.docs) {
      const createdAt = doc.data().createdAt?.toDate?.() || new Date(0);
      if (createdAt < cutoff) {
        await doc.ref.update({ status: 'cancelled', cancelReason: `超過 ${deadlineDays} 日未付款自動取消`, cancelledAt: new Date(), updatedAt: new Date() });
        cancelled++;
      }
    }
    res.json({ success: true, cancelled, message: `已取消 ${cancelled} 筆逾期未付款預約` });
  } catch(err) { res.status(500).json({ error: 'SERVER_ERROR', message: err.message }); }
});
