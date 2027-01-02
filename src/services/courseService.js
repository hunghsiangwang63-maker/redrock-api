/**
 * 課程管理 Service
 *
 * 功能：
 * - 課程 CRUD（含標籤系統）
 * - 場次管理
 * - 報名 / 候補 / 自動遞補
 * - 請假（自動核准 + 補課資格產生）
 * - 補課（同期類似課程 / 下期補課）
 * - 出席簽到
 * - 課程入館權益自動產生
 */
const { taiwanToday } = require('../utils/taiwanDate');
const { getDb, COLLECTIONS } = require('../config/firebase');
const { getMember, getBlockReasons } = require('./memberService');
const { createNotification, notifyRoleInGym, notifyGymManagers } = require('./notificationService');
const { v4: uuidv4 } = require('uuid');
const dayjs = require('dayjs');

const COURSE_COLLECTION     = 'courses';
const SESSION_COLLECTION    = 'courseSessions';
const ENROLLMENT_COLLECTION = 'courseEnrollments';
const ATTENDANCE_COLLECTION = 'courseAttendance';
const REGISTRATION_COLLECTION = 'courseRegistrations'; // 報名總表（每位學員每門課 1 筆；課程層人數的權威來源）
const MAKEUP_COLLECTION     = 'courseMakeupRights';
const CATEGORY_COLLECTION   = 'courseCategories';

// ── 班別規則繼承 ─────────────────────────────────────────────────
// 規則存在班別（category）層＝同班別所有梯次共用預設；梯次（course）欄位為 null/undefined＝繼承，
// 有值＝該梯次個別覆寫。所有讀規則的地方一律走 resolveRules，勿直接讀 course 欄位。
// 補課到期日：課程有「固定補課到期日 makeupDeadlineDate」就用它，否則結束日(或 fallback)+補課期限天數
const makeupExpiryDayjs = (course, rules, fallbackBase) => {
  if (course && course.makeupDeadlineDate) return dayjs(course.makeupDeadlineDate);
  return dayjs((course && course.endDate) || fallbackBase || taiwanToday()).add(rules.makeupDeadlineDays, 'day');
};

const RULE_DEFAULTS = {
  leaveDeadlineHours: 2,       // 上課前 N 小時前須請假
  maxLeaves: 2,                // 整期可請假次數
  makeupPerLeave: 1,           // 每次有效請假發幾張補課券（青少年進階班＝2：上課 3 小時，可補 2 次 1.5 小時課）
  allowMakeup: true,           // 開放補課
  makeupDeadlineDays: 60,      // 課程「結束日」後 N 天內補完
  allowTrial: false,           // 開放試上
  trialPrice: 0,               // 試上費
  perSessionDeduction: 850,    // 退費：開課後每堂扣除
  handlingFeeRate: 0.2,        // 退費：開課後手續費率（預設 20%，班別/梯次可調）
  preStartFeeRate: 0,          // 退費：開課前手續費率（預設 0%，班別/梯次可調）
};
const resolveRules = (course, category) => {
  const pick = (k) => {
    const cv = course?.[k];
    if (cv !== undefined && cv !== null) return cv;
    const gv = category?.[k];
    if (gv !== undefined && gv !== null) return gv;
    return RULE_DEFAULTS[k];
  };
  const rules = Object.fromEntries(Object.keys(RULE_DEFAULTS).map(k => [k, pick(k)]));
  // 週課預設開放補課／試上（2026-08 起簡化：多數課程不特別設定時一律可補課/試上，不用逐一開關）；
  // 但課程或班別若明確設為 false（如虹瑩進階班政策：請假不發補課券），要尊重這個明確覆寫，不能無條件蓋掉。
  if (course?.type === 'weekly') {
    if (course?.allowMakeup == null && category?.allowMakeup == null) rules.allowMakeup = true;
    if (course?.allowTrial == null && category?.allowTrial == null) rules.allowTrial = true;
  }
  return rules;
};
const getCategoryOf = async (db, categoryId) => {
  if (!categoryId) return null;
  const d = await db.collection(CATEGORY_COLLECTION).doc(categoryId).get();
  return d.exists ? { id: d.id, ...d.data() } : null;
};

// ── 建立課程 ──────────────────────────────────────────────────────
const createCourse = async ({ gymId, staffId, data }) => {
  const db = getDb();
  const id = uuidv4();
  const now = new Date();

  // 梯次名稱：新架構下 name＝「班別名 梯次名」組合（相容：無 cohortName 則沿用 data.name）
  let composedName = data.name;
  let cohortName = data.cohortName || null;
  if (cohortName && data.categoryId) {
    const cat = await getCategoryOf(db, data.categoryId);
    if (cat?.name) composedName = `${cat.name} ${cohortName}`;
  }
  const course = {
    id,
    gymId,
    name: composedName,
    cohortName,                          // 梯次自訂名稱（顯示名 name＝班別名+梯次名）
    description: data.description || '',
    imageUrl: data.imageUrl || '',      // 課程海報（單張，會員卡片＋詳情顯示；走 Storage signed URL）
    type: data.type || 'weekly',        // weekly | workshop
    tags: data.tags || [],
    category: data.category || 'general',
    instructor: data.instructor || '',
    categoryId: data.categoryId || null,
    startDate: data.startDate || null,
    endDate: data.endDate || null,
    startTime: data.startTime || null,
    endTime: data.endTime || null,
    maxStudents: data.maxStudents || 12,
    // 候補上限：留空(''/null/undefined)＝不限候補；0＝不開放候補；正整數＝候補名額
    maxWaitlist: (data.maxWaitlist === '' || data.maxWaitlist === null || data.maxWaitlist === undefined)
      ? null : Number(data.maxWaitlist),
    price: data.price || 0,             // 工作坊：店員手填總價；週課：由 createWeeklySessions 依 pricePerSession×totalSessions 連動算出
    pricePerSession: data.pricePerSession != null ? Number(data.pricePerSession) || 0 : 0, // 週課單堂價（工作坊不用）
    totalSessions: data.totalSessions || 0,   // 總堂數（建立後可更新）
    durationMinutes: data.durationMinutes || 90,
    // 入館權益
    gymAccessDaysBefore: data.gymAccessDaysBefore || 0,
    gymAccessDaysAfter: data.gymAccessDaysAfter || 1, // 舊：結束後緩衝天數（保留供 per-session 快照相容）
    gymAccessDays: data.gymAccessDays != null ? Number(data.gymAccessDays) : 60, // 入館有效天數＝自開課日起算的總有效天數
    // 無限練習期間（課程學員身份的有效區間，管理員可手動覆寫）：預設 開課日 ~ 開課日+入館有效天數
    unlimitedPracticeStart: data.unlimitedPracticeStart || data.startDate || null,
    unlimitedPracticeEnd: data.unlimitedPracticeEnd ||
      (data.startDate ? dayjs(data.startDate).add(data.gymAccessDays != null ? Number(data.gymAccessDays) : 60, 'day').format('YYYY-MM-DD') : null),
    // 報名開放（null＝隨時開放）：公開開放日前僅「舊生」（同班別任一梯次曾有效報名）可報
    enrollOpenDate: data.enrollOpenDate || null,
    alumniOpenDate: data.alumniOpenDate || null,
    // 工作坊分階段報名＋隊員分級定價（僅 workshop 生效；留空＝不限制）：
    // 隊員專屬期(teamOpenDate ~ generalOpenDate)只有隊員可報名；一般會員 generalOpenDate 起開放；隊員任何時候都用 teamPrice
    teamOpenDate: data.teamOpenDate || null,
    generalOpenDate: data.generalOpenDate || null,
    teamPrice: (data.teamPrice === '' || data.teamPrice === null || data.teamPrice === undefined) ? null : Number(data.teamPrice),
    // 友館隊員價（僅 workshop；null＝不開放友館價，此時報名時即使選了友館也視為一般價）——與 teamPrice
    // 三選一互斥（隊員優先＞友館(需選定友館且核對)＞一般），非「取最低價」式疊加，見 enrollCourse 的 tier 判斷。
    partnerGymPrice: (data.partnerGymPrice === '' || data.partnerGymPrice === null || data.partnerGymPrice === undefined) ? null : Number(data.partnerGymPrice),
    // 各價格層級是否「含入場」（含＝收款確認當下自動發一張當天有效的入場券，見 issueCourseEntryTicket；
    // 不含＝完全不處理，會員仍需自行走一般入場流程）。三者互相獨立、可重複套用於未來任何工作坊。
    teamIncludesEntry: data.teamIncludesEntry === true,
    generalIncludesEntry: data.generalIncludesEntry === true,
    partnerGymIncludesEntry: data.partnerGymIncludesEntry === true,
    // 報名流程客製（如運動按摩）：略過簽名、收集性別/年齡、自訂必填備註欄
    skipSignature: data.skipSignature === true,
    collectGenderAge: data.collectGenderAge === true,
    enrollNoteLabel: data.enrollNoteLabel || null,
    enrollNoteRequired: data.enrollNoteRequired === true,
    // 工作坊退費分級（僅 workshop 用；null/空陣列＝套用系統預設 DEFAULT_WORKSHOP_REFUND_TIERS）
    refundTiers: Array.isArray(data.refundTiers) && data.refundTiers.length
      ? data.refundTiers.map(t => ({ daysBefore: Number(t.daysBefore) || 0, rate: Number(t.rate) || 0 }))
      : null,
    // 隊員保證金（僅 workshop 用、且僅在使用 teamPrice 時收取；0/null＝不收保證金）——2026-09-08 起改為
    // 「僅隊員價適用」（原 depositAmount 為全體適用，改名反映新語意；一般價/友館價不收保證金、直接開發票、
    // 不退還，見 enrollCourse）。報到後由店員退還/沒收；提前取消時比照 refundTiers 同一套時間分級比例
    // 部分退還，見 computeWorkshopRefund 呼叫端。⚠️ enrollment 快照欄位仍叫 depositAmount（不改，
    // refund-deposit/forfeit-deposit/courseAdjustments 等既有讀取端不受影響）。
    teamDepositAmount: data.teamDepositAmount != null && data.teamDepositAmount !== '' ? Number(data.teamDepositAmount) || 0 : 0,
    // 課程層可限定付款方式（如運動按摩僅接受現場現金，不論隊員或非隊員）：null＝預設現金+轉帳皆可；
    // 陣列且不含 'transfer' 時，前端隱藏轉帳選項、後端 /transfers/upload 權威擋下轉帳提交
    paymentMethods: Array.isArray(data.paymentMethods) && data.paymentMethods.length ? data.paymentMethods : null,
    // 續報/舊生優惠（比率折扣，各自開關；週課專用）：續報＝前一期整期報名（插班不算）；舊生＝曾報名過或插班生
    fullTermRenewalDiscountEnabled: data.fullTermRenewalDiscountEnabled === true,
    fullTermRenewalDiscountRate: data.fullTermRenewalDiscountRate != null ? Number(data.fullTermRenewalDiscountRate) : 0.9,
    alumniDiscountEnabled: data.alumniDiscountEnabled === true,
    alumniDiscountRate: data.alumniDiscountRate != null ? Number(data.alumniDiscountRate) : 0.95,
    // 舊：NT$ 折抵欄位（停止讀取，留供稽核；遷移前既有課程可能仍有值）
    fullTermRenewalDiscount: data.fullTermRenewalDiscount != null ? Number(data.fullTermRenewalDiscount) || 0 : null,
    alumniDiscount: data.alumniDiscount != null ? Number(data.alumniDiscount) || 0 : null,
    // 早鳥優惠（週課；截止日含當天，與續報/舊生/隊員擇優不疊加）：兩欄皆有才啟用
    earlyBirdDeadline: /^\d{4}-\d{2}-\d{2}$/.test(data.earlyBirdDeadline || '') ? data.earlyBirdDeadline : null,
    earlyBirdRate: (Number(data.earlyBirdRate) > 0 && Number(data.earlyBirdRate) < 1) ? Number(data.earlyBirdRate) : null,
    // 中途插班加成（週課；已上堂數超過一半才插班者，單堂費用 × 此係數）：null＝用預設 1.05，1＝不加成
    lateJoinSurcharge: (Number(data.lateJoinSurcharge) >= 1 && Number(data.lateJoinSurcharge) <= 3) ? Number(data.lateJoinSurcharge) : null,
    renewalDeadline: data.renewalDeadline || null, // 續報截止日：兩種續報優惠皆只到此日（含當日）；空＝不限
    // 退費設定（null＝繼承班別）
    perSessionDeduction: data.perSessionDeduction ?? null,
    handlingFeeRate: data.handlingFeeRate ?? null,
    preStartFeeRate: data.preStartFeeRate ?? null,
    // 暫停規則
    pauseAllowed: data.pauseAllowed !== false,
    // 請假規則（null＝繼承班別）
    leaveDeadlineHours: data.leaveDeadlineHours ?? null,
    maxLeaves: data.maxLeaves ?? null,
    // 補課規則（null＝繼承班別；期限＝課程結束日+N天）
    allowMakeup: data.allowMakeup ?? null,
    makeupDeadlineDays: data.makeupDeadlineDays ?? null,
    makeupDeadlineDate: data.makeupDeadlineDate ?? null,   // 固定補課到期日(覆蓋結束日+天數)
    // 試上規則（null＝繼承班別；試上比照體驗發單日券、不卡墜測）
    allowTrial: data.allowTrial ?? null,
    trialTarget: data.trialTarget || 'auto',   // 可作為「試上」場次：auto(達2人自動開)|on|off
    makeupTarget: data.makeupTarget || 'auto', // 可作為「補課」場次：auto(達2人自動開)|on|off(如密集班)
    trialPrice: data.trialPrice ?? null,
    // 上課星期（週課用）0=日 1=一 ... 6=六
    weekdays: data.weekdays || [],
    // 插班加成（剩餘堂數低於一半時）
    midpointSurcharge: data.midpointSurcharge || 1.05,
    // 分期規則（此課程可分期＋各期比例/到期堂數）：報名時會員可選一次付清或分期。
    // dueAtSession：0＝報名當天、N(>=1)＝第N堂課到期（見 installmentService.buildCoursePeriodsFromConfig）
    installment: (data.installment && data.installment.enabled)
      ? { enabled: true, periods: (data.installment.periods || []).map(p => ({ percent: Number(p.percent) || 0, dueAtSession: Number(p.dueAtSession) || 0 })) }
      : { enabled: false, periods: [] },
    // 狀態
    status: 'active',
    createdBy: staffId,
    createdAt: now,
    updatedAt: now,
  };

  await db.collection(COURSE_COLLECTION).doc(id).set(course);
  invalidateCoursesCache();
  return course;
};

// ── 同步課程總堂數快取（新增/取消場次皆呼叫，delta=+1/-1）──────────────
// ⚠ course.totalSessions 若不同步：①工作坊插班費用 calcEnrollmentFee 會用到過期堂數算錯
// ②週課的整期總價快取 price（=pricePerSession×totalSessions）也會跟著過期。
// 注意：這只影響「顯示」（課程列表價格／管理頁堂數）——真正收費的 computeWeeklyCourseFee
// 是即時查詢未取消場次數去算，不受此快取影響，故此函式非交易式（低頻管理動作，比照既有慣例）。
const syncCourseSessionCount = async (db, courseId, delta, now) => {
  const cDoc = await db.collection(COURSE_COLLECTION).doc(courseId).get();
  if (!cDoc.exists) return;
  const course = cDoc.data();
  const newTotalSessions = Math.max(0, (course.totalSessions || 0) + delta);
  const updates = { totalSessions: newTotalSessions, updatedAt: now };
  if (course.type !== 'workshop') {
    updates.price = Math.round((Number(course.pricePerSession) || 0) * newTotalSessions);
  }
  await cDoc.ref.update(updates);
};

// ── 建立課程場次 ──────────────────────────────────────────────────
// 場次日期/時間規則（新增與編輯共用，後端權威）：
// ① 場次日期必須落在課程梯次起訖日內（課程未設起訖日的欄位不檢查——虛擬補課掛靠課程等無日期者不受影響）。
//    要在期間外加開（如課程展延補課）→ 先到「編輯梯次」調整課程起訖日，讓課程日期維持單一真相。
// ② 結束時間必須晚於開始時間（兩者皆有值時才比，HH:MM 字串比較）。
const validateSessionSchedule = (course, { date, startTime, endTime }) => {
  if (date && course.startDate && date < course.startDate) {
    throw { code: 'SESSION_DATE_OUT_OF_RANGE', message: `場次日期 ${date} 早於課程開始日 ${course.startDate}。場次需在課程梯次期間內；如需調整請先至「編輯梯次」修改課程起訖日。` };
  }
  if (date && course.endDate && date > course.endDate) {
    throw { code: 'SESSION_DATE_OUT_OF_RANGE', message: `場次日期 ${date} 晚於課程結束日 ${course.endDate}。場次需在課程梯次期間內；如需在期間外加開（如展延補課），請先至「編輯梯次」延長課程結束日。` };
  }
  if (startTime && endTime && endTime <= startTime) {
    throw { code: 'INVALID_SESSION_TIME', message: '結束時間必須晚於開始時間' };
  }
};

const createSession = async ({ courseId, gymId, staffId, data }) => {
  const db = getDb();
  const id = uuidv4();
  const now = new Date();

  const courseDoc = await db.collection(COURSE_COLLECTION).doc(courseId).get();
  if (!courseDoc.exists) throw { code: 'COURSE_NOT_FOUND' };
  const course = courseDoc.data();

  validateSessionSchedule(course, data);

  // 防重複建立（2026-08-28 筋膜刀講座連按兩次「新增場次」建出兩筆相同場次的事故）：
  // 同課程＋同日期＋同開始時間已有未取消場次 → 擋下
  const dupSnap = await db.collection(SESSION_COLLECTION)
    .where('courseId', '==', courseId).where('date', '==', data.date)
    .select('startTime', 'status').get();
  if (dupSnap.docs.some(d => d.data().status !== 'cancelled' && d.data().startTime === data.startTime)) {
    throw { code: 'DUPLICATE_SESSION', message: `此課程 ${data.date} ${data.startTime} 已有場次（可能重複建立）。如確要同時段第二場，請先調整時間或取消既有場次。` };
  }

  const session = {
    id,
    courseId,
    gymId: gymId || course.gymId || null, // super_admin 的 staff.gymId 為 null → fallback 課程館別（否則場次被館別過濾隱形，同 1.83.0 generate-sessions 修法）
    courseName: course.name,
    tags: course.tags || [], // 課程無 tags 欄位時 undefined 會讓 Firestore set 直接 throw
    date: data.date,
    startTime: data.startTime,
    endTime: data.endTime,
    maxStudents: data.maxStudents || course.maxStudents,
    enrolledCount: 0,
    waitlistCount: 0,
    status: 'scheduled',
    note: data.note || '',
    createdBy: staffId,
    createdAt: now,
    updatedAt: now,
  };

  await db.collection(SESSION_COLLECTION).doc(id).set(session);

  // 同步課程總堂數（此端點也用於「新增場次」單堂加開，含週課與工作坊）
  await syncCourseSessionCount(db, courseId, 1, now);

  // 帶入學員（新增場次時可個別勾選）：為選定會員建立此場次報名
  // 費用 0＋已確認（學員整期費用已繳，加開場次不另計費）；gymAccess 沿用課程無限練習期
  const ids = Array.isArray(data.enrollMemberIds) ? [...new Set(data.enrollMemberIds.filter(Boolean))] : [];
  if (ids.length) {
    const gymAccessStart = course.unlimitedPracticeStart || course.startDate || data.date;
    const gymAccessEnd = course.unlimitedPracticeEnd ||
      (course.startDate ? dayjs(course.startDate).add(course.gymAccessDays != null ? Number(course.gymAccessDays) : 60, 'day').format('YYYY-MM-DD') : data.date);
    const memberDocs = await db.getAll(...ids.map(mid => db.collection('members').doc(mid)));
    const batch = db.batch(); let enrolled = 0;
    for (const mDoc of memberDocs) {
      if (!mDoc.exists) continue;
      const eid = uuidv4();
      batch.set(db.collection(ENROLLMENT_COLLECTION).doc(eid), {
        id: eid, memberId: mDoc.id, memberName: mDoc.data().name || '', sessionId: id,
        courseId, courseName: course.name, gymId: session.gymId,
        date: data.date, startTime: data.startTime, endTime: data.endTime,
        status: 'confirmed', waitlistPosition: null, paymentId: null, paymentMethod: 'added-session',
        originalPrice: 0, enrollmentFee: 0, installment: false, firstPayment: 0, secondPayment: 0,
        paymentStatus: 'confirmed', paymentConfirmed: true, paymentDeadline: null,
        gymAccessStart, gymAccessEnd, enrolledBy: staffId || null, enrolledAt: now,
        notes: '加開場次帶入', createdAt: now, updatedAt: now,
      });
      enrolled++;
    }
    if (enrolled) {
      batch.update(db.collection(SESSION_COLLECTION).doc(id), { enrolledCount: enrolled, updatedAt: now });
      await batch.commit();
      session.enrolledCount = enrolled;
    }
  }
  return session;
};

// ── 報名課程 ──────────────────────────────────────────────────────


// ── 週課批次建立場次 ──────────────────────────────────────────────
// 依新課表掃出目標上課日（0=日…6=六）。
const computeTargetDates = (course) => {
  const dates = [];
  let current = dayjs(course.startDate);
  const end = dayjs(course.endDate);
  while (current.isBefore(end) || current.isSame(end, 'day')) {
    if (course.weekdays.includes(current.day())) dates.push(current.format('YYYY-MM-DD'));
    current = current.add(1, 'day');
  }
  return dates;
};

// 為孤兒場次挑「最接近的新場次日期」：同週優先，其次日數差最小，再以較早日期為先。
const pickNearestDate = (orphanDate, targetDates) => {
  if (!targetDates.length) return null;
  const od = dayjs(orphanDate);
  const sameWeek = targetDates.filter(t => dayjs(t).startOf('week').isSame(od.startOf('week'), 'day'));
  const pool = sameWeek.length ? sameWeek : targetDates;
  let best = null, bestDiff = Infinity;
  for (const t of pool) {
    const diff = Math.abs(dayjs(t).diff(od, 'day'));
    if (diff < bestDiff || (diff === bestDiff && (best === null || t < best))) { best = t; bestDiff = diff; }
  }
  return best;
};

// 一個場次是否「有學員」（confirmed 或 waitlist），有的話不可直接刪除。
const sessionHasStudents = (s) => (s.enrolledCount || 0) > 0 || (s.waitlistCount || 0) > 0;

// 規劃重產：純計算、不寫入。預覽與執行共用，確保兩者一致。
// 回傳：targetDates / createDates(需新建) / keptMatching(留用) / emptyToDelete(可刪)
//        / orphanPlan[{ session, enrollments, members, confirmedCount, waitlistCount,
//                       leaveCount, targetDate, willTransfer, reason }]
const planRegenerate = async ({ db, course, existingSessions }) => {
  const targetDates = computeTargetDates(course);
  const targetSet = new Set(targetDates);

  const emptyToDelete = [];
  const keptMatching = [];
  const orphanSessions = [];
  existingSessions.forEach(s => {
    if (!sessionHasStudents(s)) emptyToDelete.push(s);
    else if (targetSet.has(s.date)) keptMatching.push(s);
    else orphanSessions.push(s);
  });

  // 目標日期已被「留用場次」佔用的，不需新建。
  const coveredDates = new Set(keptMatching.map(s => s.date));
  const createDates = targetDates.filter(d => !coveredDates.has(d));

  // 模擬各目標場次的 confirmed 佔用，逐一規劃孤兒轉移（與執行同序：依日期）。
  const maxStudents = course.maxStudents || 0;
  const targetEnrolled = {}; // date -> 目前 confirmed 數
  targetDates.forEach(d => { targetEnrolled[d] = 0; });
  keptMatching.forEach(s => { targetEnrolled[s.date] = s.enrolledCount || 0; });

  const orphanPlan = [];
  const sortedOrphans = [...orphanSessions].sort((a, b) => (a.date < b.date ? -1 : 1));
  for (const s of sortedOrphans) {
    const enrollSnap = await db.collection(ENROLLMENT_COLLECTION)
      .where('sessionId', '==', s.id).select('status', 'memberName').get();
    const enrollments = enrollSnap.docs
      .map(d => ({ ref: d.ref, ...d.data() }))
      .filter(e => ['confirmed', 'waitlist', 'leave'].includes(e.status));
    const confirmedCount = enrollments.filter(e => e.status === 'confirmed').length;
    const waitlistCount  = enrollments.filter(e => e.status === 'waitlist').length;
    const leaveCount     = enrollments.filter(e => e.status === 'leave').length;
    const members = enrollments.map(e => e.memberName).filter(Boolean);

    const targetDate = pickNearestDate(s.date, targetDates);
    let willTransfer = false, reason = '';
    if (!targetDate) {
      reason = '新課表無任何場次';
    } else if ((targetEnrolled[targetDate] || 0) + confirmedCount > maxStudents) {
      reason = '最接近場次已額滿，保留原場次';
    } else {
      willTransfer = true;
      targetEnrolled[targetDate] += confirmedCount; // 佔用名額，供後續孤兒判斷
    }

    orphanPlan.push({
      session: s, enrollments, members,
      confirmedCount, waitlistCount, leaveCount,
      targetDate, willTransfer, reason,
    });
  }

  return { targetDates, createDates, keptMatching, emptyToDelete, orphanPlan, targetEnrolled };
};

const buildSession = (course, courseId, gymId, staffId, date, now) => ({
  id: uuidv4(),
  courseId,
  gymId: gymId || null,
  courseName: course.name,
  tags: course.tags || [],
  date,
  startTime: course.startTime || '',
  endTime: course.endTime || '',
  instructor: course.instructor || '',
  maxStudents: course.maxStudents,
  enrolledCount: 0,
  waitlistCount: 0,
  status: 'scheduled',
  createdBy: staffId,
  notes: '',
  createdAt: now,
  updatedAt: now,
});

// 把孤兒清單整理成前端要的簡潔格式。
const orphanSummary = (orphanPlan) => orphanPlan.map(o => ({
  sessionId: o.session.id,
  date: o.session.date,
  startTime: o.session.startTime,
  endTime: o.session.endTime,
  confirmedCount: o.confirmedCount,
  waitlistCount: o.waitlistCount,
  leaveCount: o.leaveCount,
  members: o.members,
  targetDate: o.targetDate,
  willTransfer: o.willTransfer,
  reason: o.reason,
}));

const createWeeklySessions = async ({ courseId, gymId, staffId, confirm = false }) => {
  const db = getDb();
  const courseDoc = await db.collection(COURSE_COLLECTION).doc(courseId).get();
  if (!courseDoc.exists) throw { code: 'COURSE_NOT_FOUND' };
  const course = courseDoc.data();
  // 場次館別回退到課程館別：super_admin 建課時 req.staff.gymId 為 null，若不回退則場次 gymId=null → 月曆(依館別過濾)看不到
  gymId = gymId || course.gymId || null;

  if (!course.startDate || !course.endDate || !course.weekdays?.length) {
    throw { code: 'MISSING_COURSE_INFO', message: '課程需設定起訖日期與上課星期' };
  }

  const existingSnap = await db.collection(SESSION_COLLECTION)
    .where('courseId', '==', courseId).get();
  const existingSessions = existingSnap.docs.map(d => ({ id: d.id, ...d.data() }));

  const plan = await planRegenerate({ db, course, existingSessions });
  const orphans = plan.orphanPlan.filter(o => o.confirmedCount + o.waitlistCount + o.leaveCount > 0);

  // ── 預覽：不寫入，回傳將建立／刪除／孤兒清單供員工確認 ──
  if (!confirm) {
    return {
      preview: true,
      willCreate: plan.createDates.length,
      willKeep: plan.keptMatching.length,
      willDelete: plan.emptyToDelete.length,
      orphans: orphanSummary(orphans),
      message: orphans.length
        ? `偵測到 ${orphans.length} 個已有學員、但不在新課表的場次`
        : '無孤兒場次，可直接重新產生',
    };
  }

  // ── 執行：刪空場次 → 建新場次 → 轉移孤兒報名 ──
  const now = new Date();

  // 1) 刪除無學員的舊場次
  if (plan.emptyToDelete.length) {
    const delBatch = db.batch();
    plan.emptyToDelete.forEach(s => delBatch.delete(db.collection(SESSION_COLLECTION).doc(s.id)));
    await delBatch.commit();
  }

  // 2) 建立缺少的目標場次（已留用的日期不重建）
  const created = plan.createDates.map(d => buildSession(course, courseId, gymId, staffId, d, now));
  const BATCH_SIZE = 400;
  for (let i = 0; i < created.length; i += BATCH_SIZE) {
    const chunk = created.slice(i, i + BATCH_SIZE);
    const batch = db.batch();
    chunk.forEach(s => batch.set(db.collection(SESSION_COLLECTION).doc(s.id), s));
    await batch.commit();
  }

  // 目標日期 → 場次 id（留用 + 新建），供孤兒轉入
  const sessionIdByDate = {};
  plan.keptMatching.forEach(s => { sessionIdByDate[s.date] = s.id; });
  created.forEach(s => { sessionIdByDate[s.date] = s.id; });
  // 目標場次的累計人數（轉入後一次寫回）
  const targetCounts = {};
  plan.targetDates.forEach(d => { targetCounts[d] = { enrolled: 0, waitlist: 0 }; });
  plan.keptMatching.forEach(s => { targetCounts[s.date] = { enrolled: s.enrolledCount || 0, waitlist: s.waitlistCount || 0 }; });

  // 3) 轉移孤兒報名
  const transferred = [];
  const keptOrphans = [];
  const touchedDates = new Set(); // 僅轉入過的目標場次需回寫人數
  for (const o of plan.orphanPlan) {
    if (!o.willTransfer) {
      if (o.confirmedCount + o.waitlistCount + o.leaveCount > 0) {
        keptOrphans.push({ date: o.session.date, members: o.members, reason: o.reason });
      }
      continue;
    }
    const targetDate = o.targetDate;
    const targetId = sessionIdByDate[targetDate];
    const tc = targetCounts[targetDate];
    const gymAccessStart = dayjs(targetDate).subtract(course.gymAccessDaysBefore || 0, 'day').format('YYYY-MM-DD');
    const gymAccessEnd   = dayjs(targetDate).add(course.gymAccessDaysAfter || 1, 'day').format('YYYY-MM-DD');

    let waitSeq = tc.waitlist;
    const moveBatch = db.batch();
    o.enrollments.forEach(e => {
      const upd = {
        sessionId: targetId,
        date: targetDate,
        startTime: course.startTime || '',
        endTime: course.endTime || '',
        gymAccessStart, gymAccessEnd,
        transferredFrom: o.session.date,
        transferredAt: now,
        updatedAt: now,
      };
      if (e.status === 'waitlist') upd.waitlistPosition = ++waitSeq;
      moveBatch.update(e.ref, upd);
    });
    // 孤兒場次已清空 → 刪除
    moveBatch.delete(db.collection(SESSION_COLLECTION).doc(o.session.id));
    await moveBatch.commit();

    tc.enrolled += o.confirmedCount;
    tc.waitlist = waitSeq;
    touchedDates.add(targetDate);
    transferred.push({ from: o.session.date, to: targetDate, count: o.enrollments.length, members: o.members });
  }

  // 4) 寫回「有轉入」的目標場次人數（其餘場次人數不變，免動）
  const touched = [...touchedDates];
  for (let i = 0; i < touched.length; i += BATCH_SIZE) {
    const chunk = touched.slice(i, i + BATCH_SIZE);
    const batch = db.batch();
    chunk.forEach(date => {
      const tc = targetCounts[date];
      batch.update(db.collection(SESSION_COLLECTION).doc(sessionIdByDate[date]),
        { enrolledCount: tc.enrolled, waitlistCount: tc.waitlist, updatedAt: now });
    });
    await batch.commit();
  }

  // 5) 更新課程總堂數（目標場次 + 保留的孤兒）；週課同步連動整期總價＝單堂價×總堂數
  const totalSessions = plan.targetDates.length + keptOrphans.length;
  const pricePerSession = Number(course.pricePerSession) || 0;
  const updates = { totalSessions, updatedAt: now };
  if (course.type !== 'workshop') updates.price = Math.round(pricePerSession * totalSessions);
  // 首次產生場次（尚無任何既有場次）才用第一堂真實日期覆寫無限練習期起訖；
  // 日後改課表重產不動（可能已被人工手動調整過，不應每次改課表就覆蓋掉）
  if (existingSessions.length === 0 && plan.targetDates.length) {
    const firstDate = plan.targetDates[0];
    updates.unlimitedPracticeStart = firstDate;
    updates.unlimitedPracticeEnd = dayjs(firstDate)
      .add(course.gymAccessDays != null ? Number(course.gymAccessDays) : 60, 'day').format('YYYY-MM-DD');
  }
  await db.collection(COURSE_COLLECTION).doc(courseId).update(updates);
  invalidateCoursesCache();

  return {
    preview: false,
    count: created.length,
    kept: plan.keptMatching.length,
    deleted: plan.emptyToDelete.length,
    transferred,
    keptOrphans,
    message: `已產生 ${created.length} 個場次`
      + (transferred.length ? `，轉移 ${transferred.length} 個孤兒場次報名` : '')
      + (keptOrphans.length ? `，${keptOrphans.length} 個因額滿保留原場次` : ''),
  };
};

// ── 取消/修改單一場次 ─────────────────────────────────────────────
const updateSession = async ({ sessionId, staffId, data }) => {
  const db = getDb();
  const ref = db.collection(SESSION_COLLECTION).doc(sessionId);
  const doc = await ref.get();
  if (!doc.exists) throw { code: 'SESSION_NOT_FOUND' };

  const updates = { updatedAt: new Date() };
  if (data.status) updates.status = data.status;       // cancelled
  if (data.date) updates.date = data.date;
  if (data.startTime) updates.startTime = data.startTime;
  if (data.endTime) updates.endTime = data.endTime;
  if (data.instructor !== undefined) updates.instructor = data.instructor;
  if (data.notes !== undefined) updates.notes = data.notes;
  // 單堂關閉補課名額（區別於課程層級的 makeupTarget——那是整梯次一起開/關，這個只針對這一堂日期，
  // 例：某梯次原本開放補課，但特定一堂因故（人數已滿員但尚有名額空間、教練調整、想保留給正式生等）
  // 不想再讓補課生進來，而其他堂維持照常開放。enrollMakeup 權威擋在此欄位為 true 時（2026-09-21）。
  if (data.makeupClosed !== undefined) updates.makeupClosed = !!data.makeupClosed;

  // 日期/時間變更 → 套用與新增場次同一套排程規則（梯次期間內＋時間先後）＋防撞既有場次
  if (data.date || data.startTime || data.endTime) {
    const cur = doc.data();
    const eff = { date: data.date || cur.date, startTime: data.startTime || cur.startTime, endTime: data.endTime || cur.endTime };
    const courseDoc = await db.collection(COURSE_COLLECTION).doc(cur.courseId).get();
    if (courseDoc.exists) validateSessionSchedule(courseDoc.data(), eff);
    const dupSnap = await db.collection(SESSION_COLLECTION)
      .where('courseId', '==', cur.courseId).where('date', '==', eff.date)
      .select('startTime', 'status').get();
    if (dupSnap.docs.some(d => d.id !== sessionId && d.data().status !== 'cancelled' && d.data().startTime === eff.startTime)) {
      throw { code: 'DUPLICATE_SESSION', message: `此課程 ${eff.date} ${eff.startTime} 已有另一個場次，請調整日期或時間。` };
    }
  }

  await ref.update(updates);

  // 運動按摩場次異動通知（改日期／時間／取消）
  if (data.status || data.date || data.startTime || data.endTime) {
    (async () => {
      const cur0 = doc.data();
      const cd = await db.collection(COURSE_COLLECTION).doc(cur0.courseId).get();
      if (!cd.exists || !/運動按摩/.test(cd.data().name || '')) return;
      const es = await db.collection(ENROLLMENT_COLLECTION).where('sessionId', '==', sessionId).where('status', '==', 'confirmed').select('memberName').get();
      const names = es.docs.map(x => x.data().memberName).filter(Boolean).join('、');
      const from = `${cur0.date} ${cur0.startTime}~${cur0.endTime}`;
      const to = `${updates.date || cur0.date} ${updates.startTime || cur0.startTime}~${updates.endTime || cur0.endTime}`;
      require('./registrationNotify').notifyMassageChange({
        itemName: cd.data().name, memberName: names,
        action: data.status === 'cancelled' ? '場次取消' : '場次改期／改時間',
        detail: data.status === 'cancelled' ? `原時段 ${from}` : `${from} → ${to}`,
      });
    })().catch(() => {});
  }

  // 場次取消/復原 → 同步課程總堂數快取（與新增場次對稱；真正收費不受影響，見 syncCourseSessionCount 註解）
  const prevStatus = doc.data().status;
  if (data.status === 'cancelled' && prevStatus !== 'cancelled') {
    await syncCourseSessionCount(db, doc.data().courseId, -1, new Date());
  } else if (data.status && data.status !== 'cancelled' && prevStatus === 'cancelled') {
    await syncCourseSessionCount(db, doc.data().courseId, 1, new Date());
  }

  // 場次取消 → 逐一處理該場次報名（比照 closureCancelSession 同一套分流，唯一差異：
  // 一般取消不發正取豁免券，那是「休館停課」的專屬行為——2026-09-12 清查發現：先前只處理
  // 補課／試上兩種特例，「正取的整期學員」完全沒被處理，報名紀錄會停在 confirmed、掛在一個
  // 已取消的場次上，不會被標記取消也拿不到任何補償；已與使用者確認補法：報名標取消、
  // 不給補課券（一般取消不一定是館方責任，不預設補償，之後要補課走既有請假/補課申請流程）。
  let makeupRestored = 0, trialAffected = 0, regularCancelled = 0;
  if (data.status === 'cancelled' && prevStatus !== 'cancelled') {
    const enSnap = await db.collection(ENROLLMENT_COLLECTION).where('sessionId', '==', sessionId)
      .select('status', 'isMakeup', 'makeupId', 'isTrial', 'experienceBookingId', 'memberId').get();
    const now = new Date();
    const affectedLeaveMemberIds = [];
    for (const d of enSnap.docs) {
      const e = d.data();
      if (!['confirmed', 'leave', 'waitlist'].includes(e.status)) continue;
      // 補課學員：取消報名＋補課券還原 available（與狀態無關，比照 closureCancelSession）
      if (e.isMakeup) {
        await d.ref.update({ status: 'cancelled', cancelReason: 'session_cancelled', cancelledAt: now, updatedAt: now });
        if (e.makeupId) {
          const mk = await db.collection(MAKEUP_COLLECTION).doc(e.makeupId).get();
          if (mk.exists && mk.data().status === 'used') {
            await mk.ref.update({ status: 'available', usedSessionId: null, usedAt: null, updatedAt: now });
            makeupRestored++;
          }
        }
        continue;
      }
      // 試上學員：完整清理（取消預約＋沖銷＋作廢票券＋已繳費列退費待辦＋通知）＋取消報名
      if (e.isTrial) {
        try {
          const experienceService = require('./experienceService');
          await experienceService.handleTrialSessionCancelled(db, e.experienceBookingId, { reason: '場次取消' });
        } catch (err) { console.error('[取消場次-試上清理]', err.message); }
        await d.ref.update({ status: 'cancelled', cancelReason: 'session_cancelled', cancelledAt: now, updatedAt: now });
        trialAffected++;
        continue;
      }
      // 一般整期學員（正取/請假/候補）：報名標取消，不發補課券；若這堂剛好是報名 header 的
      // payEnrollmentId 錨點，頂替到另一筆仍有效的場次（比照 closureCancelSession）。
      await d.ref.update({ status: 'cancelled', cancelReason: 'session_cancelled', cancelledAt: now, updatedAt: now });
      await repointPayEnrollmentIfNeeded(db, e.memberId, doc.data().courseId, d.id);
      regularCancelled++;
      if (e.status === 'leave') affectedLeaveMemberIds.push(e.memberId);
    }
    // 請假者配額重算（該堂請假因場次取消而失效 → 額度收斂，比照 closureCancelSession）
    for (const mid of [...new Set(affectedLeaveMemberIds)]) {
      await reconcileMakeupEntitlement(db, mid, doc.data().courseId).catch(() => {});
    }
  }

  // 日期/時段變更 → 同步該場次報名的快照（enrollment 存 date/startTime/endTime 快照，
  // 不同步會讓會員端「我的課程/請假判定」停在舊日期）
  if (updates.date || updates.startTime || updates.endTime) {
    const enSnap = await db.collection(ENROLLMENT_COLLECTION).where('sessionId', '==', sessionId)
      .select('status').get();
    const batch = db.batch(); let n = 0;
    enSnap.forEach(d => {
      if (d.data().status === 'cancelled') return;
      const u = { updatedAt: new Date() };
      if (updates.date) u.date = updates.date;
      if (updates.startTime) u.startTime = updates.startTime;
      if (updates.endTime) u.endTime = updates.endTime;
      batch.update(d.ref, u); n++;
    });
    if (n) await batch.commit();
  }

  return { id: sessionId, ...doc.data(), ...updates, makeupRestored, trialAffected, regularCancelled };
};

// ── 單堂報名費用計算（2026-08-03 修正：一律收全額）──────────────────────
// 這支只給「單堂報名」路徑用（enrollCourse，即 workshop 的 /sessions/:sessionId/enroll）。
// 舊版依「這個場次日期是全課程第幾堂／還剩幾堂」按比例打折＋自動分兩期——是給「連續多週課程、
// 中途插班加入」設計的邏輯，但被誤用在「運動按摩/肢體評估」這類每個時段各自獨立可預約的工作坊上，
// 造成同一人在同一個月訂越晚的時段、系統自動幫他打越多折（如 NT$300 的時段被算成 150、75）。
// 使用者拍板：這類單堂報名一律收 course.price 全額，不看場次日期位置；隊員優惠改由下方
// 獨立的 course.teamPrice 機制處理（見本函式呼叫端），不再套用這裡的比例折扣。
const calcEnrollmentFee = (course) => {
  const fee = course.price || 0;
  return { fee, firstPayment: fee, secondPayment: 0, installment: false };
};

const enrollCourse = async ({ memberId, sessionId, gymId, staffId, byStaff, paymentId,
  paymentDate, bankLastFive, bankName, paidAmount, healthNote, referralSource,
  confirmedLeavePolicy, confirmedExtensionPolicy, confirmedRefundPolicy, portraitSignature, guardianSignature,
  enrollGender, enrollAge, enrollNote,
  // 訪客（免登入公開報名，見 POST /courses/public/sessions/:sessionId/enroll）：memberId 為 guest_<uuid> 佔位字串，
  // 沒有會員文件可讀 → 跳過 getMember，用呼叫端傳入的聯絡資訊組一個最小 member 物件，隊員/員工優惠一律不適用。
  isGuestBooking = false, guestName, guestPhone, guestEmail,
  // 友館隊員價（僅 workshop、僅在非隊員時生效；選定的友館 id，需存在 systemSettings/partnerGyms 名單中）
  partnerGymId,
}) => {
  const db = getDb();

  const member = isGuestBooking
    ? { id: memberId, name: guestName || '', isBlocked: false, isStaff: false }
    : await getMember(memberId);
  // 墜落測驗狀態不再阻擋一般課程／工作坊報名；其他封鎖原因仍照常阻擋。
  // ⚠️ 2026-10-02 修正：原本信任會員文件上快取的 isBlocked/blockReasons——但這兩欄只在特定
  // 時機（簽文件/記錄墜測結果/員工開會員詳情頁）才會重算，實測兩個真實案例（黃楷捷、王登妹）
  // 簽完文件後快取數天～77天沒再更新、殘留 waiver_unsigned/parent_waiver_pending 等早已不成立
  // 的舊原因，導致本人墜測未過但文件皆已簽妥時仍被誤判「其他原因封鎖」而擋下報名。改為即時
  // 查詢目前真正的封鎖原因（不信任快取），只過濾掉墜測相關項目，其餘才真的擋。
  if (!isGuestBooking) {
    const fallTestBlockReasons = new Set(['fall_test_required', 'fall_test_expired']);
    const liveBlockReasons = await getBlockReasons(memberId, member);
    const realBlockingReasons = liveBlockReasons.filter(reason => !fallTestBlockReasons.has(reason));
    if (realBlockingReasons.length > 0) {
      // 依實際原因給出可操作的訊息（原本一律「帳號已封鎖」，家長看不出要做什麼）
      const who = member.isChildAccount ? `報名對象（${member.name || '子女'}）` : '您';
      const REASON_MSG = {
        waiver_unsigned: member.isChildAccount
          ? `${who}尚未完成風險安全聲明書簽署，請至「個人資料 → 家庭成員」代簽入場文件後再報名`
          : `${who}尚未完成風險安全聲明書簽署，請先完成入場文件簽署後再報名`,
        parent_waiver_pending: `${who}的風險安全聲明書尚待法定代理人簽署（請查收法定代理人 Email 中的簽署連結）`,
        email_unverified: `${who}的 Email 尚未驗證，請先完成 Email 驗證後再報名`,
      };
      const message = REASON_MSG[realBlockingReasons[0]] || '帳號已封鎖，無法報名';
      throw { code: 'MEMBER_BLOCKED', message, blockReasons: realBlockingReasons };
    }
  }

  const sessionDoc = await db.collection(SESSION_COLLECTION).doc(sessionId).get();
  if (!sessionDoc.exists) throw { code: 'SESSION_NOT_FOUND' };
  const session = sessionDoc.data();

  if (session.status === 'cancelled') throw { code: 'SESSION_CANCELLED', message: '此場次已取消' };

  // 檢查是否已報名（純存在性檢查，用 .count() 不拉回文件資料——避免內嵌簽名圖傳輸成本）
  const existingCount = (await db.collection(ENROLLMENT_COLLECTION)
    .where('memberId', '==', memberId)
    .where('sessionId', '==', sessionId)
    .where('status', 'in', ['confirmed', 'waitlist'])
    .count().get()).data().count;
  if (existingCount > 0) throw { code: 'ALREADY_ENROLLED', message: '您已報名此場次' };

  const isFull = session.enrolledCount >= session.maxStudents;
  const enrollmentId = uuidv4();
  const now = new Date();

  // 計算入館權益日期
  const courseDoc = await db.collection(COURSE_COLLECTION).doc(session.courseId).get();
  const course = courseDoc.data();
  // 候補上限：正取已滿且候補也滿(maxWaitlist；null=不限) → 擋下
  if (isFull) {
    const wcap = (course.maxWaitlist === null || course.maxWaitlist === undefined) ? Infinity : course.maxWaitlist;
    if ((session.waitlistCount || 0) >= wcap) {
      throw { code: 'WAITLIST_FULL', message: '此場次正取與候補皆已額滿' };
    }
  }
  const gymAccessStart = dayjs(session.date)
    .subtract(course.gymAccessDaysBefore || 0, 'day').format('YYYY-MM-DD');
  const gymAccessEnd = dayjs(session.date)
    .add(course.gymAccessDaysAfter || 1, 'day').format('YYYY-MM-DD');

  // gymId 權威 fallback：呼叫端（含 super_admin 個人帳號 staff.gymId=null）未明確帶入時，
  // 用場次自身的 gymId（場次建立時已定，比照 enrollTrial/createSession 的既有 fallback 慣例）——
  // 避免建出 gymId 缺失的報名，讓收款確認當下的保證金記帳（settlement 加減項）靜默失敗。
  const resolvedGymId = gymId || session.gymId || null;

  const feeInfo = calcEnrollmentFee(course);

  // 工作坊分階段報名＋隊員分級定價（僅 workshop、且設了 team/general 開放日或隊員價時生效；店員代報 byStaff 不受 gate 限）
  // 訪客沒有會員記錄，一律視為非隊員/非員工（不套用相關優惠，也不受 teamOpenDate 專屬期限制）
  let _isTeam = isGuestBooking ? false : require('../services/teamMemberService').isActiveTeamMember(member);
  // 運動按摩（2026-12-29）：已報名（送出申請，含待確認收款）該場次所屬年度（如 2027）攀岩隊的會員，即使隊員期間尚未開始（2027/1/1 才生效），
  // 也視同隊員——可在隊員專屬期報名、用隊員價（條件：teamApplications 該年度 status 為 active 或 pending；2026-12-29 使用者要求放寬為「已送出申請」就算）。
  if (!_isTeam && !isGuestBooking && member?.id && /運動按摩/.test(String(session.courseName || course.name || ''))) {
    const _yr = String(session.date || course.startDate || '').slice(0, 4);
    if (/^\d{4}$/.test(_yr)) {
      try {
        const ta = await db.collection('teamApplications').where('memberId', '==', member.id).where('year', '==', Number(_yr)).get();
        if (ta.docs.some(d => ['active', 'pending'].includes(d.data().status))) _isTeam = true;   // 已送出申請（含待確認收款）就算；被退回／取消的不算
      } catch (e) { /* 查不到就維持原判斷 */ }
    }
  }
  const _isStaff = isGuestBooking ? false : member.isStaff === true; // 員工會員（比對到員工帳號者）——比照隊員，於 teamOpenDate 起可報
  if (course.type === 'workshop' && !byStaff && (course.teamOpenDate || course.generalOpenDate)) {
    const _t = taiwanToday();
    if (_isTeam || _isStaff) {
      if (course.teamOpenDate && _t < course.teamOpenDate)
        throw { code: 'ENROLL_NOT_OPEN', message: `${_isStaff ? '員工' : '隊員'}報名將於 ${course.teamOpenDate} 開放` };
    } else {
      if (course.generalOpenDate && _t < course.generalOpenDate) {
        const msg = (course.teamOpenDate && _t >= course.teamOpenDate)
          ? `目前為攀岩隊員專屬報名期間，一般會員將於 ${course.generalOpenDate} 開放報名`
          : `一般會員報名將於 ${course.generalOpenDate} 開放`;
        throw { code: 'ENROLL_NOT_OPEN', message: msg };
      }
    }
  }
  // 三級收費（僅 workshop；2026-09-08）：隊員價／一般價／友館隊員價，三選一互斥（依身分決定適用
  // 哪一級，非「取最低價」式疊加）——① 當期隊員優先，任何時候報名都用 teamPrice（含隊員保證金）
  // ② 非隊員但選定友館且該工作坊有開放友館價 → 友館價（需人工核對，見 verify-partner-gym）
  // ③ 皆不符 → 一般價（沿用 feeInfo/course.price）。各級可各自設定是否「含入場」（見 course.*IncludesEntry）。
  let _fee = feeInfo.fee, _first = feeInfo.firstPayment, _second = feeInfo.secondPayment, _inst = feeInfo.installment, _teamPriceApplied = false;
  let _depositAmt = 0, _needsEntryTicket = false;
  let _partnerGymApplied = false, _partnerGymPending = false, _partnerGymName = null;
  if (course.type === 'workshop' && _isTeam && course.teamPrice != null && course.teamPrice >= 0) {
    _fee = course.teamPrice; _first = course.teamPrice; _second = 0; _inst = false; _teamPriceApplied = true;
    _depositAmt = Number(course.teamDepositAmount) || 0;
    _needsEntryTicket = course.teamIncludesEntry === true;
  } else if (course.type === 'workshop' && partnerGymId && course.partnerGymPrice != null && course.partnerGymPrice >= 0) {
    try {
      const pgDoc = await db.collection('systemSettings').doc('partnerGyms').get();
      const list = pgDoc.exists && Array.isArray(pgDoc.data().gyms) ? pgDoc.data().gyms : [];
      const hit = list.find(g => g.id === partnerGymId);
      if (hit) {
        _fee = course.partnerGymPrice; _first = course.partnerGymPrice; _second = 0; _inst = false;
        _partnerGymApplied = true; _partnerGymPending = true; _partnerGymName = hit.name;
        _needsEntryTicket = course.partnerGymIncludesEntry === true;
      }
    } catch (e) { /* 讀取失敗不套友館價，落回一般價 */ }
  }
  if (!_teamPriceApplied && !_partnerGymApplied) {
    _needsEntryTicket = course.type === 'workshop' && course.generalIncludesEntry === true;
  }

  const _isMassageEnroll = /運動按摩/.test(String(session.courseName || course.name || ''));
  const enrollment = {
    id: enrollmentId,
    memberId,
    memberName: member.name,
    sessionId,
    courseId: session.courseId,
    courseName: session.courseName,
    gymId: resolvedGymId,
    date: session.date,
    startTime: session.startTime,
    endTime: session.endTime,
    status: isFull ? 'waitlist' : 'confirmed',
    waitlistPosition: isFull ? session.waitlistCount + 1 : null,
    paymentId: paymentId || null,
    // 運動按摩（2026-11-09）：費用由學員直接交給按摩師，館方只登記報名、告知金額——不走待收款／確認收款，
    // 也不記營收與結帳；一律 pay_therapist / direct_pay，不接受轉帳與現金待收款。
    paymentMethod: _isMassageEnroll ? 'pay_therapist' : (paymentId ? null : 'pending'),
    // 費用資訊
    originalPrice: course.price,
    enrollmentFee: _fee,
    installment: _inst,
    firstPayment: _first,
    secondPayment: _second,
    teamPriceApplied: _teamPriceApplied,   // 工作坊隊員優惠價
    isTeamMemberEnroll: _isTeam,
    // 友館隊員價（僅 workshop；需人工核對，見 verify-partner-gym）
    partnerGymApplied: _partnerGymApplied,
    partnerGym: _partnerGymApplied ? _partnerGymName : null,
    partnerGymId: _partnerGymApplied ? partnerGymId : null,
    partnerGymPending: _partnerGymPending,   // 核對通過後由員工清除
    paymentStatus: _isMassageEnroll ? 'direct_pay' : 'pending',
    // 保證金（僅隊員價適用，見 course.teamDepositAmount；2026-09-08 起一般價/友館價不收保證金）。
    // 實際收取（settlement 加減項）在收款確認當下才記，見 transfers.js course 分支；退還/沒收為
    // 店員獨立動作，見 refund-deposit/forfeit-deposit 端點。
    depositAmount: _depositAmt,
    depositCollectedAdjDone: false,
    depositResolved: false,
    depositResolution: null,   // 'refunded' | 'forfeited' | 'cancel_partial'（提前取消依分級比例部分退還）
    depositRefundedAmount: 0,
    // 「含入場」：此價格層級是否應在收款確認當下自動發一張當天有效入場券（見 transfers.js
    // 收款確認分支 + issueCourseEntryTicket）。僅工作坊生效、依三級各自設定。
    needsEntryTicket: _needsEntryTicket,
    entryTicketIssued: false,
    gymAccessStart,
    gymAccessEnd,
    enrolledBy: staffId || memberId,
    enrolledAt: now,
    // 報名附加資訊
    paymentDate: paymentDate || null,
    bankLastFive: bankLastFive || null,
    bankName: bankName || null,
    memberPaidAmount: paidAmount ? Number(paidAmount) : null, // 訪客/會員自填實際匯款金額
    healthNote: healthNote || null,
    referralSource: referralSource || null,
    confirmedLeavePolicy: confirmedLeavePolicy || false,
    confirmedExtensionPolicy: confirmedExtensionPolicy || false,
    confirmedRefundPolicy: confirmedRefundPolicy || false,
    portraitSignature: portraitSignature || null,
    guardianSignature: guardianSignature || null,
    enrollGender: enrollGender || null,   // 報名收集：性別（供講師參考）
    enrollAge: (enrollAge != null && enrollAge !== '') ? Number(enrollAge) : null, // 年齡
    enrollNote: enrollNote || null,       // 自訂備註（如想特別處理的部位）
    isGuest: !!isGuestBooking,
    contactPhone: isGuestBooking ? (guestPhone || null) : null,
    contactEmail: isGuestBooking ? (guestEmail || null) : null,
    createdAt: now,
    updatedAt: now,
  };

  await db.collection(ENROLLMENT_COLLECTION).doc(enrollmentId).set(enrollment);

  // 更新場次人數
  const updateData = isFull
    ? { waitlistCount: session.waitlistCount + 1, updatedAt: now }
    : { enrolledCount: session.enrolledCount + 1, updatedAt: now };
  await sessionDoc.ref.update(updateData);

  // 雙寫（Phase 1）：工作坊單場報名，一筆 enrollment 對應一筆 header（純新增、失敗不阻斷報名）
  try {
    const { createRegistrationHeader } = require('./courseRegistrationService');
    await createRegistrationHeader(db, {
      memberId, memberName: member.name,
      courseId: session.courseId, courseName: session.courseName, gymId: enrollment.gymId,
      status: enrollment.status,
      paymentMethod: enrollment.paymentMethod, paymentStatus: enrollment.paymentStatus,
      fee: _fee, originalFee: course.price,
      teamDiscountApplied: _teamPriceApplied,
      bankLastFive, paymentDate,
      healthNote, referralSource, enrollNote, enrollGender,
      enrollAge: enrollment.enrollAge,
      confirmedLeavePolicy, confirmedExtensionPolicy, confirmedRefundPolicy, portraitSignature, guardianSignature,
      waitlistPosition: enrollment.waitlistPosition,
      sessionCount: 1,
      sourceEnrollmentIds: [enrollmentId],
      payEnrollmentId: enrollmentId,
      enrolledBy: staffId || memberId,
      isGuest: enrollment.isGuest, contactPhone: enrollment.contactPhone,
    });
  } catch (e) { console.error('[雙寫] courseRegistrations header 建立失敗（不影響報名）:', e.message); }

  require('./coachCourseService').notifyCoaches({
    gymId: enrollment.gymId, courseId: session.courseId, sessionId, type: 'course_enroll',
    title: isFull ? '課程報名（候補）' : '課程報名',
    body: `${member.name || '學員'} ${isFull ? '加入候補' : '報名'}：${session.courseName || ''} ${session.date} ${session.startTime || ''}`,
    referenceId: enrollment.id || null,
  });

  return {
    enrollment,
    feeInfo,
    isWaitlist: isFull,
    message: isFull
      ? `已加入候補名單（第 ${session.waitlistCount + 1} 位）`
      : `報名成功，應繳 NT$${_first}${_inst ? `（共兩期，第二期 NT$${_second}）` : ''}`,
  };
};

// ── 工作坊「含入場」：收款確認當下自動發一張當天有效的入場券 ─────────────
// ⚠️ ticketType 刻意用 'course'（非 'experience'）——'experience' 在入場關卡（checkin/gates.js）
// 有「持券者當日豁免墜落測驗」的例外規則，是專為攀岩體驗設計；工作坊涵蓋運動按摩/肢體評估等非攀岩
// 項目，不應該一律連動豁免安全門檻。保守起見：此券只免「入場費用」，墜測/waiver 仍走一般關卡。
// 若確認某工作坊本身即為攀岩相關、需要一併豁免墜測，屆時再個案調整。冪等由呼叫端的
// entryTicketIssued 旗標把關，此函式本身不重複檢查。
const issueCourseEntryTicket = async (db, enrollment) => {
  const id = uuidv4();
  const now = new Date();
  const todayTW = taiwanToday();
  await db.collection('singleEntryTickets').doc(id).set({
    id, memberId: enrollment.memberId, memberName: enrollment.memberName,
    gymId: enrollment.gymId, ticketType: 'course',
    validDate: enrollment.date || todayTW, courseEnrollmentId: enrollment.id,
    issuedAt: todayTW, expiresAt: enrollment.date || todayTW,
    amount: 0, paymentMethod: 'free', status: 'active',
    approvalDeadline: null, approvedAt: now, approvedBy: null,
    cancelledAt: null, cancelledBy: null, cancelReason: null,
    transferHistory: [], usedAt: null, usedCheckInId: null,
    soldByStaffId: null, soldByStaffName: '',
    notes: `工作坊入場券：${enrollment.courseName || ''}（${enrollment.date || ''}）`,
    createdAt: now, updatedAt: now,
  });
  return id;
};

// ── 友館隊員價 人工核對（值班/管理員；比照 competitionService 的 verify-partner-gym）────
// approved:true → 清 pending（核對通過、維持折後價）；false → 移除友館價、重算為一般價
// （不動已收款金額，如需追差額由店員另行處理，同競賽端既有設計）。
const verifyCoursePartnerGym = async (enrollmentId, approved, staff) => {
  const db = getDb();
  const ref = db.collection(ENROLLMENT_COLLECTION).doc(enrollmentId);
  const doc = await ref.get();
  if (!doc.exists) throw { code: 'NOT_FOUND', message: '找不到報名' };
  const en = doc.data();
  if (!en.partnerGymApplied) throw { code: 'NO_PARTNER_DISCOUNT', message: '此報名未使用友館價' };
  const now = new Date();
  if (approved) {
    await ref.update({ partnerGymPending: false, partnerGymVerifiedBy: staff?.id || null, partnerGymVerifiedAt: now, updatedAt: now });
    return { registrationFee: en.enrollmentFee };
  }
  const courseDoc = await db.collection(COURSE_COLLECTION).doc(en.courseId).get();
  const course = courseDoc.exists ? courseDoc.data() : {};
  const newFee = course.price || 0;
  await ref.update({
    partnerGymApplied: false, partnerGym: null, partnerGymId: null, partnerGymPending: false,
    partnerGymRejectedBy: staff?.id || null, partnerGymRejectedAt: now,
    enrollmentFee: newFee, firstPayment: newFee, secondPayment: 0,
    needsEntryTicket: course.generalIncludesEntry === true,
    updatedAt: now,
  });
  // 同步 courseRegistrations header 的 fee（雙寫、報名名單「詳細」彈窗讀 header，不讀 enrollment）
  try {
    const { updateRegistrationStatusByCourseMember } = require('./courseRegistrationService');
    await updateRegistrationStatusByCourseMember(db, en.memberId, en.courseId, { fee: newFee, originalFee: course.price || 0 });
  } catch (e) { console.error('[友館價駁回] header 同步失敗（不影響本次駁回）:', e.message); }
  return { registrationFee: newFee };
};

// ── 補課額度重算（不變量，政策 2026-07-17）────────────────────────
// 任一時刻：補課總額(available+used) = min(cap, 目前有效請假數) × makeupPerLeave（預設 1）；cap = enrollment.maxLeavesAllowed ?? rules.maxLeaves。
// 取消請假不再永久吃掉額度：只要有效請假數仍足夠，額度自動補回（先復活 cancelled 券、不夠再新建）；
// 過多只作廢多餘 available（over_limit）、絕不動 used。冪等。
const reconcileMakeupEntitlement = async (db, memberId, courseId, rules = null, enrollment = null) => {
  const cDoc = await db.collection(COURSE_COLLECTION).doc(courseId).get();
  const course = cDoc.exists ? cDoc.data() : {};
  if (!rules) rules = resolveRules(course, await getCategoryOf(db, course.categoryId));

  const enSnap = await db.collection(ENROLLMENT_COLLECTION)
    .where('memberId', '==', memberId).where('courseId', '==', courseId)
    .select('status', 'maxLeavesAllowed').get();
  const enDocs = enSnap.docs.map(d => d.data());
  const activeLeaves = enDocs.filter(e => e.status === 'leave').length;
  const capOverride = enrollment?.maxLeavesAllowed ?? enDocs.find(e => e.maxLeavesAllowed != null)?.maxLeavesAllowed;
  const cap = capOverride ?? rules.maxLeaves;
  const perLeave = Math.max(1, Number(rules.makeupPerLeave) || 1);
  const entitlement = rules.allowMakeup === false ? 0 : Math.min(cap, activeLeaves) * perLeave;

  const mkSnap = await db.collection(MAKEUP_COLLECTION)
    .where('memberId', '==', memberId).where('courseId', '==', courseId).get();
  // 豁免券（休館停課發放 exempt:true）不參與不變量：不計 used/available、不被作廢、不被復活
  const mkDocs = mkSnap.docs.filter(d => d.data().exempt !== true);
  const used = mkDocs.filter(d => d.data().status === 'used').length;
  const availDocs = mkDocs.filter(d => d.data().status === 'available');
  const targetAvailable = Math.max(0, entitlement - used);

  const now = new Date();
  const expiresAt = makeupExpiryDayjs(course, rules).toDate();
  let delta = targetAvailable - availDocs.length;

  if (delta > 0) {
    // 先復活 cancelled 券（leave_cancelled / over_limit），不夠再新建
    for (const r of mkDocs.filter(d => d.data().status === 'cancelled')) {
      if (delta <= 0) break;
      await r.ref.update({ status: 'available', cancelReason: null, usedSessionId: null, usedAt: null, expiresAt, updatedAt: now });
      delta--;
    }
    while (delta > 0) {
      const id = uuidv4();
      await db.collection(MAKEUP_COLLECTION).doc(id).set({
        id, memberId, originalEnrollmentId: enrollment?.id || null,
        courseId, courseName: course.name || '', categoryId: course.categoryId || null,
        gymId: course.gymId || null, tags: course.tags || [],
        status: 'available', expiresAt, usedSessionId: null, usedAt: null,
        source: 'reconcile', createdAt: now, updatedAt: now,
      });
      delta--;
    }
  } else if (delta < 0) {
    // 作廢多餘 available（不動 used）
    for (const r of availDocs.slice(0, -delta)) {
      await r.ref.update({ status: 'cancelled', cancelReason: 'over_limit', updatedAt: now });
    }
  }
  return { entitlement, used, available: targetAvailable, cap, activeLeaves };
};

// ── 館方手動核發補課券（給「政策上不自動發補課券」的課程，如虹瑩進階班）─────
// 這類課程 rules.allowMakeup 明確為 false，reconcileMakeupEntitlement 每次都會把
// 「不變量」算成 0，任何一般 available 券都會被自動作廢——必須用 exempt:true 標記，
// 讓這張券完全跳出不變量重算範圍（比照休館停課/上期請假的豁免券寫法），才不會被
// 「同會員同課程之後任何一次請假觸發的下一次 reconcile」悄悄回收。
// 權限（由呼叫端／路由層先檢查）：管理員（super_admin/gym_manager）不限課程；
// 個別員工可經 staff.makeupOverrideCategoryIds 授權，僅限清單內的班別（categoryId）。
const issueManualMakeupCredit = async (db, { memberId, courseId, issuedBy, issuedByName }) => {
  const cDoc = await db.collection(COURSE_COLLECTION).doc(courseId).get();
  if (!cDoc.exists) throw { code: 'COURSE_NOT_FOUND', message: '查無此課程' };
  const course = cDoc.data();
  const rules = resolveRules(course, await getCategoryOf(db, course.categoryId));
  if (rules.allowMakeup !== false) {
    throw { code: 'NOT_NO_MAKEUP_COURSE', message: '此功能僅限「不自動發補課券」的課程使用，此課程本就會自動核發，請走一般請假流程' };
  }
  const memberDoc = await db.collection('members').doc(memberId).get();
  if (!memberDoc.exists) throw { code: 'MEMBER_NOT_FOUND', message: '查無此會員' };

  const now = new Date();
  const expiresAt = makeupExpiryDayjs(course, rules).toDate();
  const id = uuidv4();
  const right = {
    id, memberId, originalEnrollmentId: null,
    courseId, courseName: course.name || '', categoryId: course.categoryId || null,
    gymId: course.gymId || null, tags: course.tags || [],
    status: 'available', expiresAt, usedSessionId: null, usedAt: null,
    source: 'manual', exempt: true,
    notes: '館方協助安排（此課程政策上請假不自動發補課券，由後台人工核發）',
    issuedBy: issuedBy || null, issuedByName: issuedByName || null,
    createdAt: now, updatedAt: now,
  };
  await db.collection(MAKEUP_COLLECTION).doc(id).set(right);
  return right;
};

// ── 請假 ──────────────────────────────────────────────────────────
const requestLeave = async ({ enrollmentId, memberId, reason }) => {
  const db = getDb();
  const enrollDoc = await db.collection(ENROLLMENT_COLLECTION).doc(enrollmentId).get();
  if (!enrollDoc.exists) throw { code: 'ENROLLMENT_NOT_FOUND' };

  const enrollment = enrollDoc.data();
  if (enrollment.memberId !== memberId) throw { code: 'FORBIDDEN' };
  if (enrollment.status !== 'confirmed') throw { code: 'INVALID_STATUS', message: '此報名狀態無法請假' };
  if (enrollment.isMakeup) throw { code: 'MAKEUP_NO_LEAVE', message: '補課場次不可請假；如無法出席請於上課一天前取消補課' };
  if (enrollment.refundPending) throw { code: 'REFUND_PENDING', message: '此課程退費申請審核中，暫不可請假' };
  if (enrollment.pausePending) throw { code: 'PAUSE_PENDING', message: '此課程暫停申請審核中，暫不可請假' };

  const courseDoc = await db.collection(COURSE_COLLECTION).doc(enrollment.courseId).get();
  const course = courseDoc.exists ? courseDoc.data() : {};
  if (course.type === 'workshop') throw { code: 'WORKSHOP_NO_LEAVE', message: '工作坊活動不提供請假功能' };
  const rules = resolveRules(course, await getCategoryOf(db, course.categoryId));

  // 請假截止：上課前 leaveDeadlineHours 小時（以台灣時間為準）
  const deadlineHours = rules.leaveDeadlineHours;
  if (enrollment.date && enrollment.startTime) {
    const classTime = dayjs(`${enrollment.date}T${enrollment.startTime}:00+08:00`);
    if (classTime.isValid() && dayjs().add(deadlineHours, 'hour').isAfter(classTime)) {
      throw { code: 'LEAVE_DEADLINE_PASSED', message: `需於上課前 ${deadlineHours} 小時提出請假` };
    }
  }

  // 請假次數上限：整期＝班別/梯次規則；插班＝管理員個別填寫的 maxLeavesAllowed（覆蓋預設）
  // 政策（2026-07-17）：超過上限「仍允許請假」，但超限的請假不產生補課資格（補課次數上限不變）
  const maxLeaves = enrollment.maxLeavesAllowed ?? rules.maxLeaves;
  const usedLeaves = await db.collection(ENROLLMENT_COLLECTION)
    .where('memberId', '==', memberId)
    .where('courseId', '==', enrollment.courseId)
    .where('status', '==', 'leave')
    .count().get().then(s => s.data().count);
  const overLimit = usedLeaves >= maxLeaves;

  const now = new Date();

  // 更新報名狀態
  await enrollDoc.ref.update({ status: 'leave', leaveReason: reason || '', leaveAt: now, updatedAt: now });

  // 更新場次人數
  const sessionDoc = await db.collection(SESSION_COLLECTION).doc(enrollment.sessionId).get();
  if (sessionDoc.exists) {
    await sessionDoc.ref.update({
      enrolledCount: Math.max(0, (sessionDoc.data().enrolledCount || 0) - 1),
      updatedAt: now,
    });
  }

  // 補課額度重算（不變量：available+used = min(cap, 有效請假數)；取代原事件式發券，政策 2026-07-17）
  const rec = await reconcileMakeupEntitlement(db, memberId, enrollment.courseId, rules, { ...enrollment, id: enrollmentId });

  // ⚠ 刻意不呼叫候補遞補：單堂請假釋出的是「當堂座位」供安排補課/試上（見上方通知文案），
  // 該會員仍是本課程正取學員、只是這一堂缺席——不是整門課退課，不該把候補者遞補進「僅這一堂」
  // 而在其餘場次仍卡在候補（會造成同一人某些堂 confirmed、某些堂 waitlist 的破碎狀態）。
  // 整門課級的候補遞補只在「整門課退課/取消」時觸發，見 cancelCourseEnrollments → promoteWaitlistForCourse。

  // 此課程/班別明確設定不發補課券（如虹瑩進階班政策）——非超限，是課程本身政策就不核發
  const noMakeupCourse = rules.allowMakeup === false;

  // 通知同館管理員：釋出名額（過渡期補課由櫃檯以舊表單安排，需知道哪堂空出位子）
  await notifyCourseManagers({
    gymId: enrollment.gymId, type: 'course_leave', coach: { courseId: enrollment.courseId, sessionId: enrollment.sessionId },
    title: '課程請假',
    body: `${enrollment.memberName || '學員'} 已請假：${enrollment.courseName || ''} ${enrollment.date} ${enrollment.startTime || ''}` +
      (noMakeupCourse ? '（此課程不提供補課，如需協助請洽管理人員）'
        : overLimit ? '（超過上限，不產生補課資格）' : '，釋出 1 個名額（可安排補課）'),
    referenceId: enrollmentId,
    link: `/staff/courses?course=${enrollment.courseId}`,
  });

  return {
    makeup: null, overLimit, entitlement: rec,
    message: noMakeupCourse ? '請假成功；此課程恕不提供自動補課，如有需要請洽館方協助安排'
      : overLimit ? `請假成功（已達補課上限 ${rec.cap} 次，此次請假不增加補課資格）`
      : (rec.available > 0 ? `請假成功，目前可補課 ${rec.available} 次` : '請假成功'),
  };
};

// ── 取消請假（銷假）────────────────────────────────────────────────
// 條件：該堂課尚未開始、該場次仍有名額（可能已被候補遞補佔滿）。
// 連動：補課資格作廢；若補課資格已用（已報補課且補課那堂未上）→ 補課報名一併取消並釋放名額；
//       補課那堂已上過 → 擋（MAKEUP_TAKEN，不可反悔）。
// ── 課程異動通知（同館 gym_manager＋super_admin；失敗不阻斷主流程）───────
// 薄包裝：實際迴圈/錯誤隔離邏輯收斂在 notificationService.notifyGymManagers（2026-09-12）。
// coach：{courseId, sessionId} 有帶時，同事件也通知該堂帶課教練（員工端通知頁＋Email，見 coachCourseService.notifyCoaches）
const notifyCourseManagers = ({ gymId, type, title, body, referenceId, link, coach }) => {
  if (coach) {
    // 背景執行、永不阻斷主流程（內部已吞例外）
    require('./coachCourseService').notifyCoaches({ gymId, courseId: coach.courseId, sessionId: coach.sessionId, type, title, body, referenceId });
  }
  return notifyGymManagers({ gymId, type, title, body, referenceId, referenceType: 'courseEnrollment', link });
};

const cancelLeave = async ({ enrollmentId, memberId }) => {
  const db = getDb();
  const enrollDoc = await db.collection(ENROLLMENT_COLLECTION).doc(enrollmentId).get();
  if (!enrollDoc.exists) throw { code: 'ENROLLMENT_NOT_FOUND' };
  const enrollment = enrollDoc.data();
  if (enrollment.memberId !== memberId) throw { code: 'FORBIDDEN' };
  if (enrollment.status !== 'leave') throw { code: 'INVALID_STATUS', message: '此報名並非請假狀態' };

  // 課已開始/結束不可銷假（以上課時間為準；無時間則整日視為當日 23:59 前可銷）
  if (enrollment.date) {
    const classTime = dayjs(`${enrollment.date}T${enrollment.startTime || '23:59'}:00+08:00`);
    if (classTime.isValid() && dayjs().isAfter(classTime)) {
      throw { code: 'CLASS_PASSED', message: '該堂課已開始或結束，無法取消請假' };
    }
  }

  // 名額檢查：請假時已自動遞補候補，名額可能被佔滿
  const sessionDoc = await db.collection(SESSION_COLLECTION).doc(enrollment.sessionId).get();
  if (!sessionDoc.exists) throw { code: 'SESSION_NOT_FOUND' };
  const session = sessionDoc.data();
  if ((session.enrolledCount || 0) >= (session.maxStudents || 0)) {
    throw { code: 'SESSION_FULL', message: '該堂名額已滿（可能已由候補遞補、他人補課或試上），無法取消請假' };
  }

  const now = new Date();

  // 【方案 B（政策 2026-07-17）】取消請假「一律不自動取消任何已訂補課」（used 不撤銷、不看券血緣）。
  // 額度預檢：取消後 newEntitlement = min(cap, 有效請假數-1)；若 已訂補課(used) > newEntitlement →
  // 擋下銷假，請會員先自行「取消補課」選擇要放棄哪堂（系統不猜）。補課已上過者 used 永久成立，
  // 請假數不足以支撐時該請假即不可取消（消費已發生、不可反悔）。
  {
    const courseDocQ = await db.collection(COURSE_COLLECTION).doc(enrollment.courseId).get();
    const courseQ = courseDocQ.exists ? courseDocQ.data() : {};
    const rulesQ = resolveRules(courseQ, await getCategoryOf(db, courseQ.categoryId));
    const enSnapQ = await db.collection(ENROLLMENT_COLLECTION)
      .where('memberId', '==', memberId).where('courseId', '==', enrollment.courseId)
      .select('status', 'maxLeavesAllowed').get();
    const enDocsQ = enSnapQ.docs.map(d => d.data());
    const activeLeavesQ = enDocsQ.filter(e => e.status === 'leave').length;
    const capQ = enDocsQ.find(e => e.maxLeavesAllowed != null)?.maxLeavesAllowed ?? rulesQ.maxLeaves;
    const newEntitlement = rulesQ.allowMakeup === false ? 0 : Math.min(capQ, Math.max(0, activeLeavesQ - 1)) * Math.max(1, Number(rulesQ.makeupPerLeave) || 1);
    const mkSnapQ = await db.collection(MAKEUP_COLLECTION)
      .where('memberId', '==', memberId).where('courseId', '==', enrollment.courseId).get();
    const usedDocsQ = mkSnapQ.docs.filter(d => d.data().status === 'used' && d.data().exempt !== true); // 豁免券不佔配額
    const usedQ = usedDocsQ.length;
    if (usedQ > newEntitlement) {
      // 其中若有補課券拿去抵比賽報名（usedCompetitionRegId），提示要先取消該比賽報名（取消後券會歸還）
      const compUsed = usedDocsQ.filter(d => d.data().usedCompetitionRegId).length;
      throw {
        code: 'MAKEUP_OVER_QUOTA',
        message: `已使用 ${usedQ} 張補課券（含補課 ${usedQ - compUsed} 堂、抵比賽報名 ${compUsed} 張）、取消此請假後補課額度只剩 ${newEntitlement} 張，請先取消一堂補課${compUsed ? '，或取消用補課券抵費的比賽報名（券會歸還）' : ''}再取消請假（補課已上過、比賽已舉行則無法取消）`,
      };
    }
  }

  // 還原報名 + 場次人數（保留 leaveReason/leaveAt 供稽核，另記 leaveCancelledAt）
  await enrollDoc.ref.update({ status: 'confirmed', leaveCancelledAt: now, updatedAt: now });
  await sessionDoc.ref.update({ enrolledCount: (session.enrolledCount || 0) + 1, updatedAt: now });

  // 補課額度重算（不變量）
  const courseDoc2 = await db.collection(COURSE_COLLECTION).doc(enrollment.courseId).get();
  const course2 = courseDoc2.exists ? courseDoc2.data() : {};
  const rules2 = resolveRules(course2, await getCategoryOf(db, course2.categoryId));
  const rec = await reconcileMakeupEntitlement(db, memberId, enrollment.courseId, rules2, { ...enrollment, id: enrollmentId });

  await notifyCourseManagers({
    gymId: enrollment.gymId, type: 'course_leave_cancel', coach: { courseId: enrollment.courseId, sessionId: enrollment.sessionId },
    title: '取消請假（銷假）',
    body: `${enrollment.memberName || '學員'} 已取消請假、恢復上課：${enrollment.courseName || ''} ${enrollment.date} ${enrollment.startTime || ''}（名額收回）`,
    referenceId: enrollmentId,
    link: `/staff/courses?course=${enrollment.courseId}`,
  });

  return {
    entitlement: rec,
    message: `已取消請假（目前可補課 ${rec.available} 次；已預約的補課不受影響）`,
  };
};

// ── 取消請假預檢（唯讀，供銷假確認 modal 先顯示名額/額度；與 cancelLeave 三關檢查同步維護）──
const precheckCancelLeave = async ({ enrollmentId, memberId }) => {
  const db = getDb();
  const enrollDoc = await db.collection(ENROLLMENT_COLLECTION).doc(enrollmentId).get();
  if (!enrollDoc.exists) throw { code: 'ENROLLMENT_NOT_FOUND' };
  const enrollment = enrollDoc.data();
  if (enrollment.memberId !== memberId) throw { code: 'FORBIDDEN' };

  const result = { ok: true, blockCode: null, blockMessage: null, session: null, quota: null };
  const block = (code, message) => { if (result.ok) { result.ok = false; result.blockCode = code; result.blockMessage = message; } };

  if (enrollment.status !== 'leave') block('INVALID_STATUS', '此報名並非請假狀態');

  // 關1：課已開始/結束
  if (enrollment.date) {
    const classTime = dayjs(`${enrollment.date}T${enrollment.startTime || '23:59'}:00+08:00`);
    if (classTime.isValid() && dayjs().isAfter(classTime)) block('CLASS_PASSED', '該堂課已開始或結束，無法取消請假');
  }

  // 關2：原堂名額
  const sessionDoc = await db.collection(SESSION_COLLECTION).doc(enrollment.sessionId).get();
  if (sessionDoc.exists) {
    const session = sessionDoc.data();
    const enrolled = session.enrolledCount || 0;
    const max = session.maxStudents || 0;
    result.session = { date: session.date, startTime: session.startTime || null, enrolledCount: enrolled, maxStudents: max, remaining: Math.max(0, max - enrolled) };
    if (enrolled >= max) block('SESSION_FULL', '該堂名額已滿（可能已由候補遞補、他人補課或試上），無法取消請假');
  } else {
    block('SESSION_NOT_FOUND', '找不到該場次');
  }

  // 關3：補課額度（同 cancelLeave 方案 B 預檢）
  const courseDocQ = await db.collection(COURSE_COLLECTION).doc(enrollment.courseId).get();
  const courseQ = courseDocQ.exists ? courseDocQ.data() : {};
  const rulesQ = resolveRules(courseQ, await getCategoryOf(db, courseQ.categoryId));
  const enSnapQ = await db.collection(ENROLLMENT_COLLECTION)
    .where('memberId', '==', memberId).where('courseId', '==', enrollment.courseId)
    .select('status', 'maxLeavesAllowed').get();
  const enDocsQ = enSnapQ.docs.map(d => d.data());
  const activeLeavesQ = enDocsQ.filter(e => e.status === 'leave').length;
  const capQ = enDocsQ.find(e => e.maxLeavesAllowed != null)?.maxLeavesAllowed ?? rulesQ.maxLeaves;
  const newEntitlement = rulesQ.allowMakeup === false ? 0 : Math.min(capQ, Math.max(0, activeLeavesQ - 1)) * Math.max(1, Number(rulesQ.makeupPerLeave) || 1);
  const mkSnapQ = await db.collection(MAKEUP_COLLECTION)
    .where('memberId', '==', memberId).where('courseId', '==', enrollment.courseId).get();
  const usedRights = mkSnapQ.docs.filter(d => d.data().status === 'used' && d.data().exempt !== true); // 豁免券不佔配額
  const usedQ = usedRights.length;
  result.quota = { usedMakeups: usedQ, newEntitlement };
  if (usedQ > newEntitlement) {
    block('MAKEUP_OVER_QUOTA', `已預約 ${usedQ} 堂補課、取消此請假後補課額度只剩 ${newEntitlement} 堂，請先取消一堂補課再取消請假`);
  }

  // 引導版：列出「此課程補課券」對應的已預約補課報名（未上完才可就地取消；已上過 used 永久成立）
  result.bookedMakeups = [];
  if (usedQ > 0) {
    const rightIds = new Set(usedRights.map(d => d.id));
    const mkEnSnap = await db.collection(ENROLLMENT_COLLECTION)
      .where('memberId', '==', memberId).where('isMakeup', '==', true)
      .select('status', 'makeupId', 'courseName', 'date', 'startTime').get();
    const today = taiwanToday();
    result.bookedMakeups = mkEnSnap.docs
      .map(d => ({ id: d.id, ...d.data() }))
      .filter(e => e.status === 'confirmed' && e.makeupId && rightIds.has(e.makeupId))
      .map(e => ({
        enrollmentId: e.id,
        courseName: e.courseName || '',
        date: e.date || null,
        startTime: e.startTime || null,
        canCancel: !!e.date && today < e.date, // 取消補課限上課一天前（與 cancelMakeup 同規則）
      }))
      .sort((a, b) => (a.date || '').localeCompare(b.date || ''));
  }

  return result;
};

// ── 休館停課（員工）：場次取消＋該堂正取自動發「豁免補課券」（不佔請假配額）──
// 補課學員→報名取消+原券還原；試上學員→報名取消（費用/退費由櫃檯另處理，回報 trialAffected）。
// 場次 cancelled → 退費公式自動不計此堂（total/held 皆排除）。
// ── 防止「payEnrollmentId 地雷」：某堂（非補課/試上）場次休館取消時，若剛好是這位會員報名
// header 的 payEnrollmentId（報名建立時通常＝第一堂），改指向另一筆仍有效的場次，避免之後任何
// 依 payEnrollmentId 判斷「整筆報名是否有效」的邏輯（如發票開立），誤讀到這筆被單獨取消的場次
// 狀態當成整筆報名已取消（2026-08-21 真實案例：廖彥澄「小蜘蛛人初級班」颱風休館連動課程發票被
// 誤判自動作廢，見 checkStillValidForInvoice 修正）。查無其他有效場次可頂替（整筆報名已無場次可
// 依附，屬更罕見的邊界情況）則維持原樣不動，不影響取消本身。
// ⚠️ 2026-08-21 補：若這筆已經開過發票（invoices.sourceType='course', refId=被取消的這筆），
// 一併把發票的 refId 同步改成新的 payEnrollmentId——否則發票本身沒問題，但「今日課程學員」清單
// 等處查「這個 refId 開過發票沒」會用新的 payEnrollmentId 去查，找不到已經開過的那張（真實案例：
// 廖彥澄的發票 CD34659095 在此修正前就是這樣憑空「消失」於清單）。
const repointPayEnrollmentIfNeeded = async (db, memberId, courseId, cancelledEnrollmentId) => {
  try {
    const headerSnap = await db.collection('courseRegistrations')
      .where('memberId', '==', memberId).where('courseId', '==', courseId)
      .where('status', 'in', ['confirmed', 'waitlist']).limit(1)
      .select('payEnrollmentId').get();
    if (headerSnap.empty) return;
    const header = headerSnap.docs[0];
    if (header.data().payEnrollmentId !== cancelledEnrollmentId) return;
    const altSnap = await db.collection(ENROLLMENT_COLLECTION)
      .where('memberId', '==', memberId).where('courseId', '==', courseId)
      .where('status', 'in', ['confirmed', 'leave', 'waitlist'])
      .select('isMakeup', 'isTrial').get();
    const alt = altSnap.docs.find(d => d.id !== cancelledEnrollmentId && !d.data().isMakeup && !d.data().isTrial);
    if (!alt) return;
    await header.ref.update({ payEnrollmentId: alt.id, updatedAt: new Date() });
    const invSnap = await db.collection('invoices')
      .where('sourceType', '==', 'course').where('refId', '==', cancelledEnrollmentId).get();
    if (!invSnap.empty) {
      const batch = db.batch();
      invSnap.docs.forEach(d => batch.update(d.ref, { refId: alt.id, updatedAt: new Date() }));
      await batch.commit();
    }
  } catch (e) { console.error('[repointPayEnrollmentIfNeeded]', e.message); }
};

// 休館停課通知信：entries＝Map(memberId → {voucher:'issued'|'restored', expiresAt})；子會員無信箱用家長的。
// 回傳 {sent, skippedNoEmail}；單人失敗只記 log。
const sendClosureEmails = async (db, sessionId, session, course, entries) => {
  const emailService = require('./emailService');
  let sent = 0, skippedNoEmail = 0;
  for (const [mid, { voucher, expiresAt }] of entries) {
    try {
      const mDoc = await db.collection('members').doc(mid).get();
      const m = mDoc.exists ? mDoc.data() : {};
      // 會員 App 首頁提醒（失敗不影響寄信）
      await require('./memberReminderService').upsertClosureReminder({
        sessionId, memberId: mid, parentMemberId: m.isChildAccount ? m.parentMemberId : null,
        memberName: m.name || '', courseName: course.name || session.courseName || '', date: session.date,
        startTime: session.startTime, endTime: session.endTime, voucher,
      }).catch(err => console.error('[休館停課-首頁提醒]', mid, err.message));
      let to = m.email || '';
      if (!to && m.parentMemberId) {
        const pDoc = await db.collection('members').doc(m.parentMemberId).get();
        to = pDoc.exists ? (pDoc.data().email || '') : '';
      }
      if (!to) { skippedNoEmail++; continue; }
      await emailService.sendCourseClosureNotice({
        email: to, memberName: m.name || '', gymId: course.gymId || session.gymId || null,
        courseName: course.name || session.courseName || '', date: session.date,
        startTime: session.startTime, endTime: session.endTime, voucher, expiresAt,
      });
      sent++;
    } catch (err) { console.error('[休館停課-學員通知]', mid, err.message); }
  }
  return { sent, skippedNoEmail };
};

// 補寄已停課場次的通知信（停課當時沒寄的）。預設已寄過就擋（防重複），force 才重寄。
const resendClosureNotices = async ({ sessionId, force }) => {
  const db = getDb();
  const sDoc = await db.collection(SESSION_COLLECTION).doc(sessionId).get();
  if (!sDoc.exists) throw { code: 'SESSION_NOT_FOUND' };
  const session = sDoc.data();
  if (session.status !== 'cancelled') throw { code: 'NOT_CANCELLED', message: '此場次未取消' };
  if (session.closureNoticeSentAt && !force) throw { code: 'ALREADY_NOTIFIED', message: '此場次已寄過停課通知' };
  const cDoc = await db.collection(COURSE_COLLECTION).doc(session.courseId).get();
  const course = cDoc.exists ? cDoc.data() : {};
  const enSnap = await db.collection(ENROLLMENT_COLLECTION).where('sessionId', '==', sessionId).get();
  const entries = new Map();
  for (const d of enSnap.docs) {
    const e = d.data();
    if (e.status !== 'cancelled' || e.cancelReason !== 'closure' || e.isTrial || !e.memberId) continue;
    let rightDoc = null;
    if (e.isMakeup && e.makeupId) rightDoc = await db.collection(MAKEUP_COLLECTION).doc(e.makeupId).get();
    else if (!e.isMakeup) {
      const rs = await db.collection(MAKEUP_COLLECTION).where('originalEnrollmentId', '==', d.id).get();
      rightDoc = rs.docs.find(x => x.data().source === 'closure') || null;
    }
    const expiresAt = rightDoc && rightDoc.exists ? (rightDoc.data().expiresAt?.toDate?.() || null) : null;
    if (!entries.has(e.memberId) || !e.isMakeup) entries.set(e.memberId, { voucher: e.isMakeup ? 'restored' : 'issued', expiresAt });
  }
  const r = await sendClosureEmails(db, sessionId, session, course, entries);
  await sDoc.ref.update({ closureNoticeSentAt: new Date() });
  return { ...r, recipients: entries.size, sessionDate: session.date, courseName: course.name || '' };
};

const closureCancelSession = async ({ sessionId, staffId, staffName, reason }) => {
  const db = getDb();
  const sDoc = await db.collection(SESSION_COLLECTION).doc(sessionId).get();
  if (!sDoc.exists) throw { code: 'SESSION_NOT_FOUND' };
  const session = sDoc.data();
  if (session.status === 'cancelled') throw { code: 'ALREADY_CANCELLED', message: '此場次已取消' };
  const cDoc = await db.collection(COURSE_COLLECTION).doc(session.courseId).get();
  const course = cDoc.exists ? cDoc.data() : {};
  const rules = resolveRules(course, await getCategoryOf(db, course.categoryId));
  const expiresAt = makeupExpiryDayjs(course, rules, session.date).toDate();
  // 每位正取學員發幾張：沿用班別「每次請假發幾張」（青少年進階班一堂 3 小時＝2 張，可補 2 次 1.5 小時課），預設 1
  const perStudent = Math.max(1, Number(rules.makeupPerLeave) || 1);

  const enSnap = await db.collection(ENROLLMENT_COLLECTION).where('sessionId', '==', sessionId)
    .select('status', 'isTrial', 'isMakeup', 'makeupId', 'experienceBookingId', 'memberId').get();
  const now = new Date();
  let issued = 0, makeupRestored = 0, trialAffected = 0;
  const notifyMap = new Map(); // memberId → 'issued' | 'restored'（停課後寄信通知）
  const leaveEntries = []; // 請假狀態的學員：停課後 reconcile 會收回其請假補課券，需補發停課券（見下方）
  for (const d of enSnap.docs) {
    const e = d.data();
    if (!['confirmed', 'leave', 'waitlist'].includes(e.status)) continue;
    if (e.isTrial) {
      // 試上：完整清理（取消預約＋沖銷＋作廢票券＋已繳費列退費待辦＋通知）＋取消報名
      try {
        const experienceService = require('./experienceService');
        await experienceService.handleTrialSessionCancelled(db, e.experienceBookingId, { reason: '休館停課' });
      } catch (err) { console.error('[休館停課-試上清理]', err.message); }
      await d.ref.update({ status: 'cancelled', cancelReason: 'closure', cancelledAt: now, updatedAt: now });
      trialAffected++;
      continue;
    }
    if (e.isMakeup) {
      // 補課學員：取消報名、原補課券還原 available（比照 cancelMakeup）
      await d.ref.update({ status: 'cancelled', cancelReason: 'closure', cancelledAt: now, updatedAt: now });
      if (e.makeupId) {
        const mk = await db.collection(MAKEUP_COLLECTION).doc(e.makeupId).get();
        if (mk.exists && mk.data().status === 'used') {
          await mk.ref.update({ status: 'available', usedSessionId: null, usedAt: null, updatedAt: now });
          makeupRestored++;
        }
      }
      if (e.memberId && !notifyMap.has(e.memberId)) notifyMap.set(e.memberId, 'restored');
      continue;
    }
    if (e.status === 'confirmed') {
      // 正取：報名標休館取消＋發豁免補課券（不佔請假配額、不受上限、reconcile 不收斂）
      await d.ref.update({ status: 'cancelled', cancelReason: 'closure', cancelledAt: now, updatedAt: now });
      for (let n = 0; n < perStudent; n++) {
        const rid = uuidv4();
        await db.collection(MAKEUP_COLLECTION).doc(rid).set({
          id: rid, memberId: e.memberId, originalEnrollmentId: d.id,
          courseId: session.courseId, courseName: course.name || session.courseName || '',
          categoryId: course.categoryId || null, gymId: course.gymId || session.gymId || null, tags: course.tags || [],
          status: 'available', expiresAt, usedSessionId: null, usedAt: null,
          source: 'closure', exempt: true, closureDate: session.date || null,
          createdAt: now, updatedAt: now,
        });
        issued++;
      }
      if (e.memberId) notifyMap.set(e.memberId, 'issued');
    }
    // leave/waitlist：一併標休館取消。請假者的請假補課券會被 reconcile 依剩餘請假數收回（這堂請假隨場次取消而失效），
    // 若不補發停課券，請假者反而什麼都沒有（正取學員卻有）——2026-10-23 曾郁淇案例；補發規則見下方 leaveEntries。
    if (e.status !== 'confirmed') {
      await d.ref.update({ status: 'cancelled', cancelReason: 'closure', cancelledAt: now, updatedAt: now });
      if (e.status === 'leave' && e.memberId) leaveEntries.push({ memberId: e.memberId, enrollmentId: d.id });
    }
    // 這筆場次剛好是這位會員報名 header 的 payEnrollmentId → 頂替到另一筆仍有效的場次（見上方說明）
    await repointPayEnrollmentIfNeeded(db, e.memberId, session.courseId, d.id);
  }
  await sDoc.ref.update({
    status: 'cancelled', cancelReason: reason || '休館停課', closureCancelledBy: staffName || staffId || null,
    cancelledAt: now, updatedAt: now,
  });
  // 同步課程總堂數快取（與新增場次對稱；真正收費不受影響，見 syncCourseSessionCount 註解）
  await syncCourseSessionCount(db, session.courseId, -1, now);
  // 請假者配額重算（該堂請假因場次取消而失效 → 額度收斂）
  const leaveMembers = [...new Set(enSnap.docs.map(d => d.data()).filter(e => e.status === 'leave').map(e => e.memberId))];
  const reconcileResult = new Map();
  for (const mid of leaveMembers) {
    const rec = await reconcileMakeupEntitlement(db, mid, session.courseId).catch(() => null);
    reconcileResult.set(mid, rec);
  }
  // 請假者補發停課券（與正取學員同張數）：若其「已使用」的補課券超過重算後的額度（used > entitlement），代表他已用掉
  // 這堂請假產生的券去補課，不再重複補償；否則（請假券未用／已被收回）補發 perStudent 張。
  for (const { memberId, enrollmentId } of leaveEntries) {
    const rec = reconcileResult.get(memberId);
    if (rec && rec.used > rec.entitlement) continue;
    for (let n = 0; n < perStudent; n++) {
      const rid = uuidv4();
      await db.collection(MAKEUP_COLLECTION).doc(rid).set({
        id: rid, memberId, originalEnrollmentId: enrollmentId,
        courseId: session.courseId, courseName: course.name || session.courseName || '',
        categoryId: course.categoryId || null, gymId: course.gymId || session.gymId || null, tags: course.tags || [],
        status: 'available', expiresAt, usedSessionId: null, usedAt: null,
        source: 'closure', exempt: true, closureDate: session.date || null,
        createdAt: now, updatedAt: now,
      });
      issued++;
    }
    if (!notifyMap.has(memberId)) notifyMap.set(memberId, 'issued');
  }
  // 通知學員：寄 Email；背景執行，失敗只記 log，不影響停課結果
  if (notifyMap.size) {
    const entries = new Map([...notifyMap].map(([mid, voucher]) => [mid, { voucher, expiresAt }]));
    sendClosureEmails(db, sessionId, session, course, entries)
      .then(() => sDoc.ref.update({ closureNoticeSentAt: new Date() }))
      .catch(err => console.error('[休館停課-學員通知]', err.message));
  }
  require('./registrationNotify').notifyMassageChange({ itemName: course.name, action: '休館停課', detail: `${session.date || ''} ${session.startTime || ''}~${session.endTime || ''}` });
  return { issued, makeupRestored, trialAffected, notified: notifyMap.size, sessionDate: session.date, courseName: course.name || '' };
};

// ── 取消補課（會員；上課一天前）────────────────────────────────────
// 補課場次不可退費/暫停/請假，只能取消補課：報名取消＋釋放名額＋補課券還原 available（額度不變）。
const cancelMakeup = async ({ enrollmentId, memberId }) => {
  const db = getDb();
  const enrollDoc = await db.collection(ENROLLMENT_COLLECTION).doc(enrollmentId).get();
  if (!enrollDoc.exists) throw { code: 'ENROLLMENT_NOT_FOUND' };
  const enrollment = enrollDoc.data();
  if (enrollment.memberId !== memberId) throw { code: 'FORBIDDEN' };
  if (enrollment.isMakeup !== true) throw { code: 'NOT_MAKEUP', message: '此報名不是補課場次' };
  if (enrollment.pauseResume) throw { code: 'PAUSE_RESUME_NO_SELF_CANCEL', message: '這是暫停回課排定的堂數，如需調整請洽櫃檯' };
  if (enrollment.status !== 'confirmed') throw { code: 'INVALID_STATUS', message: '此補課報名狀態無法取消' };
  // 一天前：上課日前一天（含）可取消 → 今天需早於上課日
  if (!enrollment.date || taiwanToday() >= enrollment.date) {
    throw { code: 'CANCEL_DEADLINE', message: '需於上課一天前取消補課' };
  }
  const now = new Date();
  await enrollDoc.ref.update({ status: 'cancelled', cancelReason: 'makeup_cancelled', cancelledAt: now, updatedAt: now });
  const sd = await db.collection(SESSION_COLLECTION).doc(enrollment.sessionId).get();
  if (sd.exists) await sd.ref.update({ enrolledCount: Math.max(0, (sd.data().enrolledCount || 0) - 1), updatedAt: now });
  // 補課券還原 available（請假數未變 → 額度不變，不需 reconcile）
  if (enrollment.makeupId) {
    const mk = await db.collection(MAKEUP_COLLECTION).doc(enrollment.makeupId).get();
    if (mk.exists && mk.data().status === 'used') {
      await mk.ref.update({ status: 'available', usedSessionId: null, usedAt: null, updatedAt: now });
    }
  }
  await notifyCourseManagers({
    gymId: enrollment.gymId, type: 'course_makeup_cancel', coach: { courseId: enrollment.courseId, sessionId: enrollment.sessionId },
    title: '取消補課',
    body: `${enrollment.memberName || '學員'} 已取消補課：${enrollment.courseName || ''} ${enrollment.date} ${enrollment.startTime || ''}（釋出 1 個名額）`,
    referenceId: enrollmentId,
    link: `/staff/courses?course=${enrollment.courseId}`,
  });

  return { message: '已取消補課，補課資格已退回，可重新選擇場次' };
};

// ── 工作坊取消報名（會員自助、即時生效，僅限「尚未付款」）─────────────────
// 已付款(paymentStatus:'confirmed')的工作坊報名一律走 course-adjustments 的「申請退費」（依 refundTiers
// 分級比例、需店員審核）——那條路徑才會正確算保證金/開課天數比例退款。此函式只處理「還沒付錢」的情況
// （含免費隊員價但保證金尚未收款確認），故單純釋放名額即可、不涉及任何金流沖銷或退款計算。
const cancelWorkshopEnrollment = async ({ enrollmentId, memberId, reason }) => {
  const db = getDb();
  const enrollDoc = await db.collection(ENROLLMENT_COLLECTION).doc(enrollmentId).get();
  if (!enrollDoc.exists) throw { code: 'ENROLLMENT_NOT_FOUND' };
  const enrollment = enrollDoc.data();
  if (enrollment.memberId !== memberId) throw { code: 'FORBIDDEN' };
  if (enrollment.status !== 'confirmed') throw { code: 'INVALID_STATUS', message: '此報名狀態無法取消（候補請用取消候補）' };
  const courseDoc = await db.collection(COURSE_COLLECTION).doc(enrollment.courseId).get();
  if (!courseDoc.exists || courseDoc.data().type !== 'workshop') {
    throw { code: 'NOT_WORKSHOP', message: '此功能僅限工作坊，週課請使用「申請退費／暫停」' };
  }
  if (enrollment.paymentStatus === 'confirmed') {
    throw { code: 'ALREADY_PAID', message: '已完成付款，請改用「申請退費」' };
  }

  const now = new Date();
  await enrollDoc.ref.update({ status: 'cancelled', cancelReason: reason || 'member_cancel', cancelledAt: now, updatedAt: now });
  const sd = await db.collection(SESSION_COLLECTION).doc(enrollment.sessionId).get();
  if (sd.exists) await sd.ref.update({ enrolledCount: Math.max(0, (sd.data().enrolledCount || 0) - 1), updatedAt: now });

  // 雙寫（Phase 1）：header 狀態同步（查無 header 屬正常，不阻斷）
  try {
    const { updateRegistrationStatusByCourseMember } = require('./courseRegistrationService');
    await updateRegistrationStatusByCourseMember(db, memberId, enrollment.courseId, { status: 'cancelled', cancelledAt: now, cancelReason: reason || 'member_cancel' });
  } catch (e) { console.error('[雙寫] header 取消狀態更新失敗（不影響取消）:', e.message); }

  // 作廢此報名尚未確認的待收款單（避免取消後仍殘留在店員的待收款清單）
  try {
    const trSnap = await db.collection('transferRecords').where('refId', '==', enrollmentId).where('status', '==', 'pending').get();
    const b = db.batch();
    trSnap.docs.forEach(d => b.update(d.ref, { status: 'cancelled', updatedAt: now }));
    if (!trSnap.empty) await b.commit();
  } catch (e) { console.error('取消工作坊報名作廢待收款單失敗:', e.message); }

  // 遞補候補（單一場次，非整門課；工作坊每個場次各自獨立候補）
  try { await promoteWaitlist(enrollment.sessionId); } catch (e) { console.error('promoteWaitlist 失敗（工作坊取消報名）:', e.message); }

  require('./registrationNotify').notifyMassageChange({
    itemName: courseDoc.data().name, memberName: enrollment.memberName, action: '會員取消報名',
    detail: `${enrollment.date || ''} ${enrollment.startTime || ''}~${enrollment.endTime || ''}`.trim(),
  });
  return { message: '已取消報名，名額已釋出' };
};

// ── 自動遞補候補 ──────────────────────────────────────────────────
const promoteWaitlist = async (sessionId) => {
  const db = getDb();
  // 注意：不用 orderBy 以免需要 (sessionId,status,waitlistPosition) 複合索引；改在記憶體排序
  const waitlistSnap = await db.collection(ENROLLMENT_COLLECTION)
    .where('sessionId', '==', sessionId)
    .where('status', '==', 'waitlist')
    .select('waitlistPosition', 'memberName', 'isTrial', 'paymentStatus')
    .get();

  if (waitlistSnap.empty) return null;

  const first = waitlistSnap.docs
    .sort((a, b) => (a.data().waitlistPosition || 0) - (b.data().waitlistPosition || 0))[0];
  await first.ref.update({
    status: 'confirmed',
    waitlistPosition: null,
    promotedAt: new Date(),
    updatedAt: new Date(),
  });

  const sessionDoc = await db.collection(SESSION_COLLECTION).doc(sessionId).get();
  await sessionDoc.ref.update({
    enrolledCount: sessionDoc.data().enrolledCount + 1,
    waitlistCount: Math.max(0, sessionDoc.data().waitlistCount - 1),
    updatedAt: new Date(),
  });

  // 政策（2026-09-09）：試上候補轉正不再給自動取消用的繳費期限——sweepExpiredTrialPayments
  // 已停止排程（見 index.js 同日註解，陳君秀案例：已繳費只是館方沒點確認就被自動取消），
  // 遞補後改一律人工在待收款頁確認/處理，不再倚賴期限自動釋出名額。
  const promoted = first.data();

  // TODO: 發 Email 通知遞補成功
  console.log(`✅ 候補遞補：${promoted.memberName} → confirmed`);
  require('./registrationNotify').notifyMassageChange({ itemName: sessionDoc.data().courseName, memberName: promoted.memberName, action: '候補遞補成功', detail: `${sessionDoc.data().date || ''} ${sessionDoc.data().startTime || ''}`.trim() });
  return promoted;
};

// ── 週課「候補→正取」整門課自動遞補 ─────────────────────────────
// 與 promoteWaitlist（per-session，供試上單堂用）不同：週課候補是「整門課」候補資格
// （enroll-all 一次為候補會員的每個未來場次各建一筆副本、共用同一個 waitlistPosition）。
// 一位候補會員代表對整門課的候補，遞補須讓其「所有未來場次」一次轉正，而非只轉正單一場次
// （否則會出現同一人某些堂 confirmed、某些堂仍 waitlist 的破碎狀態）。
// 觸發時機：有人「整門課退課/取消」釋出名額（見 cancelCourseEnrollments）；
// 單堂請假（requestLeave）釋出的是「當堂座位」供安排補課，不觸發此整門課遞補（見上該處說明）。
const promoteWaitlistForCourse = async (courseId) => {
  const db = getDb();
  const today = taiwanToday();
  const now = new Date();

  const courseDoc = await db.collection(COURSE_COLLECTION).doc(courseId).get();
  if (!courseDoc.exists) return null;
  const course = courseDoc.data();
  const maxStudents = course.maxStudents || Infinity;

  // 課程級容量：以「不重複常態學員數」計（比照 enroll-all 判定準則，補課/試上單堂佔位不算）
  const allSnap = await db.collection(ENROLLMENT_COLLECTION)
    .where('courseId', '==', courseId).where('status', 'in', ['confirmed', 'waitlist'])
    .select('status', 'memberId', 'isMakeup', 'isTrial', 'pauseStatus').get();
  const confirmedMembers = new Set();
  allSnap.forEach(d => {
    const e = d.data();
    if (e.isMakeup || e.isTrial) return;
    if (e.pauseStatus === 'paused') return; // 暫停中不佔名額
    if (e.status === 'confirmed') confirmedMembers.add(e.memberId);
  });
  if (confirmedMembers.size >= maxStudents) return null; // 沒有空位，不遞補

  // 候補文件依日期分過去/未來；過去場次的候補文件視為過期候補（未來已無機會補上），
  // 標記過期並釋出 waitlistCount，避免永久殘留污染日後的候補人數判斷。
  const waitDocs = allSnap.docs.filter(d => d.data().status === 'waitlist').map(d => ({ ref: d.ref, id: d.id, ...d.data() }));
  const future = waitDocs.filter(e => e.date >= today);
  const past = waitDocs.filter(e => e.date < today);
  for (const e of past) {
    await e.ref.update({ status: 'cancelled', cancelReason: 'waitlist_expired', cancelledAt: now, updatedAt: now });
    const sDoc = await db.collection(SESSION_COLLECTION).doc(e.sessionId).get();
    if (sDoc.exists) await sDoc.ref.update({ waitlistCount: Math.max(0, (sDoc.data().waitlistCount || 0) - 1), updatedAt: now });
  }
  if (!future.length) return null;

  // 依 waitlistPosition 選出第一位候補會員（同一人各堂副本理論上位次相同，取最小值防呆）
  const byMember = new Map();
  future.forEach(e => {
    const pos = e.waitlistPosition ?? Infinity;
    if (!byMember.has(e.memberId) || pos < byMember.get(e.memberId)) byMember.set(e.memberId, pos);
  });
  const winnerMemberId = [...byMember.entries()].sort((a, b) => a[1] - b[1])[0][0];
  const winnerDocs = future.filter(e => e.memberId === winnerMemberId).sort((a, b) => (a.date || '').localeCompare(b.date || ''));

  // 費用：比照插班同一套權威算式（單堂價×剩餘場次數；續報/舊生比率折扣＋隊員9折）
  const allSessSnap = await db.collection(SESSION_COLLECTION).where('courseId', '==', courseId).where('status', '==', 'scheduled').get();
  const allSess = allSessSnap.docs.map(d => d.data());
  const completedCount = allSess.filter(s => s.date < today).length;
  const totalCount = allSess.length;
  const alumni = await computeAlumniStatus(db, course, courseId, winnerMemberId);
  const { isActiveTeamMember } = require('./teamMemberService');
  const { getMember } = require('./memberService');
  let isTeam = false;
  try { isTeam = isActiveTeamMember(await getMember(winnerMemberId)); } catch (e) { /* 查無會員視為非隊員 */ }
  const promoteCategory = await getCategoryOf(db, course.categoryId);
  const {
    fee, baseFee, renewalDiscount, renewalDiscountType, renewalRate, teamDiscount, feeCalcNote,
  } = computeWeeklyCourseFee(course, { completedCount, totalCount, alumni, isTeam, categoryGroup: promoteCategory?.group });

  const { FieldValue } = require('firebase-admin').firestore;
  let firstDoc = null;
  for (const [i, d] of winnerDocs.entries()) {
    if (i === 0) firstDoc = d;
    await d.ref.update({
      status: 'confirmed', waitlistPosition: null, promotedAt: now, updatedAt: now,
      enrollmentFee: i === 0 ? fee : 0,
      originalFee: i === 0 ? baseFee : null,
      renewalDiscount: i === 0 && renewalDiscount > 0 ? renewalDiscount : null,
      renewalDiscountType: i === 0 && renewalDiscount > 0 ? renewalDiscountType : null,
      renewalRate: i === 0 && renewalDiscount > 0 ? renewalRate : null,
      teamDiscount: i === 0 && teamDiscount > 0 ? teamDiscount : null,
      feeCalcNote: i === 0 ? (feeCalcNote || null) : null,
      paymentMethod: null,
      paymentStatus: i === 0 ? (fee > 0 ? 'pending' : null) : 'na',
    });
    const sDoc = await db.collection(SESSION_COLLECTION).doc(d.sessionId).get();
    if (sDoc.exists) {
      await sDoc.ref.update({ enrolledCount: FieldValue.increment(1), waitlistCount: FieldValue.increment(-1), updatedAt: now });
    }
  }

  // 營收認列（比照 enroll-all：候補轉正等同一筆新的確定報名，收入在遞補當下認列，與付款方式無關）
  if (fee > 0) {
    try {
      const { recordTransaction } = require('../utils/revenueLedger');
      await recordTransaction(db, {
        gymId: firstDoc.gymId, type: 'course', totalAmount: fee, paymentMethod: null,
        memberId: winnerMemberId, memberName: firstDoc.memberName || '',
        relatedId: courseId,
        notes: `課程候補遞補為正取：${course.name}（整堂課，共${winnerDocs.length}場）`,
        recognitionDate: course.endDate || course.unlimitedPracticeEnd || winnerDocs[winnerDocs.length - 1]?.date || null,
      });
    } catch (e) { console.error('候補遞補營收記帳失敗（不影響遞補）:', e.message); }
  }

  // 雙寫 header（courseRegistrations）
  try {
    const { updateRegistrationStatusByCourseMember } = require('./courseRegistrationService');
    await updateRegistrationStatusByCourseMember(db, winnerMemberId, courseId, {
      status: 'confirmed', promotedAt: now,
      fee, originalFee: baseFee,
      renewalDiscount: renewalDiscount > 0 ? renewalDiscount : null,
      renewalDiscountType: renewalDiscount > 0 ? renewalDiscountType : null,
      renewalRate: renewalDiscount > 0 ? renewalRate : null,
      teamDiscountApplied: teamDiscount > 0,
      teamDiscount: teamDiscount > 0 ? teamDiscount : null,
      feeCalcNote: feeCalcNote || null,
    });
  } catch (e) { console.error('[雙寫] header 遞補狀態更新失敗:', e.message); }

  // 通知同館管理員（會員本人透過 /members/my/alerts 讀 promotedAt 顯示首頁提醒，見 members.js）
  await notifyCourseManagers({
    gymId: firstDoc.gymId, type: 'course_waitlist_promoted',
    title: '候補轉正',
    body: `${firstDoc.memberName || '學員'} 候補已自動遞補為正取：${course.name}，應繳 NT$${fee}（待收款）`,
    referenceId: firstDoc.id,
    link: `/staff/courses?course=${courseId}`,
  });

  console.log(`✅ 整門課候補遞補：${firstDoc.memberName} → confirmed（${course.name}，NT$${fee}）`);
  return { memberId: winnerMemberId, fee, sessionsPromoted: winnerDocs.length };
};

// ── 退費：取消某會員某課程所有有效報名並釋放名額 ──────────────────
// onlyFutureSessions：true 時只取消「今天（含）以後」的場次報名，已過去的場次（已實際上課）維持原狀不動
// ——退費核准（courseAdjustments.js）用這個模式：退費金額本就只算「剩餘未上課堂數」，取消動作應與此一致，
// 不該把已經上過的課回溯標成取消（曾發生：8 堂課已上 7 堂，退費核准後 7 堂全被標 cancelled，
// 場次人數也跟著被錯誤扣減，對應歷史場次名單/出缺席因此顯示錯誤）。其餘呼叫端（如逾期未繳費取消）
// 維持預設 false（全部取消），不受影響。
const cancelCourseEnrollments = async ({ courseId, memberId, reason, onlyFutureSessions = false }) => {
  const db = getDb();
  const now = new Date();
  const today = taiwanToday(); // 台灣日期
  const snap = await db.collection(ENROLLMENT_COLLECTION)
    .where('courseId', '==', courseId)
    .where('memberId', '==', memberId)
    .where('status', 'in', ['confirmed', 'leave', 'waitlist'])
    .select('date', 'status', 'sessionId', 'memberName')
    .get();
  let cancelled = 0;
  const _cancelledDates = [];
  let freedAnyFutureSeat = false;
  for (const d of snap.docs) {
    const e = d.data();
    if (onlyFutureSessions && e.date && e.date < today) continue; // 已過去的場次不動
    const prevStatus = e.status;
    await d.ref.update({ status: 'cancelled', cancelledAt: now, cancelReason: reason || '退費取消', updatedAt: now });
    const sDoc = await db.collection(SESSION_COLLECTION).doc(e.sessionId).get();
    if (sDoc.exists) {
      const sd = sDoc.data();
      if (prevStatus === 'confirmed') {
        // confirmed 占名額 → 釋放（整門課候補遞補於迴圈結束後統一處理一次，見下）
        await sDoc.ref.update({ enrolledCount: Math.max(0, (sd.enrolledCount || 0) - 1), updatedAt: now });
        if ((sd.date || '') >= today) freedAnyFutureSeat = true;
      } else if (prevStatus === 'waitlist') {
        await sDoc.ref.update({ waitlistCount: Math.max(0, (sd.waitlistCount || 0) - 1), updatedAt: now });
      }
      // leave：請假時已釋放名額，這裡不重複扣
    }
    cancelled++;
    if (e.date) _cancelledDates.push(e.date);
  }
  if (cancelled > 0) {
    db.collection(COURSE_COLLECTION).doc(courseId).get().then(cd => {
      if (cd.exists) require('./registrationNotify').notifyMassageChange({ itemName: cd.data().name, memberName: snap.docs[0]?.data().memberName, action: `取消報名／退費（${reason || '退費取消'}）`, detail: `取消 ${cancelled} 筆：${_cancelledDates.sort().join('、')}` });
    }).catch(() => {});
  }
  // 雙寫（Phase 1）：連動更新對應 header 狀態（查無 header 屬正常，雙寫剛起步時舊報名尚無對應 header）
  try {
    const { updateRegistrationStatusByCourseMember } = require('./courseRegistrationService');
    await updateRegistrationStatusByCourseMember(db, memberId, courseId, { status: 'cancelled', cancelledAt: now, cancelReason: reason || '退費取消' });
  } catch (e) { console.error('[雙寫] header 取消狀態更新失敗（不影響取消）:', e.message); }
  // 整門課退課釋出名額 → 候補遞補第一位（一次處理全部未來場次，避免同一人分堂被拆成破碎狀態；
  // 內部會再次確認課程級容量，freedAnyFutureSeat 只是快速判斷是否值得呼叫，非必要條件）
  if (freedAnyFutureSeat) {
    try { await promoteWaitlistForCourse(courseId); } catch (err) { console.error('promoteWaitlistForCourse 失敗', err.message); }
  }
  return cancelled;
};

// ── 逾期未付款自動取消（每日排程）────────────────────────────────
// 掃 paymentDeadline 已過、仍未確認收款（含被退回未補正）的課程轉帳報名 → 取消整門課、
// 釋放名額並遞補候補（走 cancelCourseEnrollments）、作廢該報名未確認的轉帳單、記 cancelReason:'payment_expired'、
// 沖銷報名當下已記帳的營收（enroll-all 是 accrual 制、報名時就記帳，取消若不沖銷會虛增未來營收）。
// 冪等：cancelCourseEnrollments 只動 active 狀態；已取消者被 status 過濾掉、不重複處理；
// 沖銷交易另以 relatedId===e.id 檢查是否已存在，避免排程重跑/單筆重試造成重複沖銷。
const sweepExpiredCoursePayments = async () => {
  const db = getDb();
  const now = new Date();
  // paymentDeadline 只掛在主報名(idx0)——與 enrollmentFee 同一筆，故 e.enrollmentFee 即為當初記帳金額。
  const snap = await db.collection(ENROLLMENT_COLLECTION).where('paymentDeadline', '<', now)
    .select('paymentDeadline', 'paymentConfirmed', 'status', 'courseId', 'memberId', 'enrollmentFee', 'gymId').get();
  const expired = snap.docs.map(d => ({ id: d.id, ...d.data() }))
    .filter(e => e.paymentDeadline && e.paymentConfirmed !== true && e.status !== 'cancelled');

  let cancelledGroups = 0, cancelledEnrollments = 0, voidedTransfers = 0, reversedRevenue = 0;
  const seen = new Set(); // 以 (courseId, memberId) 去重，避免同群組重複處理
  for (const e of expired) {
    const key = `${e.courseId}__${e.memberId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    try {
      const n = await cancelCourseEnrollments({ courseId: e.courseId, memberId: e.memberId, reason: 'payment_expired' });
      cancelledEnrollments += n; cancelledGroups++;
      // 作廢該報名（主報名 id === transferRecords.refId）尚未確認的轉帳單，別留孤兒單
      const trSnap = await db.collection('transferRecords').where('refId', '==', e.id).get();
      for (const td of trSnap.docs) {
        if (['pending', 'rejected'].includes(td.data().status)) {
          await td.ref.update({ status: 'expired', expiredAt: now, updatedAt: now });
          voidedTransfers++;
        }
      }
      // 沖銷報名時已記帳的營收（enrollmentFee>0 才有；冪等：查是否已沖銷過同一筆）
      if (e.enrollmentFee > 0) {
        try {
          const alreadyReversed = await db.collection('transactions')
            .where('relatedId', '==', e.courseId).where('memberId', '==', e.memberId)
            .where('type', '==', 'course_refund').where('notes', '==', `課程逾期未付款自動取消・沖銷 ${e.id}`).limit(1).get();
          if (alreadyReversed.empty) {
            let recognitionDate = null;
            try {
              const cd = await db.collection(COURSE_COLLECTION).doc(e.courseId).get();
              if (cd.exists) { const c = cd.data(); recognitionDate = c.endDate || c.unlimitedPracticeEnd || null; }
            } catch (err) {}
            const { recordTransaction } = require('../utils/revenueLedger');
            await recordTransaction(db, {
              gymId: e.gymId || null,
              type: 'course_refund',
              totalAmount: -Math.abs(e.enrollmentFee),
              paymentMethod: 'refund',
              memberId: e.memberId,
              memberName: e.memberName || '',
              relatedId: e.courseId,
              notes: `課程逾期未付款自動取消・沖銷 ${e.id}`,
              staffId: null,
              staffName: '系統自動（逾期未付款）',
              recognitionDate,
            });
            reversedRevenue += e.enrollmentFee;
          }
        } catch (err) { console.error('sweepExpiredCoursePayments 沖銷記帳失敗', e.id, err.message); }
      }
    } catch (err) { console.error('sweepExpiredCoursePayments 單筆失敗', e.id, err.message); }
  }
  if (cancelledGroups) console.log(`[課程逾期未付款] 取消 ${cancelledGroups} 門課報名（${cancelledEnrollments} 堂）、作廢 ${voidedTransfers} 筆轉帳單、沖銷營收 NT$${reversedRevenue}`);
  return { cancelledGroups, cancelledEnrollments, voidedTransfers, reversedRevenue };
};

// ── 補課報名 ──────────────────────────────────────────────────────
// 補課「目標梯次須首堂已正式開始」的限制，哪些場館**不適用**（有開課就開放補課）。
// 2026-11-01 使用者要求：新竹館課程只要有開課（已建立且有場次）就開放補課，不用等第一堂正式上課；士林館維持原規定。
const MAKEUP_OPEN_BEFORE_START_GYMS = ['gym-hsinchu'];
const isMakeupOpenBeforeStart = (gymId) => MAKEUP_OPEN_BEFORE_START_GYMS.includes(gymId);

const enrollMakeup = async ({ makeupId, memberId, targetSessionId }) => {
  const db = getDb();
  let makeupDoc = await db.collection(MAKEUP_COLLECTION).doc(makeupId).get();
  if (!makeupDoc.exists) throw { code: 'MAKEUP_NOT_FOUND' };

  let makeup = makeupDoc.data();
  if (makeup.memberId !== memberId) throw { code: 'FORBIDDEN' };
  if (makeup.redemptionType === 'cash_credit') throw { code: 'CASH_CREDIT_NOT_BOOKABLE', message: '此為現金折抵資格（非到課補課），請洽櫃檯處理折抵' };

  // 後端權威：停課補課券（source:'closure'）優先消耗——即使前端傳的是配額券，
  // 只要同課程還有可用停課券就改用它（配額券受不變量管、留著彈性較大；停課券為場館欠課、先清）。
  if (makeup.source !== 'closure') {
    const altSnap = await db.collection(MAKEUP_COLLECTION)
      .where('memberId', '==', memberId).where('courseId', '==', makeup.courseId).get();
    const closureAvail = altSnap.docs
      .filter(d => { const r = d.data(); return r.source === 'closure' && r.status === 'available' && !(r.expiresAt?.toDate && dayjs().isAfter(dayjs(r.expiresAt.toDate()))); })
      .sort((a, b) => (a.data().expiresAt?.toDate?.()?.getTime() || 0) - (b.data().expiresAt?.toDate?.()?.getTime() || 0))[0];
    if (closureAvail) { makeupDoc = closureAvail; makeup = closureAvail.data(); makeupId = closureAvail.id; }
  }

  if (makeup.status !== 'available') throw { code: 'MAKEUP_USED', message: '補課資格已使用' };
  if (dayjs().isAfter(dayjs(makeup.expiresAt.toDate()))) {
    throw { code: 'MAKEUP_EXPIRED', message: '補課資格已過期' };
  }

  // 退費審核中（原課程有 pending 退費申請）→ 凍結此課程衍生的補課資格（退回後恢復可用）
  if (makeup.courseId) {
    const reqSnap = await db.collection('courseAdjustmentRequests')
      .where('courseId', '==', makeup.courseId).where('memberId', '==', memberId).get();
    if (reqSnap.docs.some(d => { const r = d.data(); return r.type === 'refund' && r.status === 'pending'; })) {
      throw { code: 'REFUND_PENDING', message: '此課程退費申請審核中，暫不可使用補課資格' };
    }
  }

  const sessionDoc = await db.collection(SESSION_COLLECTION).doc(targetSessionId).get();
  if (!sessionDoc.exists) throw { code: 'SESSION_NOT_FOUND' };
  const session = sessionDoc.data();

  // 單堂關閉補課名額（區別於課程層級的 makeupTarget，見 updateSession 註解）——2026-09-21
  if (session.makeupClosed === true) {
    throw { code: 'MAKEUP_SESSION_CLOSED', message: '此場次已關閉補課名額，請改選其他梯次或日期' };
  }

  // 跨期補課（非會員名單，另存 crossCohortMakeups，不進 enrolledCount）也佔實體名額 → 計入容量判斷
  const _xmSnap = await db.collection('crossCohortMakeups').where('targetSessionId', '==', targetSessionId).get();
  const _crossBooked = _xmSnap.docs.filter(d => d.data().status === 'booked').length;
  if ((session.enrolledCount || 0) + _crossBooked >= session.maxStudents) {
    throw { code: 'SESSION_FULL', message: '此場次已額滿' };
  }

  // 後端權威：不可補回自己請假的課程（同 courseId；整期報名每堂本有名額，前端選單亦排除）
  if (makeup.courseId && session.courseId === makeup.courseId) {
    throw { code: 'SAME_COURSE', message: '不可補課至原課程，請選同班別其他梯次或同補課類型的課程' };
  }
  // 後端權威：目標場次已有有效報名 → 擋（避免同一人同場次雙重佔位、人數灌水）
  const dupSnap = await db.collection(ENROLLMENT_COLLECTION)
    .where('sessionId', '==', targetSessionId)
    .where('memberId', '==', memberId).select('status').get();
  if (dupSnap.docs.some(d => ['confirmed', 'leave', 'waitlist'].includes(d.data().status))) {
    throw { code: 'ALREADY_IN_SESSION', message: '你已在此場次名單中，無需補課' };
  }

  // 驗證同「補課群組」同館（班別可設 makeupGroup 讓多班別互補，如小蜘蛛人入門+進階；未設＝各班別自成一組）
  const originalCourseDoc = await db.collection(COURSE_COLLECTION).doc(makeup.courseId).get();
  const targetCourseDoc = await db.collection(COURSE_COLLECTION).doc(session.courseId).get();
  if (originalCourseDoc.exists && targetCourseDoc.exists) {
    const origCourse = originalCourseDoc.data();
    const targetCourse = targetCourseDoc.data();
    if (origCourse.categoryId) {
      const [origCat, targetCat] = await Promise.all([
        getCategoryOf(db, origCourse.categoryId), getCategoryOf(db, targetCourse.categoryId),
      ]);
      const sameCategory = targetCourse.categoryId === origCourse.categoryId;
      // 補課類型（單向）：來源班別的「可補課去類型」(makeupTypeIds) 含目標班別的「本班別類型」(makeupSelfType) 才放行。
      // 例：青少年掛「入門班」類型 → 可補入門班；入門班未掛「青少年班」類型 → 不能補青少年（單向）。
      const origDestTypes = origCat?.makeupTypeIds || [];        // 來源班可補課去的類型
      const targetSelfType = targetCat?.makeupSelfType || null;  // 目標班本身的類型
      const directedOk = !!targetSelfType && origDestTypes.includes(targetSelfType);
      if (!sameCategory && !directedOk) {
        throw { code: 'DIFFERENT_CATEGORY', message: '補課只能選擇相同班別、或本班別可補課去的類型的課程' };
      }
    }
    const origGym = makeup.gymId || origCourse.gymId;
    const targetGym = session.gymId || targetCourse.gymId;
    if (origGym && targetGym && origGym !== targetGym) {
      throw { code: 'DIFFERENT_GYM', message: '補課只能在同一場館進行' };
    }
    // 目標梯次「可作為補課場次」——週課一律開放（2026-08 起簡化）；非週課仍走 makeupTarget 開關
    const tRegSnap = await db.collection(ENROLLMENT_COLLECTION)
      .where('courseId', '==', session.courseId).where('status', '==', 'confirmed')
      .select('isMakeup', 'isTrial', 'memberId').get();
    const tReg = new Set(); tRegSnap.docs.forEach(x => { const e = x.data(); if (!e.isMakeup && !e.isTrial) tReg.add(e.memberId); });
    if (!isTargetOpen(targetCourse.makeupTarget, tReg.size, targetCourse.type)) {
      throw { code: 'MAKEUP_TARGET_CLOSED', message: '此梯次目前未開放作為補課場次，請改選其他梯次' };
    }
    // 目標梯次「第一堂課已正式開始」才開放補課申請（2026-08-13 拍板）：避免補課提前佔用尚未
    // 開課梯次的名額、排擠該梯次正在進行中的正式報名。用該梯次首堂真實日期（unlimitedPracticeStart，
    // 首次產生場次時寫入，見 createWeeklySessions）判斷；缺此欄位（極舊/手動建立的課程）才退回
    // startDate，兩者皆無則不擋（放行，避免因資料缺漏誤傷合法申請）。同班別補課因來源梯次本身
    // 已開課過（否則不會有請假紀錄），天然不受此限。
    const targetFirstDate = targetCourse.unlimitedPracticeStart || targetCourse.startDate || null;
    if (targetFirstDate && taiwanToday() < targetFirstDate && !isMakeupOpenBeforeStart(session.gymId || targetCourse.gymId)) {
      throw { code: 'TARGET_NOT_STARTED', message: `此梯次尚未開課（首堂 ${targetFirstDate}），須等第一堂課正式開始後才開放補課申請，避免佔用正式報名名額` };
    }
  }

  const now = new Date();

  // 建立補課報名（memberName 權威補齊——報表/名單顯示用，缺了會 fallback 成 memberId）
  const _mDoc = await db.collection('members').doc(memberId).get();
  const _mName = _mDoc.exists ? (_mDoc.data().name || '') : '';
  const enrollmentId = uuidv4();
  await db.collection(ENROLLMENT_COLLECTION).doc(enrollmentId).set({
    id: enrollmentId,
    memberId,
    memberName: _mName,
    sessionId: targetSessionId,
    courseId: session.courseId,
    courseName: session.courseName,
    gymId: session.gymId,
    date: session.date,
    startTime: session.startTime,
    endTime: session.endTime,
    status: 'confirmed',
    isMakeup: true,
    makeupId,
    gymAccessStart: session.date,
    gymAccessEnd: dayjs(session.date).add(1, 'day').format('YYYY-MM-DD'),
    enrolledBy: memberId,
    enrolledAt: now,
    createdAt: now,
    updatedAt: now,
  });

  // 更新場次人數
  await sessionDoc.ref.update({ enrolledCount: session.enrolledCount + 1, updatedAt: now });

  // 標記補課資格已使用
  await makeupDoc.ref.update({ status: 'used', usedSessionId: targetSessionId, usedAt: now, updatedAt: now });

  await notifyCourseManagers({
    gymId: session.gymId, type: 'course_makeup_booked', coach: { courseId: session.courseId, sessionId: targetSessionId },
    title: '補課預約',
    body: `${_mName || '學員'} 已預約補課：${session.courseName || ''} ${session.date} ${session.startTime || ''}（佔 1 個名額）`,
    referenceId: enrollmentId,
    link: `/staff/courses?course=${session.courseId}`,
  });

  return { message: '補課報名成功' };
};

// ── 出席簽到 ──────────────────────────────────────────────────────
const markAttendance = async ({ sessionId, memberId, staffId, status = 'present' }) => {
  const db = getDb();
  const existing = await db.collection(ATTENDANCE_COLLECTION)
    .where('sessionId', '==', sessionId)
    .where('memberId', '==', memberId)
    .limit(1).get();

  const now = new Date();
  const data = { sessionId, memberId, status, markedBy: staffId, markedAt: now, updatedAt: now };

  if (!existing.empty) {
    await existing.docs[0].ref.update(data);
  } else {
    await db.collection(ATTENDANCE_COLLECTION).doc(uuidv4()).set({ ...data, createdAt: now });
  }

  return { status, message: `出席狀態已更新：${status}` };
};

// ── 入場連動：今日有已報名場次 → 自動標記出席（present）────────────────
// 由入場落點（confirmCheckIn / /checkin/phone）於建立 checkIns 後呼叫。
// 判斷基準是「今天有已報名場次」，與 entryType 無關（課程學員也可能用定期票/VIP 入場）。
// ⚠ 全程 try/catch、永不 throw——任何失敗都不可阻斷入場（只 console.error）。
// ⚠ 已有出席紀錄（員工已標 present/absent/late）不覆蓋。
const markTodayCourseAttendanceOnEntry = async ({ memberId, gymId, staffId }) => {
  try {
    const db = getDb();
    const today = taiwanToday();

    // 1. 該會員 confirmed 且未暫停的報名 → 取課程 id 集合
    // ⚠️ .select() 只取判斷用兩欄——此函式「每一次入場」都會被呼叫（confirmCheckIn + /checkin/phone），
    // 原本全文件抓（含簽名圖 base64，平均 77KB/筆）＝課程學員一次入場拉回 0.5~3MB，是 2026-08-27
    // 用量回查時找到的最大殘餘 egress 熱點。
    const enrollSnap = await db.collection(ENROLLMENT_COLLECTION)
      .where('memberId', '==', memberId)
      .where('status', '==', 'confirmed')
      .select('courseId', 'pauseStatus')
      .get();
    const courseIds = [...new Set(
      enrollSnap.docs.map(d => d.data())
        .filter(e => e.pauseStatus !== 'paused')  // 暫停中不算
        .map(e => e.courseId).filter(Boolean)
    )];
    if (courseIds.length === 0) return { marked: 0 };

    let marked = 0;
    for (const courseId of courseIds) {
      // 2. 課程須屬入場館別（避免跨館誤記）
      const courseDoc = await db.collection(COURSE_COLLECTION).doc(courseId).get();
      if (!courseDoc.exists) continue;
      if (gymId && courseDoc.data().gymId !== gymId) continue;

      // 3. 今日場次（date===台灣今天；跳過已取消場次）
      const sessSnap = await db.collection(SESSION_COLLECTION)
        .where('courseId', '==', courseId)
        .where('date', '==', today)
        .get();
      for (const s of sessSnap.docs) {
        if (s.data().status === 'cancelled') continue;
        const sessionId = s.id;
        // 4. 尚無出席紀錄才標 present（不覆蓋員工已標的）
        const exist = await db.collection(ATTENDANCE_COLLECTION)
          .where('sessionId', '==', sessionId)
          .where('memberId', '==', memberId)
          .limit(1).get();
        if (!exist.empty) continue;
        await markAttendance({ sessionId, memberId, staffId, status: 'present' });
        marked++;
      }
    }
    return { marked };
  } catch (err) {
    console.error('markTodayCourseAttendanceOnEntry 失敗（不阻斷入場）:', err.message);
    return { marked: 0, error: err.message };
  }
};

// ── 查詢場次學員名單 ──────────────────────────────────────────────
// 投影欄位：已逐一核對唯一消費者（員工端 CoursesPage.jsx 場次名單）實際讀取的欄位。
// ⚠️ 排除的正是 courseEnrollments 文件裡的 portraitSignature/guardianSignature 兩張簽名圖
// base64——2026-08-19 修 courseEnrollments egress 時本已發現這兩張圖平均 77KB/最大 180KB，
// 當時評估此函式「單次呼叫量天生受場次人數上限」風險較低而跳過；2026-08-23 重新用真實資料
// 測量才發現「idx0-only 簽名」的 2026-08-11 修復只擋住新資料、沒回填舊資料——全庫 458 個場次
// 裡有 222 個(48%)仍把簽名複製到每一堂場次文件（非僅第一堂），最大單一場次的原始 payload
// 高達 1MB（7人），實測投影後降到 1.8KB（-99.8%）。courseId 為內部查 courseRegistrations
// header fallback 用（enrollGender/enrollAge/enrollNote/healthNote/referralSource 非第一堂
// 場次會是 null），非畫面直接顯示，勿漏。
const SESSION_ROSTER_FIELDS = [
  'memberId', 'memberName', 'courseId', 'status', 'isMakeup', 'pauseStatus',
  'enrollGender', 'enrollAge', 'enrollNote', 'healthNote', 'referralSource',
  'paymentStatus', 'leaveReason',
  // 免登入公開報名（guest_ 開頭假 memberId，members 集合查無此人）：電話存在報名當下填的
  // contactPhone，每堂場次副本皆有（非 idx0-only）——供下方電話補齊 fallback 用
  // （2026-09-03 查獲：公開報名學員名單缺電話）。
  'contactPhone', 'isGuest',
];
const getSessionRoster = async (sessionId) => {
  const db = getDb();
  const snap = await db.collection(ENROLLMENT_COLLECTION)
    .where('sessionId', '==', sessionId)
    .where('status', 'in', ['confirmed', 'waitlist', 'leave'])
    .orderBy('enrolledAt', 'asc')
    .select(...SESSION_ROSTER_FIELDS)
    .get();

  const attendanceSnap = await db.collection(ATTENDANCE_COLLECTION)
    .where('sessionId', '==', sessionId).get();

  const attendanceMap = {};
  attendanceSnap.docs.forEach(d => { attendanceMap[d.data().memberId] = d.data().status; });

  // 補上會員姓名/電話，方便工作人員端直接顯示完整名單，不需要再額外查會員資料
  // 批次 db.getAll() 取代逐筆 await getMember()（原為 N 次序列查詢，名單越大越慢，
  // 2026-08-18 查獲——改批次後同樣資料一次網路往返取得，不逐筆等待）
  // 暫停中的學員（courseAdjustments 暫停核准）不列入場次名單（名額已釋放）
  const roster = snap.docs.map(d => ({ id: d.id, ...d.data() })).filter(r => r.pauseStatus !== 'paused');
  const memberIds = [...new Set(roster.map(r => r.memberId).filter(Boolean))];
  const memberInfoMap = {};
  for (let i = 0; i < memberIds.length; i += 30) {
    const batch = memberIds.slice(i, i + 30);
    const refs = batch.map(mid => db.collection('members').doc(mid));
    const docs = await db.getAll(...refs);
    docs.forEach((doc, idx) => {
      const mid = batch[idx];
      // guest_ 開頭是免登入公開報名的假 memberId（查無 members 文件屬正常，非資料異常）——
      // 姓名/電話留空，讓下方 || r.memberName / r.contactPhone 的 fallback 生效；
      // 真的查無會員（非 guest_ 開頭）才顯示「會員資料異常」提醒（2026-09-03 查獲：
      // 公開報名學員在名單被誤標成資料異常，姓名甚至被蓋過原本正確的 r.memberName）。
      const isGuestId = mid.startsWith('guest_');
      memberInfoMap[mid] = doc.exists ? { name: doc.data().name, phone: doc.data().phone }
        : (isGuestId ? { name: '', phone: '' } : { name: '（會員資料異常）', phone: '' });
    });
  }

  // 報名層級欄位（enrollGender/enrollAge/enrollNote/healthNote/referralSource）header fallback：
  // 這幾個欄位只寫在該會員這門課的「第一堂」場次文件（idx===0，見 enroll-all/claimPendingCourseEnrollment），
  // 查看的若不是第一堂，slot 本身會是 null，要靠 courseRegistrations header 補回同一筆值。
  const courseId = roster[0]?.courseId;
  const headerMap = {};
  if (courseId && memberIds.length) {
    for (let i = 0; i < memberIds.length; i += 30) {
      const batch = memberIds.slice(i, i + 30);
      // ⚠️ .select()：courseRegistrations header 也內嵌兩張簽名圖（createRegistrationHeader 有收），
      // 名單只需要 5 個報名層級 fallback 欄位（2026-08-27 用量回查補投影）
      const hSnap = await db.collection('courseRegistrations')
        .where('courseId', '==', courseId).where('memberId', 'in', batch)
        .select('memberId', 'enrollGender', 'enrollAge', 'enrollNote', 'healthNote', 'referralSource')
        .get();
      hSnap.forEach(hd => { headerMap[hd.data().memberId] = hd.data(); });
    }
  }

  const result = roster.map(r => {
    const header = headerMap[r.memberId] || {};
    return {
      ...r,
      memberName: memberInfoMap[r.memberId]?.name || r.memberName || '',
      memberPhone: memberInfoMap[r.memberId]?.phone || r.contactPhone || '',
      attendanceStatus: attendanceMap[r.memberId] || 'pending',
      enrollGender: r.enrollGender || header.enrollGender || null,
      enrollAge: r.enrollAge ?? header.enrollAge ?? null,
      enrollNote: r.enrollNote || header.enrollNote || null,
      healthNote: r.healthNote || header.healthNote || null,
      referralSource: r.referralSource || header.referralSource || null,
    };
  });
  // 跨期補課（上一梯/密集班學員補到此場次，非會員名單）→ 名單附註記列
  try {
    const xm = await db.collection('crossCohortMakeups')
      .where('targetSessionId', '==', sessionId).get();
    xm.docs.map(d => ({ id: d.id, ...d.data() })).filter(x => x.status !== 'cancelled').forEach(x => {
      result.push({
        id: 'xm_' + x.id, memberId: null, memberName: x.name, memberPhone: '',
        status: 'confirmed', isMakeup: true, isCrossMakeup: true,
        crossNote: x.note || '', attendanceStatus: x.status === 'done' ? 'present' : 'pending',
      });
    });
  } catch (e) {}
  return result;
};

// ── 查詢課程列表 ──────────────────────────────────────────────────
// ── 課程狀態標籤（報名中/即將開始/進行中/已滿/已結束/已取消）──────
// 可作為試上/補課場次（開關 mode）：'off'=強制不開放｜'on'=強制開放｜'auto'/未設=常態報名達 2 人自動開放。
// 試上、補課為「兩個獨立開關」（trialTarget / makeupTarget）。regularCount＝常態報名不重複人數（不含試上/補課）。
// 週課預設一律開放（2026-08 起簡化，不再受「常態報名達 2 人」門檻限制），
// 但仍尊重明確設為 'off' 的特殊情況（如密集班刻意不開放作補課）。
// courseType 未帶入時沿用舊開關邏輯（供未遷移的呼叫端相容）。
const isTargetOpen = (mode, regularCount, courseType) => {
  if (courseType === 'weekly') return mode !== 'off';
  if (mode === 'off') return false;
  if (mode === 'on') return true;
  return (regularCount || 0) >= 2;
};

// 批次取出多個 categoryId 對應的 alumniGroup（舊生資格互通標籤）；未設定者為 null。
const getAlumniGroupMap = async (db, categoryIds) => {
  const ids = [...new Set((categoryIds || []).filter(Boolean))];
  const map = {};
  for (let i = 0; i < ids.length; i += 20) {
    const refs = ids.slice(i, i + 20).map(id => db.collection(CATEGORY_COLLECTION).doc(id));
    (await db.getAll(...refs)).forEach(doc => { if (doc.exists) map[doc.id] = doc.data().alumniGroup || null; });
  }
  return map;
};

// 判斷兩個班別是否視為「同一舊生範疇」：完全同一 categoryId，或雙方都設了同一個 alumniGroup
// （雙向對稱標籤——如小蜘蛛人/青少年/成人共用同一 alumniGroup，任一旁舊生互通其他班別）。
const sameAlumniScope = (catA, catB, groupMap) => {
  if (!catA || !catB) return false;
  if (catA === catB) return true;
  const ga = groupMap[catA], gb = groupMap[catB];
  return !!ga && ga === gb;
};

// ── 舊生/續報狀態（後端權威）──────────────────────────────────────
// isAlumni＝同班別（或同 alumniGroup 互通班別）任一梯次曾有效報名（confirmed/leave，排除試上/補課）；
// isFullTermRenewal＝其中有「前一期(結束<開課前60天內)整期(堂數達 totalSessions)」報名。
// ⚠ 與 courses.js handleEnrollAll 共用同一份（皆呼叫此函式，勿另外複製一份判定邏輯）。
const computeAlumniStatus = async (db, course, courseId, memberId) => {
  const today = taiwanToday();
  const alumni = { isAlumni: false, isFullTermRenewal: false };
  const need = course.fullTermRenewalDiscountEnabled || course.alumniDiscountEnabled || !!course.enrollOpenDate;
  if (!need || !memberId) return alumni;
  // ⚠️ .select() 排除內嵌簽名圖等大欄位——此函式讀「會員全部歷史報名」(/quote 端點常被會員瀏覽課程時觸發)，
  // 見 getCourses/getSessions 同型註解（2026-08-18/19 查獲流量異常，courseEnrollments 全文件抓取為主因）。
  const myEn = await db.collection(ENROLLMENT_COLLECTION).where('memberId', '==', memberId)
    .select('courseId', 'isTrial', 'isMakeup', 'status', 'pauseStatus').get();
  const byCourse = {};
  myEn.docs.forEach(d => {
    const e = d.data();
    if (e.isTrial || e.isMakeup) return;
    if (!e.courseId || e.courseId === courseId) return;
    const b = byCourse[e.courseId] || (byCourse[e.courseId] = { active: 0, total: 0, paused: 0 });
    b.total += 1;
    if (e.pauseStatus === 'paused') b.paused += 1; // 暫停過的課：仍算舊生，但不算「整期續報」
    if (['confirmed', 'leave'].includes(e.status)) b.active += 1;
  });
  const otherIds = Object.keys(byCourse).filter(cid2 => byCourse[cid2].active > 0);
  const prevTermCutoff = dayjs(course.startDate || today).subtract(60, 'day').format('YYYY-MM-DD');

  const otherCourseCats = {}; // courseId -> 課程文件
  for (let i = 0; i < otherIds.length; i += 20) {
    const refs = otherIds.slice(i, i + 20).map(id => db.collection(COURSE_COLLECTION).doc(id));
    (await db.getAll(...refs)).forEach(doc => { if (doc.exists) otherCourseCats[doc.id] = doc.data(); });
  }
  const groupMap = await getAlumniGroupMap(db, [course.categoryId, ...Object.values(otherCourseCats).map(c => c.categoryId)]);
  Object.entries(otherCourseCats).forEach(([cid2, c2]) => {
    if (!sameAlumniScope(c2.categoryId, course.categoryId, groupMap)) return;
    alumni.isAlumni = true;
    const fullTerm = byCourse[cid2].paused === 0 && (!c2.totalSessions || byCourse[cid2].total >= c2.totalSessions);
    const recent = !c2.endDate || c2.endDate >= prevTermCutoff;
    if (fullTerm && recent) alumni.isFullTermRenewal = true;
  });

  // 舊系統（BeClass 等）舊生名單匯入補判：僅補「舊生(isAlumni)」，不補「續報(isFullTermRenewal)」
  // （匯入資料只證明曾報名繳費、無法確認整期出席，續報仍須系統內實際紀錄佐證）。
  if (!alumni.isAlumni && course.categoryId) {
    try {
      const mDoc = await db.collection(COLLECTIONS.MEMBERS).doc(memberId).get();
      const legacyCats = mDoc.exists ? (mDoc.data().legacyAlumniCategoryIds || []) : [];
      const legacyGroupMap = await getAlumniGroupMap(db, [course.categoryId, ...legacyCats]);
      if (legacyCats.some(lc => sameAlumniScope(lc, course.categoryId, legacyGroupMap))) alumni.isAlumni = true;
    } catch (e) { /* 查詢失敗不影響其他判斷 */ }
  }
  return alumni;
};

// ── 週課單一報名對象的費用計算（純函式）─────────────────────────────
// 插班直接按剩餘場次計、無加成；續報/舊生折扣（各自開關+比率，續報優先於舊生，兩者互斥）與攀岩隊員
// 9 折兩者【擇優（取較低價）、不疊加】——皆從 baseFee 各自算候選價，同時符合資格時取較低者，不會
// 出現 0.9×0.9=0.81 這種複合折扣（2026-09-06 修正：原本是續報折後再疊隊員折，會多折一次）。
// 專班課程（categoryGroup==='special'，如個人化的「XX專班」）政策一律不適用隊員9折與續報/舊生優惠，
// 後端強制關閉、不管單一課程 fullTermRenewalDiscountEnabled/alumniDiscountEnabled 設定為何。
// ⚠ 全系統唯一算式，quote 端點與 courses.js handleEnrollAll 皆呼叫此函式，勿在別處重寫。
const computeWeeklyCourseFee = (course, { completedCount, totalCount, alumni, isTeam, categoryGroup }) => {
  const { applyTeamDiscount } = require('./teamMemberService');
  const isSpecial = categoryGroup === 'special';
  const today = taiwanToday();
  const pricePerSession = Number(course.pricePerSession) || 0;
  const isLateJoin = completedCount > 0;
  const remainingCount = totalCount - completedCount;
  // 插班加成（2027-01-02）：已上堂數「超過」總堂數一半才插班者，單堂費用 ×1.05（預設，可於課程自訂；剛好一半不算）。
  // 折扣（續報／舊生／隊員／早鳥）都從加成後的 baseFee 再算；無限練習結束日與一般學員相同（課程層 unlimitedPracticeEnd，不因插班縮短）。
  const cfgSur = Number(course.lateJoinSurcharge);
  const LATE_JOIN_SURCHARGE = (course.lateJoinSurcharge != null && cfgSur >= 1 && cfgSur <= 3) ? cfgSur : 1.05; // 課程可自訂（lateJoinSurcharge），未設＝1.05
  const pastHalf = isLateJoin && totalCount > 0 && completedCount * 2 > totalCount && LATE_JOIN_SURCHARGE > 1;
  const unitPrice = pastHalf ? pricePerSession * LATE_JOIN_SURCHARGE : pricePerSession;
  const baseFee = Math.round(unitPrice * (isLateJoin ? remainingCount : totalCount));

  // 候選一：續報/舊生比率折扣（續報優先於舊生，互斥；皆從 baseFee 算）
  const renewalOpen = !course.renewalDeadline || today <= course.renewalDeadline;
  let renewalCandType = null, renewalCandRate = null;
  if (!isSpecial && renewalOpen && alumni.isFullTermRenewal && course.fullTermRenewalDiscountEnabled) {
    renewalCandRate = course.fullTermRenewalDiscountRate ?? 0.9; renewalCandType = 'full_term_renewal';
  } else if (!isSpecial && renewalOpen && alumni.isAlumni && course.alumniDiscountEnabled) {
    renewalCandRate = course.alumniDiscountRate ?? 0.95; renewalCandType = 'alumni';
  }
  const renewalCandFee = renewalCandRate != null ? Math.round(baseFee * renewalCandRate) : null;

  // 候選二：攀岩隊員 9 折（同樣從 baseFee 算，不疊加續報折扣）
  const teamCand = applyTeamDiscount(baseFee, isTeam && !isSpecial);
  const teamCandFee = teamCand.applied ? teamCand.discounted : null;

  // 候選三：早鳥優惠（課程自訂 earlyBirdDeadline＋earlyBirdRate；報名日 ≤ 截止日〔含當天〕才適用；同樣從 baseFee 算、與其他折扣擇優不疊加；
  // 結果歸入 renewalDiscount* 欄位並以 renewalDiscountType:'early_bird' 區分，下游（報名/報名總表/畫面）免新增欄位）
  const earlyRate = Number(course.earlyBirdRate);
  const earlyOpen = !!course.earlyBirdDeadline && today <= course.earlyBirdDeadline && earlyRate > 0 && earlyRate < 1;
  const earlyCandFee = earlyOpen ? Math.round(baseFee * earlyRate) : null;

  // 擇優：各候選（續報/舊生、隊員9折、早鳥）取最低價；平手依 續報 > 早鳥 > 隊員；只有一種符合就用那個；皆不符合則原價
  let winner = null, bestFee = Infinity;
  [['renewal', renewalCandFee], ['early', earlyCandFee], ['team', teamCandFee]].forEach(([k, f]) => {
    if (f != null && f < bestFee) { bestFee = f; winner = k; }
  });
  const fee = winner === 'renewal' ? renewalCandFee : (winner === 'early' ? earlyCandFee : (winner === 'team' ? teamCandFee : baseFee));

  const renewalDiscountType = winner === 'renewal' ? renewalCandType : (winner === 'early' ? 'early_bird' : null);
  const renewalRate = winner === 'renewal' ? renewalCandRate : (winner === 'early' ? earlyRate : null);
  const renewalDiscount = (winner === 'renewal' || winner === 'early') ? (baseFee - fee) : 0;
  const teamApplied = winner === 'team';
  const teamDiscount = teamApplied ? (baseFee - fee) : 0;

  // 單一計算過程文字，供管理員確認收款畫面／會員報名畫面顯示（例：「NT$8,400 × 90%（續報優惠）= NT$7,560」）
  let feeCalcNote = null;
  const surchargeNote = pastHalf ? `中途插班（已上 ${completedCount}/${totalCount} 堂，超過一半）：單堂 NT$${pricePerSession.toLocaleString()} × ${LATE_JOIN_SURCHARGE} × ${remainingCount} 堂 = NT$${baseFee.toLocaleString()}；` : '';
  if (winner === 'renewal') {
    const label = renewalCandType === 'full_term_renewal' ? '續報優惠' : '舊生優惠';
    feeCalcNote = `NT$${baseFee.toLocaleString()} × ${Math.round(renewalCandRate * 100)}%（${label}）= NT$${fee.toLocaleString()}`;
  } else if (winner === 'early') {
    feeCalcNote = `NT$${baseFee.toLocaleString()} × ${Math.round(earlyRate * 100)}%（早鳥優惠，${course.earlyBirdDeadline} 前）= NT$${fee.toLocaleString()}`;
  } else if (winner === 'team') {
    feeCalcNote = `NT$${baseFee.toLocaleString()} × ${Math.round(teamCand.rate * 100)}%（攀岩隊員優惠）= NT$${fee.toLocaleString()}`;
  }
  if (renewalCandFee != null && teamCandFee != null && earlyCandFee == null) {
    const otherLabel = winner === 'renewal' ? '攀岩隊員9折' : (renewalCandType === 'full_term_renewal' ? '續報優惠' : '舊生優惠');
    feeCalcNote = (feeCalcNote || `NT$${baseFee.toLocaleString()}`) + `（同時符合${otherLabel}資格，依規定擇優、不疊加使用）`;
  } else if ([renewalCandFee, teamCandFee, earlyCandFee].filter(x => x != null).length > 1) {
    feeCalcNote = (feeCalcNote || `NT$${baseFee.toLocaleString()}`) + '（同時符合多項優惠資格，依規定擇優、不疊加使用）';
  }

  if (surchargeNote) feeCalcNote = surchargeNote + (feeCalcNote || `應繳 NT$${fee.toLocaleString()}`);

  return {
    fee, baseFee, lateJoinSurcharge: pastHalf ? LATE_JOIN_SURCHARGE : 1,
    renewalDiscount, renewalDiscountType, renewalRate,
    isTeam, teamApplied, teamDiscount,
    discountResult: teamApplied ? teamCand : { original: baseFee, discounted: baseFee, discount: 0, applied: false }, // 相容既有欄位名
    feeCalcNote,
    isLateJoin, completedCount, totalCount, remainingCount,
  };
};

// ── 工作坊退費（整筆退課，依「距開課天數」比例；每個工作坊梯次可個別設定分級，見 course.refundTiers）──
// tiers 依 daysBefore 由大到小排序，daysUntilStart（距開課天數）≥ tier.daysBefore 的第一個（最大）
// 級距即為適用比例；全部不符（開課當天或之後、或不足最低級距天數）→ 比例 0（不退）。
// 無收費工作坊（如費用直接付給講師、paidAmount=0）比例算出的金額本就是 0，不特別處理、仍走同一套核准流程。
const DEFAULT_WORKSHOP_REFUND_TIERS = [
  { daysBefore: 7, rate: 1.0 },  // 距開課 ≥7 天：全額退費
  { daysBefore: 3, rate: 0.5 },  // 3~6 天前：退 50%
  { daysBefore: 1, rate: 0.2 },  // 1~2 天前：退 20%
];                                 // 開課當天或之後：不退（無對應級距 → rate 0）

const computeWorkshopRefund = (course, { paidAmount, actuallyPaid, startDate, today }) => {
  const daysUntilStart = dayjs(startDate).diff(dayjs(today), 'day');
  const tiers = (Array.isArray(course.refundTiers) && course.refundTiers.length ? course.refundTiers : DEFAULT_WORKSHOP_REFUND_TIERS)
    .slice().sort((a, b) => b.daysBefore - a.daysBefore);
  const matchedTier = tiers.find(t => daysUntilStart >= t.daysBefore) || null;
  const rate = matchedTier ? matchedTier.rate : 0;
  const rawSuggestedRefund = Math.round((paidAmount || 0) * rate);
  const cap = actuallyPaid != null ? actuallyPaid : (paidAmount || 0);
  const suggestedRefund = Math.min(rawSuggestedRefund, cap);
  const refundNote = !paidAmount
    ? '此工作坊未收費（費用另計），無退費金額'
    : `距開課 ${daysUntilStart} 天，適用退費比例 ${Math.round(rate * 100)}%（已繳 NT$${paidAmount} × ${Math.round(rate * 100)}% = NT$${rawSuggestedRefund}）`
      + (suggestedRefund < rawSuggestedRefund ? `；因分期尚未繳完，退款上限為實收金額 NT$${suggestedRefund}` : '');
  return { suggestedRefund, suggestedPercentage: Math.round(rate * 100), refundNote, daysUntilStart, rate, tier: matchedTier };
};

// ── 試上費有效值 ──────────────────────────────────────────────────
// 梯次覆寫(trialPrice非null) > 週課單堂價公式(×1.1，四捨五入) > 班別/預設繼承（工作坊恆走此層，無單堂價概念）
const getEffectiveTrialPrice = (course, rules) => {
  if (course.trialPrice != null) return Number(course.trialPrice);
  if (course.type !== 'workshop' && course.pricePerSession) {
    return Math.round(Number(course.pricePerSession) * 1.1);
  }
  return rules.trialPrice || 0;
};

// ── 課程報名「這位會員的最終應繳」（後端權威報價，供前端顯示＝實收）──────
// 週課專用（工作坊/單場費用另走 calcEnrollmentFee）；實際算式見 computeWeeklyCourseFee。
const computeCourseFeeForMember = async (db, { courseId, memberId, byStaff = false, course = null, scheduledSessions = null }) => {
  if (!course) {
    const cDoc = await db.collection(COURSE_COLLECTION).doc(courseId).get();
    if (!cDoc.exists) throw { code: 'COURSE_NOT_FOUND' };
    course = cDoc.data();
  }
  const today = taiwanToday();
  // 場次（scheduled，與 enroll-all 同一口徑）→ 插班比例
  let sess = scheduledSessions;
  if (!sess) {
    const ss = await db.collection(SESSION_COLLECTION).where('courseId', '==', courseId).where('status', '==', 'scheduled').get();
    sess = ss.docs.map(d => ({ id: d.id, ...d.data() }));
  }
  // 暫停回課者：回課（補課方式）排定的最後一堂之前都算已上過，插班只收該日之後的堂數
  const resumeCutoff = await require('./coursePauseService').getResumeCutoff(db, memberId, courseId);
  const completedCount = sess.filter(s => s.date < today || (resumeCutoff && s.date <= resumeCutoff)).length;
  const totalCount = sess.length;

  const alumni = await computeAlumniStatus(db, course, courseId, memberId);

  const { isActiveTeamMember } = require('./teamMemberService');
  let isTeam = false;
  try { const m = await require('./memberService').getMember(memberId); isTeam = isActiveTeamMember(m); } catch (e) {}

  const quoteCategory = await getCategoryOf(db, course.categoryId);
  const result = computeWeeklyCourseFee(course, { completedCount, totalCount, alumni, isTeam, categoryGroup: quoteCategory?.group });

  return { ...result, price: course.price || 0, alumni, courseType: course.type };
};

const computeStatusLabel = (course, enrolledCount) => {
  if (course.status === 'cancelled') return 'cancelled';
  const today = taiwanToday(); // 台灣日期
  if (course.endDate && today > course.endDate) return 'ended';
  if (course.startDate && today >= course.startDate) return 'ongoing';
  if (enrolledCount >= (course.maxStudents || Infinity)) return 'full';
  if (course.startDate && dayjs(course.startDate).diff(dayjs(), 'day') <= 7) return 'starting_soon';
  return 'enrolling';
};

// ⚠️ 2026-09-08 查 Firestore 查詢洞察資料發現：getCourses() 內的 courseEnrollments/courseSessions
// 兩條分批查詢（依 courseId in 分批，見下方）合計佔全站單日 Read Ops 約 45%（304,606+53,634／
// 79萬）——來源主要是會員端「課程總覽」（MemberCoursesPage.jsx）呼叫 GET /courses 完全不帶
// gymId，每次頁面載入/切換分頁都對全系統（兩館）重新掃描一次全部有效課程的報名/場次資料。
// 課程瀏覽的報名人數/名額顯示本就不需要秒級即時（實際名額判定在報名當下由後端權威覆核，
// 見 enrollCourse/handleEnrollAll），改為短 TTL 記憶體快取——同一 gymId（含未指定＝'__all__'）
// TTL 內的重複呼叫共用同一份結果，大幅降低短時間內大量重複載入的讀取量。單一 Railway
// instance 執行、無跨機器快取一致性疑慮；不做「寫入時清快取」（enrollment 異動點分散在
// 十幾處呼叫端，逐一補寫入侵性高且容易漏），過期時間夠短、風險可接受。
// ⚠️ 2026-09-13 查 Firestore 查詢洞察資料：20 秒 TTL 上線後此查詢已從全站單日讀取次數最大宗
// （304,606／約29%）降至 47,567（約7%），但仍是次高——課程總覽名額顯示對「幾分鐘內的些微
// 落後」完全無感（同上，名額判定不靠這裡）。2026-09-13 使用者確認可接受、再放寬到 5 分鐘。
const _coursesCache = new Map(); // key: gymId || '__all__' → { data, expiresAt }
const COURSES_CACHE_TTL_MS = 300000;
// 課程文件本身異動（建立/取消/重開/刪除/改設定，皆為低頻、少數幾個呼叫點）主動清快取，
// 避免這類明顯、使用者剛做完動作就會回頭查看的變更也要等 TTL 過期才生效；報名/場次人數
// 變動（呼叫點多、分散在十幾處）則不主動清，交給 TTL 自然過期（見上方 getCourses 註解）。
// 快取版本號：每次 invalidateCoursesCache 遞增，供「依 getCourses 結果衍生的其他快取」（如公開班別頁回應）判斷是否過期
let _coursesCacheVersion = 0;
const getCoursesCacheVersion = () => _coursesCacheVersion;
const _coursesInflight = new Map(); // key → Promise：快取冷的時候多個請求同時進來，只算一次（避免同時重複掃描全課程）
const invalidateCoursesCache = () => { _coursesCache.clear(); _coursesInflight.clear(); _coursesCacheVersion++; };

const getCourses = async (gymId, _categoryId = null) => {
  const _cacheKey = _categoryId ? `cat:${_categoryId}` : (gymId || '__all__');
  const _cached = _coursesCache.get(_cacheKey);
  if (_cached && _cached.expiresAt > Date.now()) return _cached.data;
  // 單館／單班別視圖：全系統(__all__)快取還新鮮時，直接由它篩出，不再各自重算（單館約 670 筆、單班別數百筆讀取）。
  // 每門課的欄位是逐門獨立計算的，所以「全系統結果篩出」與「各自單獨計算」逐項相同、順序也相同（createdAt 由新到舊）——2026-10-14 實測 2 個館＋15 個班別全部一致。
  if (gymId || _categoryId) {
    const _g = _coursesCache.get('__all__');
    if (_g && _g.expiresAt > Date.now()) return _g.data.filter(c => (!gymId || c.gymId === gymId) && (!_categoryId || c.categoryId === _categoryId));
  }
  if (_coursesInflight.has(_cacheKey)) return _coursesInflight.get(_cacheKey);
  const _p = _computeCourses(gymId, _cacheKey, _categoryId).finally(() => { if (_coursesInflight.get(_cacheKey) === _p) _coursesInflight.delete(_cacheKey); });
  _coursesInflight.set(_cacheKey, _p);
  return _p;
};
// 只算單一班別底下的梯次（欄位與 getCourses 逐項相同；公開班別頁用，不必掃全系統 133 門課與 2,500 筆報名）
const getCoursesByCategory = (categoryId) => getCourses(null, categoryId);

const _computeCourses = async (gymId, _cacheKey, _categoryId = null) => {
  const _ver = _coursesCacheVersion;
  const db = getDb();
  let courses;
  if (_categoryId) {
    // 單一欄位等值查詢（自動索引，不依賴複合索引）；狀態/排序在記憶體處理，語意同下方原查詢
    // （status in [active,cancelled]、依 createdAt 由新到舊；orderBy 本來就會排除沒有 createdAt 的文件）
    const _ms = (t) => (t?.toMillis ? t.toMillis() : (t?._seconds ? t._seconds * 1000 : (t ? new Date(t).getTime() : 0)));
    const cs = await db.collection(COURSE_COLLECTION).where('categoryId', '==', _categoryId).get();
    courses = cs.docs.map(d => ({ id: d.id, ...d.data() }))
      .filter(c => ['active', 'cancelled'].includes(c.status) && c.createdAt != null)
      .sort((a, b) => _ms(b.createdAt) - _ms(a.createdAt));
  } else {
    let ref = db.collection(COURSE_COLLECTION).where('status', 'in', ['active', 'cancelled']);
    if (gymId) ref = ref.where('gymId', '==', gymId);
    ref = ref.orderBy('createdAt', 'desc');
    const snap = await ref.get();
    courses = snap.docs.map(d => ({ id: d.id, ...d.data() }));
  }
  const courseIds = courses.map(c => c.id);

  // ⚠️ 以下「類別」「報名人數」「場次」三組查詢彼此獨立（都只依賴上面查到的課程清單）→ 同時發出。
  // 原本逐步 await（類別 → 報名逐批 → 場次逐批，冷快取約 12 個先後排隊的往返），慢實例上單次往返
  // ~0.5 秒 → 公開班別頁冷載入 20 秒以上（2026-10-14）；並行後只剩 2 個先後步驟，讀取文件數不變。
  const _chunks = [];
  for (let i = 0; i < courseIds.length; i += 30) _chunks.push(courseIds.slice(i, i + 30));
  const _todayW = taiwanToday();
  const [_catSnap, _enrollRes, _sessRes] = await Promise.all([
    db.collection('courseCategories').get().catch(() => null),
    // ⚠️ 課程層「不重複學員數／候補數」改讀「報名總表」(courseRegistrations，每位學員每門課 1 筆) 而非逐堂報名紀錄
    // (courseEnrollments，每人每堂各 1 筆，全系統 1,955 筆只對應 326 組「學員×課程」)——2026-10-14。
    // 同時修正舊算法的錯誤：學員退費/取消後，其「已上過的堂次」報名紀錄仍保留 confirmed（保留出席紀錄），
    // 舊算法只要有任何一筆 confirmed 就算在籍→已取消的學員繼續佔名額（實測 矯正班9-10月週三B班 顯示 4/4 額滿、實為 3 人）。
    // 總表狀態＝在籍與否的權威（confirmed/waitlist/cancelled）。
    // .select() 排除總表內嵌的兩張簽名圖（見 courseRegistrationService 註解）。
    Promise.all(_chunks.map(chunk =>
      db.collection(REGISTRATION_COLLECTION)
        .where('courseId', 'in', chunk)
        .select('courseId', 'memberId', 'status').get())),
    Promise.all(_chunks.map(chunk =>
      db.collection(SESSION_COLLECTION)
        .where('courseId', 'in', chunk).where('date', '>=', _todayW)
        .select('courseId', 'status', 'enrolledCount', 'maxStudents').get().catch(() => null))), // 場次查詢失敗不阻斷課程列表
  ]);

  // 類別名對照（供會員端「課程總覽」依類別分組顯示；課程只存 categoryId）
  const catMap = {};
  if (_catSnap) _catSnap.docs.forEach(d => { catMap[d.id] = d.data(); });

  // 計算各課程目前報名人數（不重複計算同一會員，weekly課程會有多筆場次報名紀錄）
  // ⚠️ .select() 只抓需要的欄位——courseEnrollments 每筆會內嵌簽名圖(base64 PNG，平均
  // ~77KB、最大180KB，見 portraitSignature/guardianSignature)，全文件抓 1300+ 筆會
  // 傳輸破百MB、單次查詢常 17~25 秒（2026-08-18 查獲，staff 課程列表頁「梯次」超慢即此因）；
  // 只投影這裡實際用到的 4 個欄位後同一份資料 <1 秒。
  // ⚠️ 依 courseId 分批（Firestore in 上限 30）縮小查詢範圍——原本不論 gymId 有沒有帶，
  // 每次呼叫都整批掃描全系統的 confirmed/waitlist 報名（1,557+43 筆），帶 gymId 時（絕大多數
  // 呼叫情境）其實只需要「這個場館這批課程」的報名資料。2026-09-03 查 Firestore 查詢洞察
  // 資料發現這是全站單日讀取次數最大宗（佔全站 Read Ops 約 29%，一天被呼叫 221 次）；改成
  // 只查目前要顯示的 courseId 範圍，帶 gymId 時讀取量可降到原本的一小部分。courseId+status
  // 複合索引已存在（firestore.indexes.json），不需要另外部署索引。
  const enrolledByCourse = {};
  const waitlistByCourse = {};
  for (const regSnap of _enrollRes) {
    regSnap.docs.forEach(d => {
      const r = d.data();
      if (!r.courseId || !r.memberId) return;
      if (r.status === 'confirmed') {
        // 常態在籍人數（不重複學員）。補課/試上為單堂行為、不產生總表紀錄，故不會被算入（實測無例外）；
        // 暫停中的學員總表狀態仍為 confirmed → 仍算在籍（與舊算法在「已有上過堂次」時的結果一致；
        // 舊算法只有「全部堂次都暫停」時才會不算，目前全庫 0 筆，此邊界差異已知）。
        (enrolledByCourse[r.courseId] = enrolledByCourse[r.courseId] || new Set()).add(r.memberId);
      } else if (r.status === 'waitlist') {
        // 課程層候補人數（不重複學員）
        (waitlistByCourse[r.courseId] = waitlistByCourse[r.courseId] || new Set()).add(r.memberId);
      }
    });
  }

  // 工作坊：名額以「場次層」判斷——course 層 enrolledCount 是彙總，不反映各場次；
  // 只要任一「未取消、今日(含)以後」場次未滿 → 視為尚有名額（部分場次額滿不算整體額滿）。
  // 同一批查詢也判斷「是否還有未來場次」（不論課程類型）——依真實場次資料判斷是否已結束，
  // 不倚賴 course.endDate 欄位（可能因加開場次/補課展延等原因與實際場次不同步）；
  // 供會員端「課程總覽」排除已結束梯次用（hasFutureSession）。query 本身加 date>=today
  // 縮小範圍（courseId+date 複合索引已存在），已結束課程這裡幾乎不會掃到任何文件。
  const workshopAnyOpen = {};
  const hasFutureSessionByCourse = {};
  for (const ss of _sessRes) {
    if (!ss) continue; // 該批場次查詢失敗（已吞掉，不阻斷課程列表）
    ss.docs.forEach(d => {
      const s = d.data();
      if (s.status === 'cancelled') return;
      hasFutureSessionByCourse[s.courseId] = true;
      if ((s.enrolledCount || 0) < (s.maxStudents || 0)) workshopAnyOpen[s.courseId] = true;
    });
  }

  const result = courses.map(c => {
    const realEnrolled = enrolledByCourse[c.id]?.size || 0;
    const enrolledCount = realEnrolled;
    const waitlistCount = waitlistByCourse[c.id]?.size || 0;
    const cat = catMap[c.categoryId] || null;
    const _rules = resolveRules(c, cat); // 班別繼承+梯次覆寫解析後的規則（供會員端顯示，勿直接讀 course 欄位）
    return {
      ...c, enrolledCount, realEnrolled, waitlistCount,
      hasFutureSession: !!hasFutureSessionByCourse[c.id], // 依真實場次資料判斷是否還有未來場次（見上方註解）
      categoryName: cat?.name || null,
      categoryGroup: cat?.group || null,               // adult | youth | special（大類）
      categoryAgeMax: cat?.ageMax || null,             // 班別報名年齡上限（含；青少年班 22），沒設＝youth 沿用未滿18歲
      categoryDescription: cat?.description || null,   // 班別共用課程介紹
      categoryImageUrl: cat?.imageUrl || null,         // 班別共用廣告照片
      makeupTypeIds: cat?.makeupTypeIds || [],         // 可補課去的類型（本班學員能補去哪些類型的課；單向）
      makeupSelfType: cat?.makeupSelfType || null,     // 本班別類型（別人補課過來時算哪一類）
      makeupGroup: cat?.makeupGroup || null,           // 舊制補課群組（相容）
      paymentMethods: c.paymentMethods || null,        // 課程層付款方式覆寫（null＝預設現金/轉帳；如運動按摩=['cash']）
      teamOpenDate: c.teamOpenDate || null,            // 工作坊隊員專屬報名開始日
      generalOpenDate: c.generalOpenDate || null,      // 工作坊一般會員報名開始日
      teamPrice: c.teamPrice != null ? c.teamPrice : null,  // 工作坊隊員優惠價
      skipSignature: c.skipSignature === true,         // 報名略過簽名流程（如運動按摩）
      collectGenderAge: c.collectGenderAge === true,   // 報名收集性別/年齡（供講師參考）
      enrollNoteLabel: c.enrollNoteLabel || null,      // 自訂備註欄標題（如「想要特別處理的部位」）
      enrollNoteRequired: c.enrollNoteRequired === true,
      refundFeeRate: _rules.handlingFeeRate ?? 0.2, // 開課後退費手續費率（預設 20%，班別/梯次可調）
      refundPreStartFeeRate: _rules.preStartFeeRate ?? 0, // 開課前退費手續費率（預設 0%，班別/梯次可調）
      ruleMaxLeaves: _rules.maxLeaves,                       // 整期可請假次數（報名規則方框顯示）
      ruleLeaveDeadlineHours: _rules.leaveDeadlineHours,     // 請假截止（課前 N 小時）
      ruleMakeupDeadlineDays: _rules.makeupDeadlineDays,     // 補課期限（結束後 N 天）
      makeupDeadlineDate: c.makeupDeadlineDate || null,     // 固定補課到期日（覆蓋結束+天數）
      trialTarget: c.trialTarget || 'auto',
      makeupTarget: c.makeupTarget || 'auto',
      trialTargetOpen: isTargetOpen(c.trialTarget, realEnrolled, c.type),   // effective：可否被當試上場次
      makeupTargetOpen: isTargetOpen(c.makeupTarget, realEnrolled, c.type), // effective：可否被當補課場次
      statusLabel: computeStatusLabel(c, enrolledCount),
      // 工作坊專用：任一未取消未來場次仍有名額（部分場次額滿不算整體額滿）
      anySessionOpen: c.type === 'workshop' ? !!workshopAnyOpen[c.id] : undefined,
    };
  });
  if (_ver === _coursesCacheVersion) _coursesCache.set(_cacheKey, { data: result, expiresAt: Date.now() + COURSES_CACHE_TTL_MS }); // 計算期間若被主動清快取，不寫入已過期的結果
  return result;
};

// ── 查詢場次列表 ──────────────────────────────────────────────────
const getSessions = async (gymId, fromDate, toDate, courseId = null) => {
  const db = getDb();
  let ref = db.collection(SESSION_COLLECTION);
  if (courseId) {
    // 單一梯次（員工端場次管理）：只查該課程場次、不限日期；人數統計沿用下方同一套（只算這批場次，量小）。
    // 原本員工端用「整館＋課程開始日起 180 天」查全館，正式環境單次 20+ 秒、超過前端 10 秒逾時，
    // 錯誤被吞掉顯示「尚無場次」（2026-10-14 查獲）。
    ref = ref.where('courseId', '==', courseId);
    // 若呼叫端同時給了日期範圍（試上只看未來 14 天），一併限縮：只讀那幾堂與它們的報名統計，而不是整門課 22 堂
    if (fromDate) ref = ref.where('date', '>=', fromDate);
    if (toDate) ref = ref.where('date', '<=', toDate);
  } else {
    if (gymId) ref = ref.where('gymId', '==', gymId);
    ref = ref
      .where('date', '>=', fromDate || taiwanToday())
      .where('date', '<=', toDate || dayjs().add(30, 'day').format('YYYY-MM-DD'));
  }
  const snap = await ref.get();
  const sessions = snap.docs.map(d => ({ id: d.id, ...d.data() }))
    .sort((a, b) => a.date.localeCompare(b.date) || (a.startTime || '').localeCompare(b.startTime || ''));

  if (sessions.length === 0) return sessions;

  // 批次查詢這批場次的所有報名紀錄，計算每場的報名/請假/補課人數（月曆檢視用）
  const sessionIds = sessions.map(s => s.id);
  const chunks = [];
  for (let i = 0; i < sessionIds.length; i += 30) chunks.push(sessionIds.slice(i, i + 30)); // Firestore 'in' 上限30
  const allEnrollments = [];
  // 報名、跨期補課、課程教練三組查詢彼此獨立（都只依賴上面查到的場次）→ 全部同時發出；
  // 各組內 in 查詢也並行（原本逐組逐項 await，全館學期 20 秒以上、月曆 8 秒；2026-10-14 改並行，讀取文件數不變）
  const courseIds = [...new Set(sessions.map(s => s.courseId).filter(Boolean))];
  const [enrollSnaps, xSnaps, courseDocs] = await Promise.all([
    Promise.all(chunks.map(chunk =>
      // .select() 只抓需要欄位——避免拖回每筆內嵌的簽名圖(base64)，見 getCourses 同型註解
      db.collection(ENROLLMENT_COLLECTION).where('sessionId', 'in', chunk)
        .select('sessionId', 'status', 'isMakeup', 'isTrial', 'pauseStatus').get())),
    Promise.all(chunks.map(chunk =>
      db.collection('crossCohortMakeups').where('targetSessionId', 'in', chunk).get())),
    Promise.all(courseIds.map(id => db.collection(COURSE_COLLECTION).doc(id).get())),
  ]);
  enrollSnaps.forEach(enrollSnap => {
    enrollSnap.docs.forEach(d => { const e = d.data(); if (e.pauseStatus !== 'paused') allEnrollments.push(e); }); // 暫停中不計入場次人數
  });

  const statsBySession = {};
  const _initStat = () => ({ enrolledCount: 0, leaveCount: 0, makeupCount: 0, trialCount: 0, regularCount: 0, crossMakeupCount: 0 });
  allEnrollments.forEach(e => {
    if (!statsBySession[e.sessionId]) statsBySession[e.sessionId] = _initStat();
    const st = statsBySession[e.sessionId];
    if (e.status === 'leave') {
      st.leaveCount++;                     // 請假（原週課學員）
    } else if (e.status === 'confirmed' || e.status === 'waitlist') {
      st.enrolledCount++;                  // 沿用：confirmed + waitlist
      if (e.isMakeup) st.makeupCount++;    // 補課
      else if (e.isTrial) st.trialCount++; // 試上（目前無資料來源，預留 isTrial）
      else st.regularCount++;              // 週課原報名（非補課非試上）
    }
  });
  // 跨期補課（crossCohortMakeups，非會員名單）也佔名額 → 批次計入
  for (const xs of xSnaps) {
    xs.docs.forEach(d => {
      const x = d.data();
      if (x.status !== 'booked' || !x.targetSessionId) return;
      if (!statsBySession[x.targetSessionId]) statsBySession[x.targetSessionId] = _initStat();
      statsBySession[x.targetSessionId].crossMakeupCount++;
    });
  }

  // 教練存在「課程」上（場次未存 instructor），批次帶出
  const instructorByCourse = {};
  courseDocs.forEach(d => { if (d.exists) instructorByCourse[d.id] = d.data().instructor || ''; });

  return sessions.map(s => {
    const st = statsBySession[s.id] || { enrolledCount: 0, leaveCount: 0, makeupCount: 0, trialCount: 0, regularCount: 0, crossMakeupCount: 0 };
    // 報名人數＝週課原報名（含請假者）；預計上課人數＝原報名−請假＋補課＋試上＋跨期補課
    const registeredCount = st.regularCount + st.leaveCount;
    const expectedCount = st.regularCount + st.makeupCount + st.trialCount + (st.crossMakeupCount || 0);
    return {
      ...s,
      instructor: s.instructor || instructorByCourse[s.courseId] || '',
      enrolledCount: st.enrolledCount,
      leaveCount: st.leaveCount,
      makeupCount: st.makeupCount,
      trialCount: st.trialCount,
      crossMakeupCount: st.crossMakeupCount || 0,   // 跨期補課（非會員名單）也佔名額
      registeredCount,
      expectedCount,
    };
  });
};

// ── 補課候選場次（會員端「選擇補課場次」彈窗專用，輕量版）──────────────
// ⚠️ 背景：原本此彈窗呼叫通用的 getCourses(全部課程)+getSessions(180天全館全課程)，
// 兩者都會全表掃描 courseEnrollments 計算報名/候補人數（供列表頁顯示用，此彈窗根本
// 不需要）——正式環境資料量成長後單次呼叫常 10~14 秒、超過前端 10 秒逾時，補課彈窗
// 靜默失敗顯示「目前沒有可補課的場次」（實際上有場次，只是查詢逾時，2026-08-17 查獲
// 王登第案例）。此函式改為：只查「補課類型相容的目標班別」底下的課程（依 categoryId
// in 查詢直接縮小範圍），週課的 makeupTargetOpen 只需看 makeupTarget!=='off'（2026-08
// 簡化後不再需要常態報名人數），完全不掃描 courseEnrollments，大幅縮小查詢量。
const getMakeupCandidateSessions = async (db, { categoryId, gymId, excludeCourseId, fromDate, toDate }) => {
  // 1) 找出「可補課去的類型」對應的目標班別（含來源班別本身）
  const destCategoryIds = new Set([categoryId].filter(Boolean));
  if (categoryId) {
    const srcCatDoc = await db.collection(CATEGORY_COLLECTION).doc(categoryId).get();
    const destTypes = srcCatDoc.exists ? (srcCatDoc.data().makeupTypeIds || []) : [];
    if (destTypes.length) {
      for (let i = 0; i < destTypes.length; i += 10) {
        const chunk = destTypes.slice(i, i + 10);
        const catSnap = await db.collection(CATEGORY_COLLECTION).where('makeupSelfType', 'in', chunk).get();
        catSnap.docs.forEach(d => destCategoryIds.add(d.id));
      }
    }
  }
  if (destCategoryIds.size === 0) return { sessions: [] }; // 補課券未存 categoryId（極舊資料）→ 交由前端 fallback 全查

  // 2) 該範圍內的課程（依 categoryId in + gymId，跳過工作坊/已取消）
  const catIds = [...destCategoryIds];
  const categoryNameById = {};
  for (let i = 0; i < catIds.length; i += 10) {
    const refs = catIds.slice(i, i + 10).map(id => db.collection(CATEGORY_COLLECTION).doc(id));
    (await db.getAll(...refs)).forEach(d => { if (d.exists) categoryNameById[d.id] = d.data().name || ''; });
  }
  const courses = [];
  for (let i = 0; i < catIds.length; i += 10) {
    const chunk = catIds.slice(i, i + 10);
    let ref = db.collection(COURSE_COLLECTION).where('categoryId', 'in', chunk).where('status', '==', 'active');
    if (gymId) ref = ref.where('gymId', '==', gymId);
    const snap = await ref.get();
    snap.docs.forEach(d => {
      const c = { id: d.id, ...d.data() };
      if (c.type === 'workshop' || c.id === excludeCourseId) return;
      // 週課補課場次開放：只看 makeupTarget!=='off'（2026-08 簡化，不需常態報名人數）
      if ((c.makeupTarget || 'auto') === 'off') return;
      courses.push(c);
    });
  }
  if (courses.length === 0) return { sessions: [] };

  // 3) 這些候選課程在日期範圍內的場次
  const courseIds = courses.map(c => c.id);
  const from = fromDate || taiwanToday();
  const to = toDate || dayjs().add(180, 'day').format('YYYY-MM-DD');
  const sessions = [];
  for (let i = 0; i < courseIds.length; i += 10) {
    const chunk = courseIds.slice(i, i + 10);
    const snap = await db.collection(SESSION_COLLECTION)
      .where('courseId', 'in', chunk).where('date', '>=', from).where('date', '<=', to).get();
    snap.docs.forEach(d => {
      const s = d.data();
      if (s.status === 'cancelled' || s.makeupClosed === true) return; // 單堂關閉補課名額（見 enrollMakeup 同一權威判斷）
      sessions.push({ id: d.id, ...s });
    });
  }

  const courseById = {};
  courses.forEach(c => { courseById[c.id] = c; });
  const enriched = sessions.map(s => {
    const c = courseById[s.courseId] || {};
    return {
      ...s,
      courseName: c.name || '',
      categoryName: categoryNameById[c.categoryId] || '',
      courseFirstDate: c.unlimitedPracticeStart || c.startDate || null,
      openBeforeStart: isMakeupOpenBeforeStart(s.gymId || c.gymId), // 前端依此決定要不要鎖「尚未開課」
    };
  }).sort((a, b) => a.date.localeCompare(b.date) || (a.startTime || '').localeCompare(b.startTime || ''));

  return { sessions: enriched };
};

// ── 試上報名：將會員加入某場次名單（isTrial，佔名額）──────────────────
// 輕量版（不含分期/插班費計算）；計入預計上課、佔名額；防止重複試上同一場。
// 試上報名「已付款」→ 通知帶課教練（員工端通知頁＋Email；背景執行、永不拋錯）
const notifyTrialPaidToCoaches = (enrollment) => {
  try {
    const waitlist = enrollment.status === 'waitlist';
    require('./coachCourseService').notifyCoaches({
      gymId: enrollment.gymId, courseId: enrollment.courseId, sessionId: enrollment.sessionId, type: 'course_enroll_trial',
      title: waitlist ? '單堂試上候補（已付款）' : '單堂試上報名（已付款）',
      body: `${enrollment.memberName || '學員'} ${waitlist ? '已付款，列入單堂試上候補' : '已付款，報名單堂試上'}：${enrollment.courseName || ''} ${enrollment.date} ${enrollment.startTime || ''}`,
      referenceId: enrollment.id || null,
    });
  } catch (e) { console.error('[試上通知教練]', e.message); }
};

const enrollTrial = async ({ memberId, memberName, sessionId, gymId, trialFee, bookingId, staffId, paymentStatus = 'paid', paymentDeadline = null, maxWaitlist = null }) => {
  const db = getDb();
  const now = new Date();
  const sessionDoc = await db.collection(SESSION_COLLECTION).doc(sessionId).get();
  if (!sessionDoc.exists) throw { code: 'SESSION_NOT_FOUND', message: '找不到試上場次' };
  const session = sessionDoc.data();
  // 單堂「關閉補課名額」同時不可試上（2026-12-06；與 enrollMakeup 同一欄位 makeupClosed）
  if (session.makeupClosed === true) throw { code: 'TRIAL_SESSION_CLOSED', message: '此場次已關閉試上名額，請改選其他場次' };

  const dup = await db.collection(ENROLLMENT_COLLECTION)
    .where('memberId', '==', memberId).where('sessionId', '==', sessionId)
    .where('status', 'in', ['confirmed', 'waitlist']).count().get();
  if (dup.data().count > 0) throw { code: 'ALREADY_ENROLLED', message: '此會員已在該場次名單中' };

  const isFull = (session.enrolledCount || 0) >= (session.maxStudents || 0);
  // 候補上限（course.maxWaitlist）：滿了且候補也滿 → 擋
  if (isFull && maxWaitlist != null && (session.waitlistCount || 0) >= maxWaitlist) {
    throw { code: 'WAITLIST_FULL', message: '此場次正取與候補皆已額滿' };
  }
  const enrollmentId = uuidv4();
  const enrollment = {
    id: enrollmentId, memberId, memberName: memberName || '',
    sessionId, courseId: session.courseId, courseName: session.courseName, gymId: gymId || session.gymId,
    date: session.date, startTime: session.startTime, endTime: session.endTime,
    status: isFull ? 'waitlist' : 'confirmed',
    waitlistPosition: isFull ? (session.waitlistCount || 0) + 1 : null,
    isTrial: true, trialFee: trialFee || 0,
    experienceBookingId: bookingId || null,
    paymentStatus,                          // 'pending'＝報名即佔位、待繳費（逾期由 sweep 釋放）；'paid'＝已收款
    paymentDeadline: paymentDeadline || null, // 繳費期限（pending 時有值；逾期釋放名額、候補轉正）
    enrolledBy: staffId || memberId, enrolledAt: now, createdAt: now, updatedAt: now,
  };
  await db.collection(ENROLLMENT_COLLECTION).doc(enrollmentId).set(enrollment);
  await db.collection(SESSION_COLLECTION).doc(sessionId).update(
    isFull ? { waitlistCount: (session.waitlistCount || 0) + 1, updatedAt: now }
           : { enrolledCount: (session.enrolledCount || 0) + 1, updatedAt: now });
  // 付款確認後才通知帶課教練：報名當下已收款（paymentStatus:'paid'，如櫃檯代報／確認收款時才建名單）立即通知；
  // 待繳費（pending）則等「確認收款」把名單標 paid 時由 notifyTrialPaidToCoaches 通知（見 experienceBookings /confirm、transfers confirm）。
  if (paymentStatus === 'paid') notifyTrialPaidToCoaches(enrollment);
  return { enrollmentId, sessionId, status: enrollment.status };
};

// ── 取消試上名單（退費/取消預約時）：移除名單並釋放名額 ───────────────
const removeTrialEnrollment = async (enrollmentId) => {
  const db = getDb();
  const now = new Date();
  const ref = db.collection(ENROLLMENT_COLLECTION).doc(enrollmentId);
  const doc = await ref.get();
  if (!doc.exists) return { removed: false };
  const e = doc.data();
  await ref.update({ status: 'cancelled', cancelledAt: now, updatedAt: now });
  const sDoc = await db.collection(SESSION_COLLECTION).doc(e.sessionId).get();
  let releasedConfirmed = false;
  if (sDoc.exists) {
    const s = sDoc.data();
    if (e.status === 'confirmed') { releasedConfirmed = true; await sDoc.ref.update({ enrolledCount: Math.max(0, (s.enrolledCount || 0) - 1), updatedAt: now }); }
    else if (e.status === 'waitlist') await sDoc.ref.update({ waitlistCount: Math.max(0, (s.waitlistCount || 0) - 1), updatedAt: now });
  }
  // 釋出正取名額 → 未過期場次自動遞補第一位候補（試上遞補者在 promoteWaitlist 內取得新繳費期限）
  if (releasedConfirmed && sDoc.exists && (sDoc.data().date || '') >= taiwanToday()) {
    try { await promoteWaitlist(e.sessionId); } catch (err) { console.error('promoteWaitlist 失敗', err.message); }
  }
  return { removed: true };
};

// ── 試上繳費期限：報名/遞補當下起算 48 小時，且不得晚於上課開始時間 ─────
const trialPaymentDeadline = (session) => {
  const plus48 = new Date(Date.now() + 48 * 3600 * 1000);
  const start = session?.date
    ? new Date(`${session.date}T${session.startTime || '00:00'}:00+08:00`)
    : null;
  return (start && start < plus48) ? start : plus48;
};

// ── 試上逾期未繳費清理（每小時排程）：釋放名額 + 取消預約 + 候補轉正 ─────
// 冪等：只處理 status 仍 confirmed/waitlist 且 paymentStatus='pending' 且期限已過者。
const sweepExpiredTrialPayments = async () => {
  const db = getDb();
  const now = new Date();
  const snap = await db.collection(ENROLLMENT_COLLECTION)
    .where('isTrial', '==', true)
    .where('paymentStatus', '==', 'pending')
    .select('status', 'paymentDeadline', 'sessionId', 'experienceBookingId')
    .get();
  const toMs = (v) => (v?.toDate ? v.toDate().getTime() : (v ? new Date(v).getTime() : 0));
  const expired = snap.docs.filter(d => {
    const e = d.data();
    return ['confirmed', 'waitlist'].includes(e.status) && toMs(e.paymentDeadline) && toMs(e.paymentDeadline) < now.getTime();
  });
  const affectedSessions = new Set();
  let cancelled = 0;
  for (const d of expired) {
    const e = d.data();
    await d.ref.update({ status: 'cancelled', cancelReason: 'payment_expired', cancelledAt: now, updatedAt: now });
    const sDoc = await db.collection(SESSION_COLLECTION).doc(e.sessionId).get();
    if (sDoc.exists) {
      const sd = sDoc.data();
      if (e.status === 'confirmed') { await sDoc.ref.update({ enrolledCount: Math.max(0, (sd.enrolledCount || 0) - 1), updatedAt: now }); affectedSessions.add(e.sessionId); }
      else await sDoc.ref.update({ waitlistCount: Math.max(0, (sd.waitlistCount || 0) - 1), updatedAt: now });
    }
    // 對應體驗預約標逾期取消（會員端可見原因）
    if (e.experienceBookingId) {
      await db.collection('experienceBookings').doc(e.experienceBookingId)
        .update({ status: 'cancelled', cancelReason: 'payment_expired', cancelledAt: now, updatedAt: now })
        .catch(() => {});
    }
    cancelled++;
  }
  // 釋出的場次（未過期者）候補轉正
  for (const sid of affectedSessions) {
    try {
      const sDoc = await db.collection(SESSION_COLLECTION).doc(sid).get();
      if (sDoc.exists && (sDoc.data().date || '') >= taiwanToday()) await promoteWaitlist(sid);
    } catch (err) { console.error('試上逾期遞補失敗', err.message); }
  }
  return { cancelled, promotedSessions: affectedSessions.size };
};

// ── 設定某場次代班教練（覆寫該堂 instructor + 記錄原教練 + 通知）──────
// 兩邊月曆自動顯示：getSessions 優先用 session.instructor。
const setSessionSubstitute = async ({ sessionId, coachId, coachName, reason, staff }) => {
  const db = getDb();
  const now = new Date();
  const sRef = db.collection(SESSION_COLLECTION).doc(sessionId);
  const sDoc = await sRef.get();
  if (!sDoc.exists) throw { code: 'SESSION_NOT_FOUND', message: '找不到場次' };
  const session = sDoc.data();

  // 原教練：優先沿用已記錄的 originalInstructor；否則場次現有 instructor；再否則課程 instructor
  let originalInstructor = session.originalInstructor;
  if (originalInstructor === undefined || originalInstructor === null) {
    if (session.instructor) originalInstructor = session.instructor;
    else {
      const cDoc = await db.collection(COURSE_COLLECTION).doc(session.courseId).get();
      originalInstructor = cDoc.exists ? (cDoc.data().instructor || '') : '';
    }
  }

  await sRef.update({
    instructor: coachName, coachId: coachId || null,
    isSubstitute: true, originalInstructor, substituteReason: reason || '',
    substitutedBy: staff?.id || null, substitutedAt: now, updatedAt: now,
  });

  // 待辦提醒：通知代班教練本人 + 館管理員
  const timeStr = `${session.startTime || ''}${session.endTime ? '~' + session.endTime : ''}`;
  const title = '課程代班通知';
  const body = `${session.courseName}（${session.date} ${timeStr}）由 ${coachName} 代班`
    + `${originalInstructor ? `（原教練：${originalInstructor}）` : ''}${reason ? `，原因：${reason}` : ''}`;
  try {
    const link = `/staff/courses?course=${session.courseId}`;
    if (coachId) {
      await createNotification({ gymId: session.gymId, targetStaffId: coachId, type: 'course_substitute', title, body, referenceId: sessionId, referenceType: 'courseSession', link });
    }
    await notifyRoleInGym({ gymId: session.gymId, role: 'gym_manager', type: 'course_substitute', title, body, referenceId: sessionId, referenceType: 'courseSession', link });
  } catch (e) { console.error('[代班通知] 失敗（不阻斷）', e.message || e.code); }

  return { sessionId, instructor: coachName, originalInstructor };
};

// ── 取消該場次代班：還原原教練 + 通知 ───────────────────────────────
const clearSessionSubstitute = async ({ sessionId, staff }) => {
  const db = getDb();
  const now = new Date();
  const sRef = db.collection(SESSION_COLLECTION).doc(sessionId);
  const sDoc = await sRef.get();
  if (!sDoc.exists) throw { code: 'SESSION_NOT_FOUND', message: '找不到場次' };
  const session = sDoc.data();
  if (!session.isSubstitute) return { sessionId, instructor: session.instructor || '', alreadyCleared: true };
  const original = session.originalInstructor || '';

  // 還原：instructor 設回原教練（空字串→getSessions 自動 fallback 課程 instructor）
  await sRef.update({
    instructor: original, coachId: null, isSubstitute: false,
    originalInstructor: null, substituteReason: null,
    substitutedBy: null, substitutedAt: null, updatedAt: now,
  });

  const timeStr = `${session.startTime || ''}${session.endTime ? '~' + session.endTime : ''}`;
  const title = '課程代班取消';
  const body = `${session.courseName}（${session.date} ${timeStr}）代班已取消，恢復原教練${original ? `：${original}` : ''}`;
  try {
    await notifyRoleInGym({ gymId: session.gymId, role: 'gym_manager', type: 'course_substitute_cancel', title, body, referenceId: sessionId, referenceType: 'courseSession', link: `/staff/courses?course=${session.courseId}` });
  } catch (e) { console.error('[代班取消通知] 失敗（不阻斷）', e.message || e.code); }

  return { sessionId, instructor: original };
};

// ── 開放試上的週課近期場次（會員「體驗課程」頁列出）─────────────────
// 回傳每個可試上場次：課名/教練/日期時間/試上費/剩餘名額/是否額滿。
const getTrialSessions = async (gymId, fromDate, toDate, opts = {}) => {
  const db = getDb();
  // opts.courseIds：只算指定課程（公開班別頁只需要該班別底下額滿梯次的可試上場次；不必掃全系統）
  const _scopeIds = Array.isArray(opts.courseIds) ? opts.courseIds : null;
  if (_scopeIds && _scopeIds.length === 0) return [];
  let cq = db.collection(COURSE_COLLECTION);
  if (gymId) cq = cq.where('gymId', '==', gymId);
  const [courseSnap, catSnap] = await Promise.all([
    _scopeIds
      ? db.getAll(..._scopeIds.map(id => db.collection(COURSE_COLLECTION).doc(id))).then(docs => ({ docs: docs.filter(d => d.exists && (!gymId || d.data().gymId === gymId)) }))
      : cq.get(),
    db.collection(CATEGORY_COLLECTION).get(),
  ]); // 兩者獨立→並行（2026-10-14）
  const cats = {}; catSnap.docs.forEach(d => { cats[d.id] = d.data(); });
  // 候選：開放試上（allowTrial）且未取消/未停用
  const candidates = courseSnap.docs.map(d => ({ id: d.id, ...d.data() }))
    .filter(c => c.status !== 'cancelled' && c.isActive !== false && resolveRules(c, cats[c.categoryId]).allowTrial === true);
  if (candidates.length === 0) return [];
  // 各候選課「常態報名不重複人數」（不含試上/補課）→ 供 trialTarget=auto 的達 2 人判定
  const regularByCourse = {};
  // ⚠️ 依 candidates 的 courseId 分批查（Firestore in 上限 30，courseId+status 複合索引已存在）——
  // 原本無 courseId 範圍限制、每次呼叫都整批掃描全系統目前 confirmed 報名（2026-08-19 查獲時只補了
  // 欄位投影、沒縮小查詢範圍；2026-09-03 查 Firestore 查詢洞察資料確認這類全表掃描是全站單日
  // 讀取次數最大宗，這裡改成只查候選課程本身）。
  const candidateIds = candidates.map(c => c.id);
  const _trialChunks = [];
  for (let i = 0; i < candidateIds.length; i += 30) _trialChunks.push(candidateIds.slice(i, i + 30));
  // 各批查詢獨立→並行（原逐批 await，2026-10-14）
  // 「常態在籍不重複人數」改讀報名總表（每人每課 1 筆；與 getCourses 課程層人數同一來源，2026-10-14），
  // 不再逐堂掃報名紀錄（每門課約 130 筆）。此人數只用於非週課的 trialTarget=auto 判斷（週課一律列出）。
  const _trialRegSnaps = await Promise.all(_trialChunks.map(chunk => db.collection(REGISTRATION_COLLECTION)
    .where('courseId', 'in', chunk)
    .select('courseId', 'memberId', 'status').get()));
  for (const regSnap of _trialRegSnaps) {
    regSnap.docs.forEach(x => { const e = x.data(); if (e.status !== 'confirmed' || !e.courseId || !e.memberId) return; (regularByCourse[e.courseId] = regularByCourse[e.courseId] || new Set()).add(e.memberId); });
  }
  const trialCourses = {};
  candidates.forEach(c => {
    if (!isTargetOpen(c.trialTarget, regularByCourse[c.id]?.size || 0, c.type)) return; // 週課一律列出；非週課仍走開關
    const rules = resolveRules(c, cats[c.categoryId]);
    trialCourses[c.id] = { trialPrice: getEffectiveTrialPrice(c, rules), courseName: c.name, instructor: c.instructor || '', maxWaitlist: (c.maxWaitlist ?? null), categoryName: cats[c.categoryId]?.name || '其他', categoryGroup: cats[c.categoryId]?.group || null, categoryAgeMax: cats[c.categoryId]?.ageMax || null, cohortName: c.cohortName || '' };
  });
  if (Object.keys(trialCourses).length === 0) return [];

  const from = fromDate || taiwanToday();
  // 試上只開放「報名日 2 週內」的場次（政策 2026-07-20）→ to 一律夾為 today+14
  const cap = dayjs(taiwanToday()).add(14, 'day').format('YYYY-MM-DD');
  const rawTo = toDate || dayjs(from).add(60, 'day').format('YYYY-MM-DD');
  const to = rawTo < cap ? rawTo : cap;
  const sessions = _scopeIds
    ? (await Promise.all(Object.keys(trialCourses).map(id => getSessions(null, from, to, id))))
        .flat().filter(s => s.date >= from && s.date <= to)
        .sort((a, b) => a.date.localeCompare(b.date) || (a.startTime || '').localeCompare(b.startTime || ''))
    : await getSessions(gymId, from, to);
  return sessions
    // 額滿仍可候補（waitlist 未滿）→ 保留列出（前端標「額滿・可候補」）；正取+候補皆滿才排除
    .filter(s => {
      if (!trialCourses[s.courseId] || s.status === 'cancelled') return false;
      if (s.makeupClosed === true) return false; // 單堂關閉補課名額＝同時不開放試上（2026-12-06）
      const full = (s.enrolledCount || 0) >= (s.maxStudents || 0);
      if (!full) return true;
      const mw = trialCourses[s.courseId].maxWaitlist;
      return mw == null || (s.waitlistCount || 0) < mw; // 候補未滿仍列出
    })
    .map(s => ({
      ...s,
      trialPrice: trialCourses[s.courseId].trialPrice,
      categoryName: trialCourses[s.courseId].categoryName,
      categoryGroup: trialCourses[s.courseId].categoryGroup,
      categoryAgeMax: trialCourses[s.courseId].categoryAgeMax,
      cohortName: trialCourses[s.courseId].cohortName,
      remaining: Math.max(0, (s.maxStudents || 0) - (s.enrolledCount || 0)),
      isFull: (s.enrolledCount || 0) >= (s.maxStudents || 0),
    }));
};

// ── 查詢會員報名紀錄 ──────────────────────────────────────────────
// 投影欄位：已逐一核對三個消費者（會員「我的課程」／會員「我的紀錄」／員工查會員課程紀錄）
// 實際讀取的欄位＋伺服器端 leaveLimit 計算需要的 maxLeavesAllowed。
// ⚠️ 排除的正是 courseEnrollments 平均 77KB／最大 180KB 文件裡佔絕大部分的
// portraitSignature/guardianSignature 兩張簽名圖 base64；此端點是「我的課程」頁觸發點最多的
// 載入函式（10+ 個報名/請假/補課/退費動作完成後都會重新整批載入），故影響顯著。
const MEMBER_ENROLLMENT_FIELDS = [
  'courseId', 'courseName', 'gymId', 'memberId', 'memberName', 'sessionId', 'date',
  'startTime', 'endTime', 'status', 'cancelReason', 'isMakeup', 'isTrial', 'waitlistPosition',
  'leaveReason', 'maxLeavesAllowed', 'refundPending', 'enrollmentFee', 'paymentMethod',
  'paymentStatus', 'paymentConfirmed', 'paymentDeadline', 'paymentRejectReason', 'promotedAt', 'paidOnline',
];
const getMemberEnrollments = async (memberId) => {
  const db = getDb();
  const snap = await db.collection(ENROLLMENT_COLLECTION)
    .where('memberId', '==', memberId)
    .orderBy('date', 'desc')
    .select(...MEMBER_ENROLLMENT_FIELDS)
    .get();
  // 排除試上（isTrial）——試上是單堂體驗、不屬於「我的課程」的整期報名體系，該在「我的預約」
  // （體驗課程頁）管理改期/取消。2026-09-07 修復：先前沒有排除，導致試上名單被當成一般課程卡片
  // 顯示（含請假/退費/暫停/轉讓等整期學員動作），曾誤導會員對試上按下「請假」（見補課券不變量
  // reconcile 沒有排除 isTrial 的既有註記）。isMakeup（補課）不受影響、維持原樣顯示於此頁。
  const enrollments = snap.docs.map(d => ({ id: d.id, ...d.data() })).filter(e => e.isTrial !== true);

  // 補上實際出席狀態（present/absent/pending），讓會員能分辨「已上課」與「尚未到的未來場次」
  const attendanceSnap = await db.collection(ATTENDANCE_COLLECTION)
    .where('memberId', '==', memberId).get();
  const attendanceMap = {};
  attendanceSnap.docs.forEach(d => { attendanceMap[d.data().sessionId] = d.data().status; });

  // 各課程的「可請假次數上限」與「已用次數」，供會員端課程卡顯示剩餘
  const courseIds = [...new Set(enrollments.map(e => e.courseId).filter(Boolean))];
  const courseMaxLeaves = {};
  await Promise.all(courseIds.map(async cid => {
    const cd = await db.collection(COURSE_COLLECTION).doc(cid).get();
    if (!cd.exists) { courseMaxLeaves[cid] = RULE_DEFAULTS.maxLeaves; return; }
    const c = cd.data();
    courseMaxLeaves[cid] = resolveRules(c, await getCategoryOf(db, c.categoryId)).maxLeaves;
  }));
  const usedByCourse = {};
  enrollments.forEach(e => { if (e.status === 'leave') usedByCourse[e.courseId] = (usedByCourse[e.courseId] || 0) + 1; });

  // 場次「停課」補齊（2026-09-03）：一般「取消場次」（updateSession）對正常正取學員完全不動其報名
  // 快照，若該日期在會員報名批次建立當下就已是取消狀態（例如場次先被取消、之後才有人插班報名），
  // 該會員的 courseEnrollments 根本不會有這一天的紀錄——現有畫面只認自己名下的紀錄，這種情況會員
  // 完全看不到「這天停課」，只會看到自己的上課日期中間莫名跳過一週（實例：王登第 青少年進階班 9/26
  // 該課程場次已取消、但他是後來才報名，沒有這天的個人紀錄）。
  // 修法：對會員目前仍「有效在籍」（confirmed/leave/waitlist）的每個課程，查該課程全部已取消場次，
  // 凡是會員名下沒有對應紀錄（不論原因為何取消）的日期，補一筆合成的「停課」通知列——沿用既有
  // cancelReason:'closure' 判斷（前端「停課」清單只認這個值），語意上代表「這天沒有上到課」，
  // 不細分是休館停課還是店員一般取消場次（會員角度不需要分辨，都是「這天沒課」）。
  const activeCourseIds = [...new Set(enrollments.filter(e => ['confirmed', 'leave', 'waitlist'].includes(e.status)).map(e => e.courseId).filter(Boolean))];
  const closureNotices = [];
  if (activeCourseIds.length) {
    const sessionIdsHad = new Set(enrollments.map(e => e.sessionId).filter(Boolean));
    await Promise.all(activeCourseIds.map(async cid => {
      const cancelledSnap = await db.collection(SESSION_COLLECTION)
        .where('courseId', '==', cid).where('status', '==', 'cancelled')
        .select('date', 'startTime', 'endTime').get();
      if (cancelledSnap.empty) return;
      const sample = enrollments.find(e => e.courseId === cid); // 借用同課程既有紀錄的 courseName/gymId，不必另外查課程文件
      const datesNoticed = new Set(); // 同一天可能有多筆重複殘留的取消場次（如誤連按兩次新增場次），同課程同日期只補一則通知
      cancelledSnap.docs.forEach(d => {
        if (sessionIdsHad.has(d.id)) return; // 會員自己名下已有這場次的紀錄（不論狀態），不重複補通知
        const s = d.data();
        if (!s.date || datesNoticed.has(s.date)) return;
        datesNoticed.add(s.date);
        closureNotices.push({
          id: `closurenotice_${d.id}`, courseId: cid, courseName: sample?.courseName || '', gymId: sample?.gymId || null,
          memberId, sessionId: d.id, date: s.date, startTime: s.startTime || '', endTime: s.endTime || '',
          status: 'cancelled', cancelReason: 'closure', isMakeup: false, isTrial: false, isSyntheticClosureNotice: true,
          attendanceStatus: null, leaveLimit: courseMaxLeaves[cid] ?? RULE_DEFAULTS.maxLeaves,
          leaveUsed: usedByCourse[cid] || 0, leaveRemaining: Math.max(0, (courseMaxLeaves[cid] ?? RULE_DEFAULTS.maxLeaves) - (usedByCourse[cid] || 0)),
        });
      });
    }));
  }

  return [...enrollments.map(e => {
    // 插班學員 maxLeavesAllowed 覆蓋；否則用課程整期預設
    const leaveLimit = e.maxLeavesAllowed ?? courseMaxLeaves[e.courseId] ?? RULE_DEFAULTS.maxLeaves;
    const leaveUsed = usedByCourse[e.courseId] || 0;
    return {
      ...e,
      attendanceStatus: attendanceMap[e.sessionId] || null,
      leaveLimit,
      leaveUsed,
      leaveRemaining: Math.max(0, leaveLimit - leaveUsed),
    };
  }), ...closureNotices];
};

// ── 查詢會員補課資格 ──────────────────────────────────────────────
const getMemberMakeupRights = async (memberId) => {
  const db = getDb();
  const snap = await db.collection(MAKEUP_COLLECTION)
    .where('memberId', '==', memberId)
    .where('status', '==', 'available')
    .get();

  const today = dayjs();
  return snap.docs
    .map(d => ({ id: d.id, ...d.data() }))
    // 現金折抵（redemptionType:'cash_credit'，如無可補課時段改折抵費用）不是可到課補課的資格，
    // 不列入會員端「補課資格」（否則會誤以為可以點去約課）
    .filter(m => m.redemptionType !== 'cash_credit')
    .filter(m => !m.expiresAt || today.isBefore(dayjs(m.expiresAt.toDate())))
    .map(m => ({
      ...m,
      expiresAtFormatted: dayjs(m.expiresAt.toDate()).format('YYYY-MM-DD'),
      daysLeft: dayjs(m.expiresAt.toDate()).diff(today, 'day'),
    }));
};

// ── 開課前通知：櫃檯編輯草稿後手動發送給該梯次目前有效（非取消）報名者 ──────
// 完整比照 competitionService.js 的「賽前通知」（getParticipantEmails/sendCompetitionNotice）
// 移植：BCC 分批寄送、to 用該館 gyms.email 自寄避免洩漏會員信箱、寄送結果記在課程文件上。
// 課程參與者存在 courseRegistrations（一報名一筆 header，見 courseRegistrationService.js）而非
// competitionRegistrations，且 header 本身沒有 email 欄位（只有 contactPhone）——一般會員一律
// 退回查 members.email；訪客報名（isGuest，2026-07-30 公開報名頁）的 email 只存在
// courseEnrollments 逐場次副本的 contactEmail，故訪客另從那邊補（單一 where(courseId) 查詢、
// 記憶體比對，避免 courseId+memberId in[...] 複合索引風險）。
// Firestore Timestamp（原生實例／JSON-wire 的 {_seconds}）統一換算毫秒，供「只補寄新加入」的日期比較用
const _tsMillis = (v) => {
  if (!v) return 0;
  if (typeof v.toMillis === 'function') return v.toMillis();
  const sec = v._seconds ?? v.seconds;
  return sec ? sec * 1000 : 0;
};

// sinceDate：選填，只給定時提供才會被套用——只回傳 courseRegistrations header 建立於此時間點「之後」的報名者
// （用於「開課前通知」的「只補寄給新加入的人」，sinceDate 通常帶該課程既有的 lastNoticeSentAt）
const getCourseParticipantEmails = async (courseId, { sinceDate } = {}) => {
  const db = getDb();
  const sinceMs = sinceDate ? _tsMillis(sinceDate) : 0;
  const [regSnap, enrSnap] = await Promise.all([
    db.collection('courseRegistrations').where('courseId', '==', courseId)
      .select('memberId', 'memberName', 'status', 'isGuest', 'createdAt').get(),
    db.collection(ENROLLMENT_COLLECTION).where('courseId', '==', courseId)
      .select('memberId', 'contactEmail', 'isGuest').get(),
  ]);

  const guestEmailMap = {};
  enrSnap.docs.forEach(d => {
    const e = d.data();
    if (e.isGuest && e.contactEmail && !guestEmailMap[e.memberId]) guestEmailMap[e.memberId] = e.contactEmail;
  });

  const seenMember = new Set();
  const targets = [];
  regSnap.docs.forEach(d => {
    const h = d.data();
    if (h.status === 'cancelled') return;
    if (sinceMs && _tsMillis(h.createdAt) <= sinceMs) return; // 只補新：排除上次通知（含）以前就已報名的人
    if (seenMember.has(h.memberId)) return;
    seenMember.add(h.memberId);
    targets.push({ memberId: h.memberId, name: h.memberName || '', isGuest: !!h.isGuest });
  });

  const memberTargets = targets.filter(t => !t.isGuest);
  const emailByMember = {};
  if (memberTargets.length) {
    const docs = await db.getAll(...memberTargets.map(t => db.collection('members').doc(t.memberId)), { fieldMask: ['email'] });
    docs.forEach((d, i) => { if (d.exists) emailByMember[memberTargets[i].memberId] = d.data().email || null; });
  }

  const seenEmail = new Set();
  const list = [];
  targets.forEach(t => {
    const email = String((t.isGuest ? guestEmailMap[t.memberId] : emailByMember[t.memberId]) || '').trim().toLowerCase();
    if (!email || seenEmail.has(email)) return;
    seenEmail.add(email);
    list.push({ name: t.name, email });
  });
  return list;
};

const NOTICE_BCC_BATCH_SIZE = 40;
const sendCourseNotice = async ({ courseId, subject, html, staffId, staffName, onlyNew }) => {
  const db = getDb();
  const courseRef = db.collection(COURSE_COLLECTION).doc(courseId);
  const courseDoc = await courseRef.get();
  if (!courseDoc.exists) throw { code: 'NOT_FOUND', message: '查無此課程' };
  const course = courseDoc.data();
  if (!subject || !String(subject).trim()) throw { code: 'MISSING_SUBJECT', message: '請填寫信件主旨' };
  if (!html || !String(html).trim()) throw { code: 'MISSING_BODY', message: '請填寫信件內容' };

  // onlyNew：以此梯次上次成功發送的時間點為基準，只寄給那之後才報名的人；
  // 從未發送過（lastNoticeSentAt 不存在）沒有「舊/新」可分，視同一般全寄
  const sinceDate = onlyNew ? (course.lastNoticeSentAt || null) : null;
  const list = await getCourseParticipantEmails(courseId, { sinceDate });
  if (!list.length) {
    throw sinceDate
      ? { code: 'NO_RECIPIENTS', message: '目前沒有「上次通知後新加入」的學員可寄送' }
      : { code: 'NO_RECIPIENTS', message: '目前沒有可寄送的學員信箱（報名可能都還未填 email 或皆已取消）' };
  }

  let selfTo = process.env.FROM_EMAIL || 'noreply@redrocktaiwan.com';
  try {
    if (course.gymId) { const g = await db.collection('gyms').doc(course.gymId).get(); if (g.exists && g.data().email) selfTo = g.data().email; }
  } catch (e) {}

  const emailService = require('./emailService');
  const emails = list.map(x => x.email);
  let sentBatches = 0, failedBatches = 0;
  const errors = [];
  for (let i = 0; i < emails.length; i += NOTICE_BCC_BATCH_SIZE) {
    const batch = emails.slice(i, i + NOTICE_BCC_BATCH_SIZE);
    const r = await emailService.sendEmail({ to: selfTo, bcc: batch, subject, html });
    if (r && !r.error) sentBatches++; else { failedBatches++; errors.push(r?.error || 'unknown error'); }
  }
  await courseRef.update({
    lastNoticeSentAt: new Date(), lastNoticeSentBy: staffId || null, lastNoticeSentByName: staffName || '',
    lastNoticeSubject: subject, lastNoticeRecipientCount: emails.length,
  });
  if (failedBatches > 0) throw { code: 'SEND_FAILED', message: `寄送失敗：${errors.join('; ')}`, recipientCount: emails.length, batchesSent: sentBatches, batchesFailed: failedBatches };
  return { recipientCount: emails.length, batchesSent: sentBatches, batchesFailed: failedBatches };
};

// 多梯次一次發送同一份開課通知（如小蜘蛛人一次要發 10 個梯次，避免逐梯次重複操作）。
// 各梯次名單各自套用 onlyNew 篩選（各梯次的 lastNoticeSentAt 不同，各自的「上次通知後」基準也不同）後
// 合併去重（同一人若橫跨多個選定梯次只收一封）一次寄出；只更新「這次真的有找到收件人」的梯次
// 的 lastNoticeSentAt，0 人梯次維持原本的最後發送時間點，避免之後「只補新」的判斷基準被平白往後推。
const sendCourseNoticeBatch = async ({ courseIds, subject, html, staffId, staffName, onlyNew }) => {
  const db = getDb();
  if (!Array.isArray(courseIds) || !courseIds.length) throw { code: 'MISSING_COURSES', message: '請至少選擇一個梯次' };
  if (!subject || !String(subject).trim()) throw { code: 'MISSING_SUBJECT', message: '請填寫信件主旨' };
  if (!html || !String(html).trim()) throw { code: 'MISSING_BODY', message: '請填寫信件內容' };

  const courseRefs = courseIds.map(id => db.collection(COURSE_COLLECTION).doc(id));
  const courseDocs = await db.getAll(...courseRefs);
  const missing = courseDocs.filter(d => !d.exists);
  if (missing.length) throw { code: 'NOT_FOUND', message: `查無課程：${missing.map(d => d.id).join(', ')}` };

  const seenEmail = new Set();
  const mergedList = [];
  // perCourseCount：該課程「自己這次應收到通知的人數」（未跨梯次去重），供 lastNoticeRecipientCount 稽核欄位、
  // 以及「這梯次是否真的有被涵蓋到、要不要更新 lastNoticeSentAt」判斷用——刻意不用「對合併清單的新增貢獻數」，
  // 否則同一人若橫跨兩個選定梯次，被去重排除掉的那個梯次會誤判成「這次沒人收到」而不更新時間點
  const perCourseCount = {};
  for (let i = 0; i < courseIds.length; i++) {
    const courseId = courseIds[i];
    const course = courseDocs[i].data();
    const sinceDate = onlyNew ? (course.lastNoticeSentAt || null) : null;
    const list = await getCourseParticipantEmails(courseId, { sinceDate });
    perCourseCount[courseId] = list.length;
    list.forEach(x => {
      if (seenEmail.has(x.email)) return;
      seenEmail.add(x.email);
      mergedList.push(x);
    });
  }
  if (!mergedList.length) {
    throw onlyNew
      ? { code: 'NO_RECIPIENTS', message: '所選梯次目前沒有「上次通知後新加入」的學員可寄送' }
      : { code: 'NO_RECIPIENTS', message: '所選梯次目前沒有可寄送的學員信箱（報名可能都還未填 email 或皆已取消）' };
  }

  // selfTo：純寄件顯示欄位（BCC 收件人彼此看不到）——取第一個有設定館別信箱的梯次
  let selfTo = process.env.FROM_EMAIL || 'noreply@redrocktaiwan.com';
  try {
    const firstGymId = courseDocs.find(d => d.exists && d.data().gymId)?.data()?.gymId;
    if (firstGymId) { const g = await db.collection('gyms').doc(firstGymId).get(); if (g.exists && g.data().email) selfTo = g.data().email; }
  } catch (e) {}

  const emailService = require('./emailService');
  const emails = mergedList.map(x => x.email);
  let sentBatches = 0, failedBatches = 0;
  const errors = [];
  for (let i = 0; i < emails.length; i += NOTICE_BCC_BATCH_SIZE) {
    const batch = emails.slice(i, i + NOTICE_BCC_BATCH_SIZE);
    const r = await emailService.sendEmail({ to: selfTo, bcc: batch, subject, html });
    if (r && !r.error) sentBatches++; else { failedBatches++; errors.push(r?.error || 'unknown error'); }
  }

  const now = new Date();
  const writeBatch = db.batch();
  courseIds.forEach(courseId => {
    if (!perCourseCount[courseId]) return; // 這梯次這次沒找到任何收件人——不更新，避免把「上次通知」基準平白往後推
    writeBatch.update(db.collection(COURSE_COLLECTION).doc(courseId), {
      lastNoticeSentAt: now, lastNoticeSentBy: staffId || null, lastNoticeSentByName: staffName || '',
      lastNoticeSubject: subject, lastNoticeRecipientCount: perCourseCount[courseId],
    });
  });
  await writeBatch.commit();

  if (failedBatches > 0) throw { code: 'SEND_FAILED', message: `寄送失敗：${errors.join('; ')}`, recipientCount: emails.length, batchesSent: sentBatches, batchesFailed: failedBatches };
  return { recipientCount: emails.length, batchesSent: sentBatches, batchesFailed: failedBatches, courseCount: courseIds.length, perCourseCount };
};

module.exports = {
  notifyTrialPaidToCoaches,
  RULE_DEFAULTS, resolveRules, getCategoryOf,
  createWeeklySessions,
  updateSession,
  createCourse,
  createSession,
  enrollCourse,
  issueCourseEntryTicket,
  verifyCoursePartnerGym,
  requestLeave,
  cancelLeave,
  precheckCancelLeave,
  cancelMakeup,
  cancelWorkshopEnrollment,
  closureCancelSession,
  resendClosureNotices,
  reconcileMakeupEntitlement,
  issueManualMakeupCredit,
  promoteWaitlist,
  promoteWaitlistForCourse,
  getAlumniGroupMap, sameAlumniScope,
  trialPaymentDeadline,
  sweepExpiredTrialPayments,
  cancelCourseEnrollments,
  sweepExpiredCoursePayments,
  enrollMakeup,
  markAttendance,
  markTodayCourseAttendanceOnEntry,
  getSessionRoster,
  getCourses,
  invalidateCoursesCache,
  getCoursesCacheVersion,
  getCoursesByCategory,
  computeCourseFeeForMember,
  computeWeeklyCourseFee,
  computeWorkshopRefund,
  DEFAULT_WORKSHOP_REFUND_TIERS,
  getEffectiveTrialPrice,
  computeAlumniStatus,
  getSessions,
  getMakeupCandidateSessions,
  getTrialSessions,
  enrollTrial,
  removeTrialEnrollment,
  setSessionSubstitute,
  clearSessionSubstitute,
  getMemberEnrollments,
  getMemberMakeupRights,
  getCourseParticipantEmails,
  sendCourseNotice,
  sendCourseNoticeBatch,
};
