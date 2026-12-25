/**
 * 比賽報名 Service
 *
 * 設計重點：
 * - 每場賽事可自訂組別(divisions)與報名表單欄位(customFields)
 * - 每次報名需簽署獨立的風險聲明書（與日常waiver完全無關，每次報名都要重新簽）
 * - 未滿18歲需家長共同簽署，沿用既有waiver的家長遠端簽署機制（連結+72小時效期）
 * - 報名完成（含家長簽署，若需要）後，立即webhook通知對應的計分系統
 * - 計分系統二選一：rating_system 或 competition_management_v2，建賽事時指定
 * - webhookUrl 若未設定，僅記錄為 skipped，不會報錯，待對方提供網址後可直接補上啟用
 */
const { taiwanToday } = require('../utils/taiwanDate');
const { getDb, COLLECTIONS } = require('../config/firebase');
const { v4: uuidv4 } = require('uuid');
const dayjs = require('dayjs');
const { uploadSignature } = require('./waiverService');

const SCORING_SYSTEMS = ['rating_system', 'competition_management_v2'];

// ── 年齡相關判定（後端權威）：一律以「比賽當天」（competition.eventDate）為基準，不是報名當下 ──
// isMinor（未滿18歲）＝要不要卡法定代理人簽名；isChild（未滿 childAgeLimit，預設15、賽事可覆寫）＝收費門檻。
// 無 eventDate（理論上不會發生，賽事必填）才退回報名當天當基準，避免完全無法計算。
const computeCompetitionAgeInfo = (birthday, competition) => {
  const refDate = competition?.eventDate ? dayjs(competition.eventDate) : dayjs();
  const age = birthday ? refDate.diff(dayjs(birthday), 'year') : null;
  const childAgeLimit = (competition?.fees && competition.fees.childAgeLimit) || 15;
  return {
    age,
    isChild: age !== null && age < childAgeLimit,
    isMinor: age !== null && age < 18,
  };
};

// ── 兒童賽「當期學員」判定（後端權威）──
// 當期學員＝目前有「正式報名（status:confirmed，不含補課/試上）」且該週課「進行中」（課程未取消/未停用、
// startDate <= 今天 <= endDate，日期欄位缺漏視為不設限）的會員。工作坊（優惠試上、按摩等單場活動）不算。
// 訪客（guest_ 前綴，無會員帳號）一律視為非學員。
const isCurrentCourseStudent = async (memberId) => {
  if (!memberId || String(memberId).startsWith('guest_')) return false;
  const db = getDb();
  const today = taiwanToday();
  const snap = await db.collection('courseEnrollments')
    .where('memberId', '==', memberId).where('status', '==', 'confirmed')
    .select('courseId', 'isMakeup', 'isTrial').get();
  const courseIds = [...new Set(snap.docs.map(d => d.data()).filter(e => !e.isMakeup && !e.isTrial).map(e => e.courseId).filter(Boolean))];
  if (courseIds.length === 0) return false;
  const docs = await db.getAll(...courseIds.map(id => db.collection('courses').doc(id)));
  return docs.some(d => {
    if (!d.exists) return false;
    const c = d.data();
    return c.type !== 'workshop' && c.status !== 'cancelled' && c.isActive !== false
      && (!c.startDate || c.startDate <= today) && (!c.endDate || c.endDate >= today);
  });
};

// ── 報名費計算（後端權威，單一真相）：報名/改表/逾期重報/會員報名前預覽 quote 皆呼叫此函式，
// 避免各處各自複製一份折扣邏輯導致日後改動漏同步（曾發生：會員報名頁預覽金額忘了套隊員折扣，
// 已送出報名的後端計算是對的，只有「送出前顯示給會員看」的畫面漏算，讓隊員誤以為沒打折）。
// 折扣（不疊加，擇優取較低價）：攀岩隊員 9 折 vs 友館折扣（心流/爬森等，會員宣告→櫃檯人工核對）。
// ── 身份收費賽（tiered，如攀岩隊模擬賽）：依報名者身份取最優惠的一級 ──
// 免費／100／300／400 等五級價格由賽事 fees 設定（tierTeam／tierVip／tierStudentPass／tierPartnerTeam／tierOther）：
//   team＝當期紅石攀岩隊隊員、vip＝紅石 VIP、student_pass＝進行中課程學員或有效 90 日票／半年票會員、
//   partner_team＝友館（心流、爬森）攀岩隊員（會員自己選友館，費用先套該級、標待核對，櫃檯比對名單，不符改回其他級）、
//   other＝以上皆非（訪客一律此級，除非自選友館）。可疊的資格取最低價（不疊加）。
const TIER_LABEL = { staff: '員工', team: '攀岩隊員', vip: 'VIP', student_pass: '課程學員／90日票以上會員', partner_team: '友館攀岩隊員', other: '一般' };
// 員工身份（2026-12-04）：啟用中的正職／兼職員工報名身份收費賽一律免費（不需在賽事另設價格）。
// 員工帳號與會員帳號沒有直接連結，用「會員手機＝員工手機」比對（會員電話本身不可改）；管理員帳號不算。
const isActiveStaffMemberById = async (memberId) => {
  const db = getDb();
  const mDoc = await db.collection(COLLECTIONS.MEMBERS).doc(memberId).get();
  // 子帳號（家庭成員）與家長共用手機，不能因家長是員工就當員工
  if (mDoc.exists && mDoc.data().isChildAccount === true) return false;
  const phone = mDoc.exists ? String(mDoc.data().phone || '').trim() : '';
  if (!phone) return false;
  const { phoneVariants } = require('./memberService');
  const snap = await db.collection('staff').where('phone', 'in', phoneVariants(phone)).get();
  return snap.docs.some(d => {
    const x = d.data();
    return x.isActive !== false && ['full_time', 'part_time'].includes(x.role);
  });
};
const hasActiveLongPass = async (memberId) => {
  const snap = await getDb().collection('memberPasses').where('memberId', '==', memberId).get();
  const today = taiwanToday();
  return snap.docs.some(d => {
    const p = d.data();
    return p.status === 'active' && (!p.endDate || p.endDate >= today) && /90日|半年/.test(String(p.passTypeName || ''));
  });
};
const computeTieredFee = async ({ competition, birthday, memberId, partnerGymId }) => {
  const fees = competition.fees || {};
  const ageInfo = computeCompetitionAgeInfo(birthday, competition);
  const price = (k) => {
    const v = fees[k];
    if (v == null || v === '' || !(Number(v) >= 0)) throw { code: 'FEES_NOT_CONFIGURED', message: '此賽事尚未完成各身份收費設定，請洽館方' };
    return Number(v);
  };
  const cands = [{ tier: 'other', fee: price('tierOther') }];
  const isGuest = !memberId || String(memberId).startsWith('guest_');
  if (!isGuest) {
    try {
      if (await isActiveStaffMemberById(memberId)) cands.push({ tier: 'staff', fee: 0 });
    } catch (e) { /* 比對失敗就當不是員工，不影響其他身份 */ }
    try {
      const mDoc = await getDb().collection(COLLECTIONS.MEMBERS).doc(memberId).get();
      const { isActiveTeamMember } = require('./teamMemberService');
      if (mDoc.exists && isActiveTeamMember(mDoc.data())) cands.push({ tier: 'team', fee: price('tierTeam') });
    } catch (e) { if (e.code === 'FEES_NOT_CONFIGURED') throw e; }
    try {
      const { checkVip } = require('./checkin/eligibility');
      if (await checkVip(memberId)) cands.push({ tier: 'vip', fee: price('tierVip') });
    } catch (e) { if (e.code === 'FEES_NOT_CONFIGURED') throw e; }
    try {
      if ((await isCurrentCourseStudent(memberId)) || (await hasActiveLongPass(memberId))) cands.push({ tier: 'student_pass', fee: price('tierStudentPass') });
    } catch (e) { if (e.code === 'FEES_NOT_CONFIGURED') throw e; }
  }
  let partnerGymName = null;
  if (partnerGymId) {
    try {
      const pgDoc = await getDb().collection('systemSettings').doc('partnerGyms').get();
      const list = pgDoc.exists && Array.isArray(pgDoc.data().gyms) ? pgDoc.data().gyms : [];
      const hit = list.find(g => g.id === partnerGymId);
      if (hit) { partnerGymName = hit.name; cands.push({ tier: 'partner_team', fee: price('tierPartnerTeam') }); }
    } catch (e) { if (e.code === 'FEES_NOT_CONFIGURED') throw e; }
  }
  const order = ['staff', 'team', 'vip', 'student_pass', 'partner_team', 'other'];
  const win = cands.reduce((a, b) => (b.fee < a.fee || (b.fee === a.fee && order.indexOf(b.tier) < order.indexOf(a.tier))) ? b : a);
  const hasInsurance = competition.hasInsurance !== false;
  const insuranceFee = (!hasInsurance || win.fee === 0) ? 0
    : (ageInfo.isChild ? (fees.insuranceChild ?? 118) : (fees.insuranceAdult ?? 261));
  return {
    isEarlyBird: false, isChild: ageInfo.isChild, isMinor: ageInfo.isMinor,
    baseFee: price('tierOther'), insuranceFee, competitionType: 'tiered', isStudent: null, hasInsurance,
    tier: win.tier, tierLabel: TIER_LABEL[win.tier],
    registrationFee: win.fee,
    teamDiscountApplied: false,
    partnerGymApplied: win.tier === 'partner_team', partnerGymName: win.tier === 'partner_team' ? partnerGymName : null,
  };
};
const assertTieredFees = (competitionType, fees) => {
  if (competitionType !== 'tiered') return;
  const ok = (v) => v !== undefined && v !== null && v !== '' && Number(v) >= 0;
  if (!fees || !['tierTeam', 'tierVip', 'tierStudentPass', 'tierPartnerTeam', 'tierOther'].every(k => ok(fees[k]))) {
    throw { code: 'TIER_FEES_REQUIRED', message: '身份收費賽請設定五個身份的費用（隊員／VIP／課程學員或90日票／友館隊員／其他）' };
  }
};

const computeCompetitionFee = async ({ competition, birthday, memberId, partnerGymId }) => {
  if (competition.competitionType === 'tiered') return computeTieredFee({ competition, birthday, memberId, partnerGymId });
  const fees = competition.fees || {};
  const todayStr = taiwanToday();
  const isKidsComp = competition.competitionType === 'kids';
  // 兒童賽：不分成人/兒童身份，只分「當期學員／非當期學員」；攀岩隊/友館折扣不適用。
  // 早鳥規則與一般賽相同：有設早鳥截止日且今天 <= 截止日才算早鳥；沒設截止日＝全部沒有早鳥優惠。
  const isEarlyBird = !!(competition.earlyBirdDeadline && todayStr <= competition.earlyBirdDeadline);
  const ageInfo = computeCompetitionAgeInfo(birthday, competition);
  const isChild = ageInfo.isChild;
  const isMinor = ageInfo.isMinor;
  let baseFee, isStudent = null;
  if (isKidsComp) {
    isStudent = await isCurrentCourseStudent(memberId);
    const regularRaw = isStudent ? fees.kidsStudent : fees.kidsNonStudent;
    const earlyRaw = isStudent ? fees.kidsStudentEarlyBird : fees.kidsNonStudentEarlyBird;
    // 早鳥期間且有填早鳥價才用早鳥價；沒填早鳥價就沿用一般價
    const raw = (isEarlyBird && earlyRaw != null && earlyRaw !== '') ? earlyRaw : regularRaw;
    if (raw == null || raw === '' || !(Number(raw) >= 0)) {
      throw { code: 'FEES_NOT_CONFIGURED', message: '此兒童賽尚未設定學員價／非學員價，請洽館方' };
    }
    baseFee = Number(raw);
  } else {
    baseFee = isChild
      ? (isEarlyBird ? fees.childEarlyBird : fees.childRegular) || 950
      : (isEarlyBird ? fees.adultEarlyBird : fees.adultRegular) || 1100;
  }
  // 賽事可設定「無保險」（hasInsurance:false，如兒童抱石賽）→ 保險費 0；舊賽事無此欄位＝有保險
  const hasInsurance = competition.hasInsurance !== false;
  const insuranceFee = !hasInsurance ? 0 : ((isChild || isKidsComp) ? (fees.insuranceChild ?? 118) : (fees.insuranceAdult ?? 261));

  let teamFee = baseFee, teamOk = false;
  if (memberId && !isKidsComp) {
    try {
      const { isActiveTeamMember, applyTeamDiscount, TEAM_DISCOUNT_MIN_AMOUNT } = require('./teamMemberService');
      const mDoc = await getDb().collection(COLLECTIONS.MEMBERS).doc(memberId).get();
      if (mDoc.exists && isActiveTeamMember(mDoc.data())) {
        // 賽事自己的「隊員折扣」費率（fees.teamMemberDiscount，如 0.9=9折）優先；未設/無效才退回系統預設 9 折。
        // 費率 >= 1 視為此賽事不給隊員折扣。最低適用金額等規則沿用 applyTeamDiscount。
        const rate = Number(fees.teamMemberDiscount);
        if (fees.teamMemberDiscount != null && fees.teamMemberDiscount !== '' && Number.isFinite(rate) && rate > 0) {
          if (rate < 1 && baseFee >= TEAM_DISCOUNT_MIN_AMOUNT) { teamFee = Math.round(baseFee * rate); teamOk = true; }
        } else {
          const r = applyTeamDiscount(baseFee, true);
          teamFee = r.discounted; teamOk = r.applied;
        }
      }
    } catch (e) { /* 查無會員不影響計算 */ }
  }
  let partnerFee = baseFee, partnerOk = false, partnerGymName = null;
  const partnerRate = Number(fees.partnerGymDiscount);
  if (!isKidsComp && partnerGymId && partnerRate > 0 && partnerRate < 1) {
    try {
      const pgDoc = await getDb().collection('systemSettings').doc('partnerGyms').get();
      const list = pgDoc.exists && Array.isArray(pgDoc.data().gyms) ? pgDoc.data().gyms : [];
      const hit = list.find(g => g.id === partnerGymId);
      if (hit) { partnerFee = Math.round(baseFee * partnerRate); partnerOk = true; partnerGymName = hit.name; }
    } catch (e) { /* 讀取失敗不套友館折扣 */ }
  }
  const cands = [{ fee: baseFee, kind: 'none' }];
  if (teamOk) cands.push({ fee: teamFee, kind: 'team' });
  if (partnerOk) cands.push({ fee: partnerFee, kind: 'partner' });
  const win = cands.reduce((a, b) => (b.fee < a.fee ? b : a));

  return {
    isEarlyBird, isChild, isMinor, baseFee, insuranceFee,
    competitionType: isKidsComp ? 'kids' : 'standard', isStudent, hasInsurance,
    registrationFee: win.fee,
    teamDiscountApplied: win.kind === 'team',
    partnerGymApplied: win.kind === 'partner',
    partnerGymName,
  };
};

// ══════════════════════════════════════════════════════
// 賽事管理
// ══════════════════════════════════════════════════════

const assertKidsFees = (competitionType, fees) => {
  if (competitionType !== 'kids') return;
  const ok = (v) => v !== undefined && v !== null && v !== '' && Number(v) >= 0;
  if (!fees || !ok(fees.kidsStudent) || !ok(fees.kidsNonStudent)) {
    throw { code: 'KIDS_FEES_REQUIRED', message: '兒童賽請設定「當期學員價」與「非當期學員價」' };
  }
};

const createCompetition = async ({ name, description, gymId, registrationStart, registrationEnd, earlyBirdDeadline, eventDate, eventStartTime, divisions, customFields, waiverContent, scoringSystem, webhookUrl, fees, refundPolicies, status, paymentDeadlineDays, competitionType, hasInsurance, staffId }) => {
  if (!SCORING_SYSTEMS.includes(scoringSystem)) {
    throw { code: 'INVALID_SCORING_SYSTEM', message: 'scoringSystem 必須為 rating_system 或 competition_management_v2' };
  }
  if (!Array.isArray(divisions) || divisions.length === 0) {
    throw { code: 'INVALID_DIVISIONS', message: '請至少設定一個組別' };
  }

  assertKidsFees(competitionType, fees);
  assertTieredFees(competitionType, fees);
  const db = getDb();
  const id = uuidv4();
  const now = new Date();
  const competition = {
    id, name, description: description || '',
    hasInsurance: hasInsurance !== false, // 是否有保險（false＝隱藏保險費/身分證等保險相關欄位、不收保險費）
    competitionType: ['kids', 'tiered'].includes(competitionType) ? competitionType : 'standard', // standard=一般賽（成人/兒童、早鳥）；kids=兒童賽（當期學員/非當期學員價）
    gymId: gymId || null,
    registrationStart, registrationEnd, eventDate,
    eventStartTime: eventStartTime || null, // 比賽開始時間 HH:MM（選填；供賽前10分鐘自動開啟計分，未填預設 09:00）
    earlyBirdDeadline: earlyBirdDeadline || null,
    divisions: divisions.map(d => ({
      id: d.id || uuidv4(),
      name: d.name,
      maxParticipants: d.maxParticipants || 40,
      waitlistMax: d.waitlistMax || 5,
    })),
    // 費用設定
    fees: fees || {
      adultEarlyBird: 990, adultRegular: 1100,
      childEarlyBird: 840, childRegular: 950,
      teamMemberDiscount: 0.9,
      childAgeLimit: 15, // 幾歲以下算兒童
      insuranceAdult: 261, insuranceChild: 118, // 保險費（開發票/記營收時從報名費中扣除，不算館內收入）
    },
    // 繳款期限：報名日 + N 天內須完成繳費（含臨櫃繳款），逾期由排程自動剔除名單。預設 3 天。
    paymentDeadlineDays: (paymentDeadlineDays === undefined || paymentDeadlineDays === null || paymentDeadlineDays === '') ? 3 : Math.max(1, parseInt(paymentDeadlineDays) || 3),
    // 退費政策（多組截止日+退款計算）
    refundPolicies: refundPolicies || [],
    customFields: (customFields || []).map(f => ({
      key: f.key, label: f.label, type: f.type || 'text', required: !!f.required, options: f.options || null, placeholder: f.placeholder || null,
    })),
    waiverContent: waiverContent || { zh: '', en: '' },
    scoringSystem,
    webhookUrl: webhookUrl || null,
    status: status || 'draft',
    createdBy: staffId, createdAt: now, updatedAt: now,
  };
  await db.collection(COLLECTIONS.COMPETITIONS).doc(id).set(competition);
  if (competition.status === 'open') competition.autoScoringSync = await maybeAutoStartScoring(competition);
  return competition;
};

// 開放報名時自動對接（2026-12-20）：賽事狀態變成 open、計分系統為 V2 且尚未對接 → 自動建立計分系統賽事並啟用同步。
// 失敗不影響賽事本身，錯誤記在賽事文件 autoScoringSyncError，員工端仍可手動按「開始與計分系統對接」重試。
const maybeAutoStartScoring = async (competition) => {
  try {
    if (!competition || competition.status !== 'open' || competition.scoringSystem !== 'competition_management_v2' || competition.scoringSyncEnabled) return null;
    const r = await startScoringSync(competition.id);
    await getDb().collection(COLLECTIONS.COMPETITIONS).doc(competition.id).update({ autoScoringSyncAt: new Date(), autoScoringSyncError: null });
    return { ok: true, ...r };
  } catch (e) {
    const msg = (e && (e.message || e.code)) || String(e);
    console.error('[計分系統] 開放報名自動對接失敗', competition && competition.id, msg);
    try { await getDb().collection(COLLECTIONS.COMPETITIONS).doc(competition.id).update({ autoScoringSyncError: String(msg).slice(0, 200), autoScoringSyncAt: new Date() }); } catch (e2) { /* 略過 */ }
    return { ok: false, error: msg };
  }
};

// 管理員手動「開始與計分系統對接」：建/取得計分系統賽事 + 啟用同步 + 把目前所有正取名單推過去
const startScoringSync = async (competitionId) => {
  const db = getDb();
  const { syncCompEvent, syncAllAthletes, isCompScoring } = require('./competitionSyncService');
  const ref = db.collection(COLLECTIONS.COMPETITIONS).doc(competitionId);
  const doc = await ref.get();
  if (!doc.exists) throw { code: 'NOT_FOUND', message: '找不到此賽事' };
  let competition = { id: competitionId, ...doc.data() };
  if (!isCompScoring(competition)) throw { code: 'NOT_COMP_SCORING', message: '此賽事的計分系統不是「紅石賽事管理 V2」，無法對接' };
  const ev = await syncCompEvent(competition);
  if (ev.status === 'skipped') throw { code: 'COMP_NOT_CONFIGURED', message: ev.reason || '計分系統尚未設定金鑰' };
  const compDocId = ev.compDocId;
  await ref.update({ compDocId, scoringSyncEnabled: true, scoringSyncStartedAt: new Date() });
  competition = { ...competition, compDocId, scoringSyncEnabled: true };
  // 推送目前所有正取報名（批次：讀一次 + 寫一次，避免逐一跨專案往返造成慢/timeout）
  const regs = await getCompetitionRegistrations(competitionId);
  const confirmed = regs.filter(r => r.status === 'confirmed');
  const res = await syncAllAthletes(competition, confirmed);
  // 回寫各報名的 webhookStatus（批次）
  const now = new Date();
  const okAll = !res.failed;
  const batch = db.batch();
  confirmed.forEach(reg => batch.update(
    db.collection(COLLECTIONS.COMPETITION_REGISTRATIONS).doc(reg.id),
    { webhookStatus: okAll ? 'sent' : 'failed', webhookSentAt: okAll ? now : null, webhookError: res.error || null }
  ));
  if (confirmed.length) await batch.commit();
  return { compDocId, synced: res.synced, failed: res.failed, totalConfirmed: confirmed.length };
};

// 賽事已結束、計分系統已回寫成績（見 competitionSyncService.pullFinalResults）→ 拉回 RedRock
// 自己的報名紀錄（result 欄位：組別名次/參賽人數），供會員「我的紀錄」查看。批次讀+批次寫；
// 用 competitionId 二次核對每筆報名，理論上不會不符（origId 本就來自本場報名 id），純防呆。
const syncFinalResults = async (competitionId) => {
  const db = getDb();
  const { pullFinalResults, isCompScoring } = require('./competitionSyncService');
  const ref = db.collection(COLLECTIONS.COMPETITIONS).doc(competitionId);
  const doc = await ref.get();
  if (!doc.exists) throw { code: 'NOT_FOUND', message: '找不到此賽事' };
  const competition = { id: competitionId, ...doc.data() };
  if (!isCompScoring(competition)) throw { code: 'NOT_COMP_SCORING', message: '此賽事的計分系統不是「紅石賽事管理 V2」，無法拉取成績' };
  const pull = await pullFinalResults(competition);
  if (pull.error) throw { code: 'PULL_FAILED', message: pull.error };
  const ids = Object.keys(pull.results);
  if (!ids.length) return { updated: 0, skipped: 0 };
  const regDocs = await db.getAll(...ids.map(id => db.collection(COLLECTIONS.COMPETITION_REGISTRATIONS).doc(id)));
  const now = new Date();
  const batch = db.batch();
  let updated = 0, skipped = 0;
  regDocs.forEach(rd => {
    if (!rd.exists || rd.data().competitionId !== competitionId) { skipped++; return; }
    const r = pull.results[rd.id];
    batch.update(rd.ref, { result: { rank: r.rank, participantCount: r.participantCount, categoryName: r.categoryName, syncedAt: now } });
    updated++;
  });
  if (updated) await batch.commit();
  // 記錄「已完成成績回寫」於賽事文件本身（比照 sendCompetitionNotice 的 lastNoticeSentAt），
  // 供員工端按鈕改顯示「已完成成績回寫」（allowed 白名單不涵蓋此欄位、故直接 .update 寫入，
  // 不影響 updateCompetition 的欄位權限控管）。
  if (updated) await ref.update({ lastFinalResultsSyncedAt: now, lastFinalResultsSyncedCount: updated });
  return { updated, skipped };
};

const updateCompetition = async (competitionId, updates) => {
  const db = getDb();
  const ref = db.collection(COLLECTIONS.COMPETITIONS).doc(competitionId);
  const doc = await ref.get();
  if (!doc.exists) throw { code: 'NOT_FOUND', message: '找不到此賽事' };

  if (updates.scoringSystem && !SCORING_SYSTEMS.includes(updates.scoringSystem)) {
    throw { code: 'INVALID_SCORING_SYSTEM', message: 'scoringSystem 不正確' };
  }

  const oldDivisions = doc.data().divisions || [];
  const allowed = ['name', 'description', 'gymId', 'registrationStart', 'registrationEnd', 'earlyBirdDeadline', 'eventDate', 'eventStartTime',
    'divisions', 'customFields', 'waiverContent', 'scoringSystem', 'webhookUrl', 'status', 'fees', 'refundPolicies', 'paymentDeadlineDays', 'competitionType', 'hasInsurance'];
  const payload = { updatedAt: new Date() };
  allowed.forEach(f => { if (updates[f] !== undefined) payload[f] = updates[f]; });
  if (payload.hasInsurance !== undefined) payload.hasInsurance = payload.hasInsurance !== false;
  if (payload.competitionType !== undefined) payload.competitionType = ['kids', 'tiered'].includes(payload.competitionType) ? payload.competitionType : 'standard';
  {
    const mergedType = payload.competitionType ?? doc.data().competitionType;
    assertKidsFees(mergedType, payload.fees ?? doc.data().fees);
    assertTieredFees(mergedType, payload.fees ?? doc.data().fees);
  }
  if (payload.paymentDeadlineDays !== undefined) {
    payload.paymentDeadlineDays = (payload.paymentDeadlineDays === null || payload.paymentDeadlineDays === '') ? 3 : Math.max(1, parseInt(payload.paymentDeadlineDays) || 3);
  }

  await ref.update(payload);
  const merged = { id: competitionId, ...doc.data(), ...payload };
  // 已啟用對接的賽事改名 → 同步更新計分系統賽事名（不重建、不蓋設定）
  if (merged.scoringSyncEnabled && merged.scoringSystem === 'competition_management_v2' && merged.compDocId && updates.name) {
    try { const { syncCompEvent } = require('./competitionSyncService'); await syncCompEvent(merged); }
    catch (e) { console.error('[計分系統] 更新賽事名失敗', e.message); }
  }

  // 狀態改為開放報名 → 自動與新計分系統對接（已對接者略過）
  if (updates.status === 'open') merged.autoScoringSync = await maybeAutoStartScoring(merged);

  // 組別參賽名額增加 → 依候補順位自動遞補為正取（每個組別各自獨立比對新舊 maxParticipants；
  // 名額減少不處理，不會自動取消任何已正取的人）。promoteNextWaitlist 每次只補一位，
  // 故按增加的名額數迴圈呼叫；候補人數不足時該函式回傳 falsy，提早結束迴圈。
  let promotedCount = 0;
  if (Array.isArray(updates.divisions)) {
    for (const nd of updates.divisions) {
      const od = oldDivisions.find(d => d.id === nd.id);
      const oldMax = od ? (Number(od.maxParticipants) || 0) : 0;
      const newMax = Number(nd.maxParticipants) || 0;
      const increase = newMax - oldMax;
      for (let i = 0; i < increase; i++) {
        try {
          const promoted = await promoteNextWaitlist(competitionId, nd.id);
          if (!promoted) break;
          promotedCount++;
        } catch (e) { console.error('組別名額增加、候補遞補失敗', nd.id, e.message); break; }
      }
    }
  }
  merged.promotedCount = promotedCount;
  return merged;
};

const getCompetitions = async (status) => {
  const db = getDb();
  let ref = db.collection(COLLECTIONS.COMPETITIONS);
  if (status) ref = ref.where('status', '==', status);
  const snap = await ref.get();
  const comps = snap.docs
    .map(d => ({ id: d.id, ...d.data() }))
    .sort((a, b) => (b.createdAt?._seconds || 0) - (a.createdAt?._seconds || 0));
  // 各組即時報名數（正取/候補）→ 會員端顯示「剩 N 位/額滿」
  for (const c of comps) {
    try {
      // competitionRegistrations 平均 ~92KB/筆（內嵌簽名圖），此函式對每場賽事各查一次全部報名
      // 只為算正取/候補人數——只需 divisionId/status 兩個小欄位，加 .select() 避免簽名圖被白白
      // 傳輸。GET /competitions 是會員/員工兩端賽事清單頁共用的主要資料來源，中高頻。
      const regs = await db.collection(COLLECTIONS.COMPETITION_REGISTRATIONS)
        .where('competitionId', '==', c.id).select('divisionId', 'status').get();
      const byDiv = {};
      regs.docs.forEach(rd => {
        const r = rd.data();
        if (!byDiv[r.divisionId]) byDiv[r.divisionId] = { confirmed: 0, waitlist: 0 };
        if (r.status === 'confirmed') byDiv[r.divisionId].confirmed++;
        else if (r.status === 'waitlist') byDiv[r.divisionId].waitlist++;
      });
      c.divisions = (c.divisions || []).map(d => ({
        ...d,
        enrolledCount: byDiv[d.id]?.confirmed || 0,
        waitlistCount: byDiv[d.id]?.waitlist || 0,
      }));
    } catch (e) { /* 統計失敗不影響清單 */ }
  }
  return comps;
};

const getCompetition = async (competitionId) => {
  const db = getDb();
  const doc = await db.collection(COLLECTIONS.COMPETITIONS).doc(competitionId).get();
  if (!doc.exists) throw { code: 'NOT_FOUND', message: '找不到此賽事' };
  return { id: doc.id, ...doc.data() };
};

// ══════════════════════════════════════════════════════
// 報名（含風險聲明書簽署）
// ══════════════════════════════════════════════════════

// ── 補課券抵兒童賽：挑一張可用券 ──
// 可用＝status:available、未到期（報名當下）、非「現金折抵」類。指定 makeupRightId 就用該張（須屬於本人且可用）；
// 沒指定→停課券（closure）優先（比照 enrollMakeup），其次最早到期。
const pickAvailableMakeupRight = async (db, memberId, preferredId) => {
  const snap = await db.collection('courseMakeupRights').where('memberId', '==', memberId).get();
  const nowMs = Date.now();
  const list = snap.docs.map(d => ({ id: d.id, ...d.data() })).filter(r => {
    const exp = r.expiresAt?.toDate ? r.expiresAt.toDate().getTime() : (r.expiresAt ? new Date(r.expiresAt).getTime() : null);
    return r.status === 'available' && r.redemptionType !== 'cash_credit' && (exp == null || exp > nowMs);
  });
  if (preferredId) return list.find(r => r.id === preferredId) || null;
  const expMs = (r) => r.expiresAt?.toDate ? r.expiresAt.toDate().getTime() : Number.MAX_SAFE_INTEGER;
  list.sort((a, b) => ((b.source === 'closure') - (a.source === 'closure')) || (expMs(a) - expMs(b)));
  return list[0] || null;
};

// 報名取消/駁回 → 把當初抵費的補課券歸還（券還在效期內才還原成可用；已過期則作廢，不復活過期券）
const releaseMakeupRightForRegistration = async (db, reg, regId) => {
  if (!reg || !reg.makeupRightId) return null;
  const ref = db.collection('courseMakeupRights').doc(reg.makeupRightId);
  const d = await ref.get();
  if (!d.exists) return null;
  const r = d.data();
  if (r.status !== 'used' || r.usedCompetitionRegId !== regId) return null;
  const now = new Date();
  const expired = r.expiresAt?.toDate ? r.expiresAt.toDate().getTime() < now.getTime() : false;
  if (expired) {
    await ref.update({ status: 'cancelled', cancelReason: 'competition_cancelled_expired', updatedAt: now });
    return { restored: false, reason: 'expired' };
  }
  await ref.update({ status: 'available', usedAt: null, usedCompetitionId: null, usedCompetitionRegId: null, usedSessionId: null, updatedAt: now });
  return { restored: true };
};

const registerForCompetition = async ({
  competitionId, memberId, memberName, isMinor, birthday, divisionId,
  gender, phone, email,
  customFieldValues, signatureData, guardianSignature, parentEmail, parentName, parentPhone, parentRelation,
  // 保險用欄位
  idNumber, emergencyContact, emergencyRelation, emergencyPhone,
  // 比賽用欄位
  height, armSpan, isHonorary, memberNote, partnerGymId: _partnerGymIdParam,
  // 平常練習岩館（所有賽事必填，了解選手資訊）；兒童賽可用補課券抵費（useMakeup、選填指定 makeupRightId）
  practiceGym, useMakeup, makeupRightId,
  // 簽名當下的同意書快照（賽事沒填同意書時，前端顯示的是程式內建預設文字，由前端帶上來）
  waiverShownText, waiverLang, photoConsent,
  // 付款
  paymentDate, bankLastFive, bankName, paymentMethod, paidAmount,
  ip,
  // 訪客（免登入公開報名，見 POST /competitions/public/:id/register）：memberId 為 guest_<uuid> 佔位字串
  isGuest = false,
}) => {
  const db = getDb();
  const competition = await getCompetition(competitionId);
  // 友館折扣已停止（2026-10-07）：一般賽/兒童賽新報名一律不套用；只有「身份收費賽」可自選友館（友館攀岩隊員一級）
  const partnerGymId = competition.competitionType === 'tiered' ? (_partnerGymIdParam || null) : null;
  if (!String(practiceGym || '').trim()) {
    throw { code: 'MISSING_PRACTICE_GYM', message: '請填寫平常練習岩館' };
  }
  // 緊急聯絡人（姓名＋電話）所有賽事必填（2026-12-06：免註冊公開頁原標「選填」，金瑞琦等 4 筆兒童賽報名因此沒有；關係欄仍選填）
  if (!String(emergencyContact || '').trim() || !String(emergencyPhone || '').trim()) {
    throw { code: 'MISSING_EMERGENCY_CONTACT', message: '請填寫緊急聯絡人姓名與電話' };
  }

  if (competition.status !== 'open') {
    throw { code: 'REGISTRATION_CLOSED', message: '此賽事目前未開放報名' };
  }
  // 用台灣日期(UTC+8)判截止，避免伺服器 UTC 讓「截止日隔天 00:00–08:00」仍可報名
  const today = taiwanToday();
  if (competition.registrationEnd && today > competition.registrationEnd) {
    throw { code: 'REGISTRATION_ENDED', message: '報名期限已截止' };
  }
  if (competition.registrationStart && today < competition.registrationStart) {
    throw { code: 'REGISTRATION_NOT_STARTED', message: '報名尚未開始' };
  }
  if (!competition.divisions.some(d => d.id === divisionId)) {
    throw { code: 'INVALID_DIVISION', message: '組別不正確' };
  }

  // 重複報名擋（權威）：同會員同賽事已有有效（非取消）報名 → 不可重複；家庭其他成員不受影響
  const dupSnap = await db.collection(COLLECTIONS.COMPETITION_REGISTRATIONS || 'competitionRegistrations')
    .where('competitionId', '==', competitionId)
    .where('memberId', '==', memberId)
    .get();
  if (dupSnap.docs.some(d => d.data().status !== 'cancelled')) {
    throw { code: 'ALREADY_REGISTERED', message: `${memberName || '此會員'} 已報名此賽事` };
  }

  // 檢查組別人數上限
  const division = competition.divisions.find(d => d.id === divisionId);
  const existingSnap = await db.collection(COLLECTIONS.COMPETITION_REGISTRATIONS || 'competitionRegistrations')
    .where('competitionId', '==', competitionId)
    .where('divisionId', '==', divisionId)
    .where('status', 'in', ['confirmed', 'waitlist'])
    .get();
  const confirmedCount = existingSnap.docs.filter(d => d.data().status === 'confirmed').length;
  const waitlistCount = existingSnap.docs.filter(d => d.data().status === 'waitlist').length;
  const maxParticipants = division.maxParticipants || 40;
  const waitlistMax = division.waitlistMax || 5;
  if (confirmedCount >= maxParticipants && waitlistCount >= waitlistMax) {
    throw { code: 'DIVISION_FULL', message: '此組別已滿（含候補），無法報名' };
  }
  const isWaitlist = confirmedCount >= maxParticipants;

  // 計算費用（單一真相函式，年齡判定/折扣擇優皆在其中，與 quote 端點/其他改表路徑共用）
  const feeInfo = await computeCompetitionFee({ competition, birthday, memberId, partnerGymId });
  isMinor = feeInfo.isMinor; // 覆寫參數（後端權威，忽略呼叫端傳入值）
  const isChild = feeInfo.isChild;
  const isEarlyBird = feeInfo.isEarlyBird;
  const insuranceFee = feeInfo.insuranceFee;
  let registrationFee = feeInfo.registrationFee;
  const teamDiscountApplied = feeInfo.teamDiscountApplied;
  const partnerGymApplied = feeInfo.partnerGymApplied;
  const partnerGymName = feeInfo.partnerGymName;

  // 身份收費賽免費一級（費用 0 且非友館待核對）→ 免繳費、直接視為已收款
  const isFreeTier = feeInfo.competitionType === 'tiered' && registrationFee === 0 && !partnerGymApplied;
  // 補課券抵費（僅兒童賽、僅會員本人名下的可用券；實際「標記已使用」在下方寫入報名的同一個交易內，防雙重使用）
  let makeupRight = null;
  if (useMakeup) {
    if (competition.competitionType !== 'kids') throw { code: 'MAKEUP_NOT_ALLOWED', message: '此賽事不可使用補課券抵費' };
    if (isGuest || String(memberId).startsWith('guest_')) throw { code: 'MAKEUP_NOT_ALLOWED', message: '訪客無法使用補課券，請以會員帳號報名' };
    makeupRight = await pickAvailableMakeupRight(db, memberId, makeupRightId);
    if (!makeupRight) throw { code: 'NO_MAKEUP_RIGHT', message: '沒有可用的補課券（需未使用且報名時尚未到期）' };
  }

  // 必填：性別/生日/手機/Email（自動帶會員資料、會員資料缺漏由報名表補填；帶進計分系統與保險名冊）
  if (gender !== 'male' && gender !== 'female') {
    throw { code: 'MISSING_GENDER', message: '請選擇性別' };
  }
  if (!birthday) {
    throw { code: 'MISSING_BIRTHDAY', message: '請填寫生日' };
  }
  if (!phone || !String(phone).trim()) {
    throw { code: 'MISSING_PHONE', message: '請填寫手機號碼' };
  }
  if (!email || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(String(email).trim())) {
    throw { code: 'MISSING_EMAIL', message: '請填寫有效的 Email' };
  }
  if (paymentMethod === 'cash' && !paymentDate) {
    throw { code: 'MISSING_PAYMENT_DATE', message: '請填寫臨櫃繳款日期' };
  }
  if (paymentDate) {
    const maxDate = dayjs(taiwanToday()).add(3, 'day').format('YYYY-MM-DD');
    if (paymentDate < taiwanToday() || paymentDate > maxDate) {
      throw { code: 'INVALID_PAYMENT_DATE', message: '繳費日期須為報名日起 3 日內' };
    }
  }

  // 驗證必填自訂欄位
  for (const f of competition.customFields) {
    if (f.required && !customFieldValues?.[f.key]) {
      throw { code: 'MISSING_FIELD', message: `請填寫「${f.label}」` };
    }
  }

  const registrationId = uuidv4();
  const now = new Date();
  // 簽名上傳（失敗不阻斷報名）
  let memberSignatureUrl = null;
  try {
    memberSignatureUrl = await uploadSignature(`competition_${registrationId}`, 'member', signatureData);
  } catch (sigErr) { /* 簽名上傳失敗不影響報名，後續補簽 */ }
  // 未成年「現場法定代理人簽名」（報名表單同頁簽）：有簽即完成，不必再走 email 遠端
  let guardianSignatureUrl = null;
  if (isMinor && guardianSignature) {
    try {
      guardianSignatureUrl = await uploadSignature(`competition_${registrationId}`, 'guardian', guardianSignature);
    } catch (sigErr) {
      // 家長簽名存檔失敗＝整筆報名失敗（2026-11-10）：原本吞掉錯誤、報名照常成立卻停在「待法定代理人簽」且使用者看不到，
      // 現在改成明確失敗讓使用者重送（此時尚未寫入報名／未佔名額／未用補課券）。
      console.error('[比賽報名] 家長簽名存檔失敗:', sigErr.message);
      throw { code: 'GUARDIAN_SIGNATURE_SAVE_FAILED', message: '法定代理人簽名儲存失敗，請稍後重新送出' };
    }
  }

  const registration = {
    id: registrationId, competitionId, competitionName: competition.name,
    memberId, memberName, isGuest: !!isGuest, divisionId, divisionName: division.name,
    status: isWaitlist ? 'waitlist' : 'confirmed',
    waitlistPosition: isWaitlist ? waitlistCount + 1 : null,
    customFieldValues: customFieldValues || {},
    // 選手基本資料（必填；帶進計分系統/保險名冊/名單 CSV）
    gender, birthday: birthday || null,
    phone: String(phone).trim(), email: String(email).trim(),
    // 保險用欄位
    idNumber: idNumber || null,
    emergencyContact: emergencyContact || null,
    emergencyRelation: emergencyRelation || null,
    emergencyPhone: emergencyPhone || null,
    // 比賽欄位
    height: height || null,
    armSpan: armSpan || null,
    isHonorary: !!isHonorary,
    memberNote: memberNote || null,   // 會員報名備註（選填）
    // 友館折扣（會員宣告→櫃檯人工核對）：applied=已套折後價，pending=待核對
    partnerGym: partnerGymApplied ? partnerGymName : null,
    partnerGymId: partnerGymApplied ? (partnerGymId || null) : null,
    isPartnerGymDiscount: partnerGymApplied,
    partnerGymPending: partnerGymApplied,   // 核對通過後由員工清除

    isMinor: !!isMinor,
    // 費用（用補課券抵費：報名費/保費皆 0，originalFee 留原價供查帳）
    registrationFee: makeupRight ? 0 : registrationFee,
    tier: feeInfo.tier || null, // 身份收費賽：staff／team／vip／student_pass／partner_team／other
    originalFee: makeupRight ? registrationFee : null,
    insuranceFee: makeupRight ? 0 : insuranceFee, // 保費（成人/兒童，報名時鎖定；開發票/記營收從報名費扣除）
    isChild: !!isChild,
    isEarlyBird: !!isEarlyBird,
    isTeamDiscount: teamDiscountApplied,   // 攀岩隊員 9 折
    competitionType: feeInfo.competitionType, // standard | kids
    isCurrentStudent: feeInfo.isStudent,      // 兒童賽：報名當下是否為當期學員（一般賽為 null）

    // 付款
    paymentMethod: makeupRight ? 'makeup_credit' : (isFreeTier ? 'free_tier' : (paymentMethod || 'transfer')),
    paymentDate: makeupRight ? null : (paymentDate || null),
    bankLastFive: makeupRight ? null : (bankLastFive || null),
    memberPaidAmount: (!makeupRight && paidAmount) ? Number(paidAmount) : null, // 會員自填實際匯款金額
    bankName: makeupRight ? null : (bankName || null),
    paymentStatus: (makeupRight || isFreeTier) ? 'confirmed' : 'pending', // pending | confirmed | refunded
    paidAmount: (makeupRight || isFreeTier) ? 0 : null,
    paidAt: (makeupRight || isFreeTier) ? now : null,
    paidConfirmedBy: makeupRight ? 'system:makeup_credit' : (isFreeTier ? 'system:free_tier' : null),
    paidFree: !!isFreeTier,                // 身份收費賽的免費一級（隊員/VIP）：免繳費，取消不需退費帳號
    paidByMakeup: !!makeupRight,           // 以補課券抵費（免繳費；取消報名時券歸還）
    makeupRightId: makeupRight ? makeupRight.id : null,
    practiceGym: String(practiceGym).trim(),
    // 同意書快照：賽事有自訂內容時以後端的為準（不信前端），否則存前端顯示的預設全文
    waiverSnapshot: {
      source: competition.waiverContent?.zh ? 'competition' : 'default',
      text: competition.waiverContent?.zh || String(waiverShownText || '').slice(0, 20000),
      lang: competition.waiverContent?.zh ? 'zh' : (['zh', 'en', 'ja'].includes(waiverLang) ? waiverLang : null),
      photoConsent: !!photoConsent,
      savedAt: now,
    },
    memberSignatureUrl, memberSignedAt: now, memberSignedIp: ip || null,
    parentRequired: !!isMinor,
    // 未成年：現場法定代理人簽名（guardianSignature）→ 報名即完成；否則待 email 遠端簽署
    guardianSignatureUrl: guardianSignatureUrl || null,
    guardianSignedAt: guardianSignatureUrl ? now : null,
    isComplete: !isMinor || !!guardianSignatureUrl,
    webhookStatus: 'pending', webhookSentAt: null, webhookError: null,
    registeredAt: now,
  };

  // 備用遠端簽署連結的收件信箱：沒填家長 Email 時用報名帳號的 Email（會員 App 表單沒有家長 Email 欄位）
  if (isMinor && !guardianSignatureUrl && !parentEmail && email) parentEmail = email;

  if (isMinor && !guardianSignatureUrl) {
    const token = uuidv4();
    const expiry = dayjs().add(parseInt(process.env.WAIVER_PARENT_TOKEN_HOURS) || 72, 'hour').toDate();
    Object.assign(registration, {
      parentName: parentName || null, parentEmail, parentPhone: parentPhone || null, parentRelation: parentRelation || null,
      parentSignToken: token, parentSignTokenExpiry: expiry,
    });
  } else if (isMinor) {
    Object.assign(registration, {
      parentName: parentName || null, parentEmail: parentEmail || null,
      parentPhone: parentPhone || null, parentRelation: parentRelation || null,
    });
  }

  // 原子化容量判斷 + 寫入：交易內重新讀取計數，避免並發超賣（前面的檢查僅為快速失敗）
  const regRef = db.collection(COLLECTIONS.COMPETITION_REGISTRATIONS).doc(registrationId);
  await db.runTransaction(async (tx) => {
    // 權威去重（交易內原子，杜絕並發雙擊重複報名/重複收費）：同會員同賽事已有非取消報名 → 擋。
    // 上方 191 行的同款檢查僅為快速失敗（避免對明顯重複者先上傳簽名）；此處為權威把關。
    const dupTx = await tx.get(
      db.collection(COLLECTIONS.COMPETITION_REGISTRATIONS)
        .where('competitionId', '==', competitionId)
        .where('memberId', '==', memberId)
    );
    if (dupTx.docs.some(d => d.data().status !== 'cancelled')) {
      throw { code: 'ALREADY_REGISTERED', message: `${memberName || '此會員'} 已報名此賽事` };
    }
    const q = db.collection(COLLECTIONS.COMPETITION_REGISTRATIONS)
      .where('competitionId', '==', competitionId)
      .where('divisionId', '==', divisionId)
      .where('status', 'in', ['confirmed', 'waitlist']);
    const snap = await tx.get(q);
    const cCount = snap.docs.filter(d => d.data().status === 'confirmed').length;
    const wCount = snap.docs.filter(d => d.data().status === 'waitlist').length;
    if (cCount >= maxParticipants && wCount >= waitlistMax) {
      throw { code: 'DIVISION_FULL', message: '此組別已滿（含候補），無法報名' };
    }
    const willWaitlist = cCount >= maxParticipants;
    registration.status = willWaitlist ? 'waitlist' : 'confirmed';
    registration.waitlistPosition = willWaitlist ? wCount + 1 : null;
    // 政策（2026-09-09）：不再設自動取消用的繳款期限——sweepExpiredCompetitionPayments 已停止
    // 排程（比照課程 2026-07-27 政策、與陳君秀試上案例同一種誤傷風險考量），改一律人工在待收款
    // 頁確認/處理。competition.paymentDeadlineDays 設定值保留（供畫面顯示「請於 N 天內繳費」提醒
    // 用），只是不再據此寫入會觸發自動取消的 registration.paymentDeadline。
    if (makeupRight) {
      const mkRef = db.collection('courseMakeupRights').doc(makeupRight.id);
      const mkSnap = await tx.get(mkRef);
      if (!mkSnap.exists || mkSnap.data().status !== 'available') {
        throw { code: 'MAKEUP_RIGHT_USED', message: '這張補課券剛剛已被使用，請重新選擇' };
      }
      tx.update(mkRef, { status: 'used', usedAt: now, usedSessionId: null, usedCompetitionId: competitionId, usedCompetitionRegId: registrationId, updatedAt: now });
    }
    tx.set(regRef, registration);
    // 重新報名同賽事 → 舊的「已駁回」首頁通知一併消失（沿用上面已取得的 dupTx，含所有狀態，不多查一次）
    dupTx.docs.forEach(d => {
      const o = d.data();
      if (o.status === 'cancelled' && o.formRejected && !o.rejectedAlertDismissed) {
        tx.update(d.ref, { rejectedAlertDismissed: true });
      }
    });
  });

  if (isMinor && !guardianSignatureUrl && parentEmail) {
    // 未成年且未現場簽 → 寄法定代理人遠端簽署連結（備用路徑）
    const emailService = require('./emailService');
    try {
      await emailService.sendParentCompetitionWaiverLink({ memberName, competitionName: competition.name, parentEmail, parentName, token: registration.parentSignToken });
    } catch (e) {
      console.error('比賽報名家長簽署Email發送失敗（會員本人報名已成功保存）:', e.message);
    }
  } else if (registration.isComplete) {
    // 成年人、或未成年已現場簽 → 報名即完成，觸發webhook
    await sendWebhook(registrationId);
  }

  return registration;
};

// ── 家長遠端簽署比賽風險聲明書（沿用waiver的token機制）─────────────
const signParentCompetitionWaiver = async (token, signatureData, ip) => {
  const db = getDb();
  const snap = await db.collection(COLLECTIONS.COMPETITION_REGISTRATIONS)
    .where('parentSignToken', '==', token).limit(1).get();
  if (snap.empty) throw { code: 'INVALID_TOKEN', message: '連結無效或已過期' };

  const doc = snap.docs[0];
  const registration = doc.data();
  if (registration.isComplete) throw { code: 'ALREADY_SIGNED', message: '已完成簽署' };
  if (dayjs().isAfter(dayjs(registration.parentSignTokenExpiry.toDate ? registration.parentSignTokenExpiry.toDate() : registration.parentSignTokenExpiry))) {
    throw { code: 'TOKEN_EXPIRED', message: '連結已過期，請聯絡館方重新發送' };
  }

  const parentSignatureUrl = await uploadSignature(`competition_${doc.id}`, 'parent', signatureData);
  const now = new Date();
  await doc.ref.update({
    parentSignatureUrl, parentSignedAt: now, parentSignedIp: ip || null,
    isComplete: true,
    // 保留 parentSignToken / expiry：讓已簽後再點連結能查到並顯示「已完成簽署」
    //（重簽由上方 isComplete 擋 ALREADY_SIGNED）
  });

  await sendWebhook(doc.id);
  return { registrationId: doc.id };
};

// ══════════════════════════════════════════════════════
// Webhook 推送至計分系統
// ══════════════════════════════════════════════════════

const sendWebhook = async (registrationId) => {
  const db = getDb();
  const ref = db.collection(COLLECTIONS.COMPETITION_REGISTRATIONS).doc(registrationId);
  const doc = await ref.get();
  if (!doc.exists) return;
  const registration = doc.data();

  // 候補/未確認名額不推送計分系統（遞補為正取時才會推送），一次涵蓋報名/家長簽署/retry
  if (registration.status !== 'confirmed') {
    await ref.update({ webhookStatus: 'skipped', webhookError: '候補或未確認名額，暫不推送計分系統' });
    return;
  }

  const competition = await getCompetition(registration.competitionId);

  // 計分系統 v2（紅石賽事計分系統 / Redrock-comp）：跨專案直寫 Firestore，不走 HTTP webhook
  const { isCompScoring, syncCompEvent, syncCompAthlete } = require('./competitionSyncService');
  if (isCompScoring(competition)) {
    if (!competition.scoringSyncEnabled) {   // 管理員尚未按「開始與計分系統對接」→ 暫不推送
      await ref.update({ webhookStatus: 'skipped', webhookError: '尚未開始與計分系統對接（管理員未啟用）' });
      return;
    }
    let comp = competition;
    if (!comp.compDocId) {                       // 賽事尚未建到計分系統 → 先建（懶建立）
      const ev = await syncCompEvent(comp);
      if (ev.compDocId) {
        await db.collection(COLLECTIONS.COMPETITIONS).doc(comp.id).update({ compDocId: ev.compDocId });
        comp = { ...comp, compDocId: ev.compDocId };
      }
    }
    const r = await syncCompAthlete(comp, registration);
    await ref.update({ webhookStatus: r.webhookStatus, webhookSentAt: r.webhookSentAt || null, webhookError: r.webhookError || null });
    return;
  }

  if (!competition.webhookUrl) {
    await ref.update({ webhookStatus: 'skipped', webhookError: '此賽事尚未設定計分系統webhook網址' });
    return;
  }

  const payload = {
    registrationId, competitionId: competition.id, competitionName: competition.name,
    scoringSystem: competition.scoringSystem,
    memberId: registration.memberId, memberName: registration.memberName,
    divisionId: registration.divisionId,
    divisionName: competition.divisions.find(d => d.id === registration.divisionId)?.name || '',
    customFieldValues: registration.customFieldValues,
    status: registration.status,
    registeredAt: registration.registeredAt,
  };

  // SSRF 防護：只允許 https 外網位址，擋內網/本機/雲端 metadata
  const isSafeWebhookUrl = (raw) => {
    try {
      const u = new URL(raw);
      if (u.protocol !== 'https:') return false;
      const h = u.hostname.toLowerCase();
      if (h === 'localhost' || h.endsWith('.local') || h.endsWith('.internal')) return false;
      if (/^(127\.|10\.|192\.168\.|169\.254\.|0\.)/.test(h)) return false;
      if (/^172\.(1[6-9]|2\d|3[01])\./.test(h)) return false;
      if (h === '::1' || h.startsWith('fd') || h.startsWith('fe80')) return false;
      return true;
    } catch (e) { return false; }
  };
  if (!isSafeWebhookUrl(competition.webhookUrl)) {
    await ref.update({ webhookStatus: 'failed', webhookError: 'unsafe_webhook_url' });
    return;
  }

  try {
    const res = await fetch(competition.webhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      redirect: 'error',                   // 不跟隨轉址，避免繞過白名單
      signal: AbortSignal.timeout(5000),   // 逾時保護
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    await ref.update({ webhookStatus: 'sent', webhookSentAt: new Date(), webhookError: null });
  } catch (err) {
    await ref.update({ webhookStatus: 'failed', webhookError: err.message });
  }
};

// ── 手動重新推送（webhook失敗或URL剛補上時使用）─────────────────────
const retryWebhook = async (registrationId) => {
  const db = getDb();
  const doc = await db.collection(COLLECTIONS.COMPETITION_REGISTRATIONS).doc(registrationId).get();
  if (!doc.exists) throw { code: 'NOT_FOUND', message: '找不到此報名紀錄' };
  if (!doc.data().isComplete) throw { code: 'NOT_COMPLETE', message: '尚未完成簽署（可能等待家長簽署中），無法推送' };
  await sendWebhook(registrationId);
  const updated = await db.collection(COLLECTIONS.COMPETITION_REGISTRATIONS).doc(registrationId).get();
  return { id: registrationId, ...updated.data() };
};

// ── 取消正取後遞補：把同組別最前面的候補遞補為正取（原子操作）─────────
// 回傳被遞補的 registrationId（若有）；webhook 在交易外觸發避免重試重複送
const promoteNextWaitlist = async (competitionId, divisionId) => {
  const db = getDb();
  let promotedId = null, promotedComplete = false;
  await db.runTransaction(async (tx) => {
    const q = db.collection(COLLECTIONS.COMPETITION_REGISTRATIONS)
      .where('competitionId', '==', competitionId)
      .where('divisionId', '==', divisionId)
      .where('status', '==', 'waitlist');
    const snap = await tx.get(q);
    if (snap.empty) return;
    const sorted = snap.docs
      .map(d => ({ ref: d.ref, ...d.data() }))
      .sort((a, b) =>
        (a.waitlistPosition || 9999) - (b.waitlistPosition || 9999) ||
        ((a.registeredAt?.seconds || a.registeredAt?._seconds || 0) - (b.registeredAt?.seconds || b.registeredAt?._seconds || 0)));
    const next = sorted[0];
    // 政策（2026-09-09）：候補遞補為正取不再設自動取消用的繳款期限（同上，sweep 已停止排程）。
    const promoteUpdate = { status: 'confirmed', waitlistPosition: null, promotedAt: new Date(), updatedAt: new Date() };
    tx.update(next.ref, promoteUpdate);
    // 其餘候補位置往前遞移
    for (let i = 1; i < sorted.length; i++) {
      tx.update(sorted[i].ref, { waitlistPosition: i, updatedAt: new Date() });
    }
    promotedId = next.id;
    promotedComplete = !!next.isComplete;
  });
  // 遞補者若已完成簽署（成年人或家長已簽），立即推送計分系統；未完成者待簽署後自然推送
  if (promotedId && promotedComplete) await sendWebhook(promotedId);
  return promotedId;
};

// 名單查詢用欄位投影（Firestore .select()）排除 memberSignatureUrl／guardianSignatureUrl 這兩個
// base64 內嵌簽名圖欄位——全站唯一呼叫端是名單頁（competitions.js GET /:id/registrations），
// 前端從不讀這兩個欄位，但它們平均佔單筆文件 80%+ 的大小（實測 58 筆報名合計 4MB 中這兩欄佔
// 3.5MB+），是名單查詢延遲的主因。.select() 讓 Firestore 從伺服器端就不回傳這兩欄，非事後在
// Node 端過濾（事後過濾無法省下傳輸時間）。新增欄位時記得一併加進這份清單，否則會被投影掉。
const REGISTRATION_LIST_FIELDS = [
  'armSpan', 'bankLastFive', 'bankName', 'birthday', 'cancelReason', 'cancelledAt', 'checkedInAt', 'checkedInByName', 'checkinToken',
  'claimName', 'claimPhone', 'claimedAt', 'competitionId', 'competitionName', 'customFieldValues',
  'divisionId', 'divisionName', 'email', 'emergencyContact', 'emergencyPhone', 'emergencyRelation',
  'formRejected', 'formReturnReason', 'formReturned', 'formReturnedAt', 'formReturnedBy', 'gender',
  'guardianSignedAt', 'height', 'id', 'idNumber', 'insuranceFee', 'insuranceRevenueCorrected',
  'insuranceRevenueCorrectedAt', 'isChild', 'isComplete', 'isEarlyBird', 'isGuest', 'isHonorary',
  'isMinor', 'isPartnerGymDiscount', 'isTeamDiscount', 'lastReturnAt', 'lastReturnByName',
  'lastReturnReason', 'lastReturnType', 'memberId', 'memberName', 'memberNote', 'memberPaidAmount',
  'memberSignedAt', 'memberSignedIp', 'notes', 'paidAmount', 'paidAt', 'paidConfirmedBy',
  'paidConfirmedByName', 'parentEmail', 'parentName', 'parentPhone', 'parentRelation', 'parentRequired',
  'parentSignToken', 'parentSignTokenExpiry', 'partnerGym', 'partnerGymId', 'partnerGymPending',
  'partnerGymVerifiedAt', 'partnerGymVerifiedBy', 'paymentConfirmed', 'paymentDate', 'paymentDeadline',
  'paymentMethod', 'paymentRejectReason', 'paymentRejectedAt', 'paymentStatus', 'phone',
  'receivedAmountEditedAt', 'receivedAmountEditedBy', 'receivedAmountOverride', 'refundAccount',
  'refundAccountName', 'refundBankCode', 'refundBankName', 'refundRequested', 'registeredAt',
  'registrationFee', 'rejectedByStaff', 'revenueRecorded', 'source', 'staffNote', 'status',
  'updatedAt', 'waitlistPosition', 'wasReturned', 'webhookError', 'webhookSentAt', 'webhookStatus',
  // 2026-12-06 補：10/7 起新增的欄位原本沒進這份投影——重新推送計分系統（startScoringSync／retry）用本清單讀報名，
  // practiceGym 被投影掉 → 計分系統選手的 team／practiceGym 被覆寫成空字串（20261213 兒童賽 43 人全被清空）；
  // 名單頁的身份標籤／補課券抵費／免費身份也因 tier、paidByMakeup、paidFree 不在清單而不顯示。
  // 只補「功能性」欄位；員工內部備註類（correctionNote 等）與簽名圖、同意書快照刻意不加。
  'practiceGym', 'tier', 'originalFee', 'competitionType', 'isCurrentStudent', 'paidFree', 'paidByMakeup', 'makeupRightId',
  'checkedInBy', 'paidConfirmedAt', 'promotedAt', 'claimedFromGuest', 'partnerGymRejectedAt', 'partnerGymRejectedBy',
  'paidOnline', 'paymentId', 'refundViaOnline',
  'refundedAt', 'refundedBy', 'refundReason', 'refundAmount', 'refundAlertDismissed', 'rejectedAlertDismissed',
  'refundSentDate', 'refundSentLastFive', 'result',
];

const getCompetitionRegistrations = async (competitionId) => {
  const db = getDb();
  const snap = await db.collection(COLLECTIONS.COMPETITION_REGISTRATIONS)
    .where('competitionId', '==', competitionId)
    .select(...REGISTRATION_LIST_FIELDS)
    .get();
  return snap.docs
    .map(d => ({ id: d.id, ...d.data() }))
    .sort((a, b) => (a.registeredAt?._seconds || 0) - (b.registeredAt?._seconds || 0));
};

// 會員「我的紀錄」查自己的比賽報名——沿用 REGISTRATION_LIST_FIELDS（已排除簽名圖），
// 排掉 staffNote（員工內部備註，不給會員看）、額外加 result（3.375.0 比賽成績回寫，會員
// 端顯示組別名次用，該既有清單建立時間早於此功能、未收錄，故單獨補上）。
const MEMBER_REG_FIELDS = [...new Set([...REGISTRATION_LIST_FIELDS.filter(f => f !== 'staffNote'), 'result'])];
const getMemberRegistrations = async (memberId) => {
  const db = getDb();
  const snap = await db.collection(COLLECTIONS.COMPETITION_REGISTRATIONS)
    .where('memberId', '==', memberId)
    .select(...MEMBER_REG_FIELDS)
    .get();
  return snap.docs
    .map(d => ({ id: d.id, ...d.data() }))
    .sort((a, b) => (b.registeredAt?._seconds || b.createdAt?._seconds || 0) - (a.registeredAt?._seconds || a.createdAt?._seconds || 0));
};

// 實收金額（扣除保費）：管理員可直接編修覆蓋(receivedAmountOverride)；否則以
// 匯款確認金額(paidAmount，缺則會員自報/報名費) − 保費(insuranceFee) 計算，夾下限 0。
// 保費不算館內收入（比照體驗課程「保險不開發票」），供開立發票與記帳（結帳）共用同一套金額。
const computeNetReceivedAmount = (reg) => {
  if (reg.receivedAmountOverride != null) return Number(reg.receivedAmountOverride);
  // 2026-12-19：不再採用會員自填的匯款金額（memberPaidAmount）——洪紹文把 100 打成 1000，發票與營收都被帶成 1000。
  // 以「店員核對金額（paidAmount）」為準，沒有就用報名費；會員自報只供對帳參考（見 memberPaidMismatch）。
  const gross = reg.paidAmount ?? reg.registrationFee ?? 0;
  return Math.max(0, gross - (reg.insuranceFee || 0));
};

// 會員自填匯款金額與報名費不同（且店員尚未核對金額）→ 回傳提醒文字，供確認收款畫面／回應提示；否則 null。
const memberPaidMismatch = (reg) => {
  if (reg.memberPaidAmount == null || reg.paidAmount != null) return null;
  const fee = Number(reg.registrationFee) || 0;
  return Number(reg.memberPaidAmount) !== fee
    ? `會員自填匯款金額 NT$${reg.memberPaidAmount} 與報名費 NT$${fee} 不同，系統以報名費記帳與開發票；請核對實際入帳金額` : null;
};

// 比賽營收記帳（認列在「比賽前一天」＝eventDate−1）。收款冪等（revenueRecorded），退費記負向。
// 供 confirm-payment / refund / 轉帳確認 三條路徑共用，避免重複記帳。
const recordCompetitionRevenue = async ({ db, regId, sign = 1, refund = false, staffId = null, staffName = '' }) => {
  if (!db) db = getDb();
  const { recordTransaction } = require('../utils/revenueLedger');
  const regRef = db.collection(COLLECTIONS.COMPETITION_REGISTRATIONS).doc(regId);
  const regSnap = await regRef.get();
  if (!regSnap.exists) return;
  const reg = regSnap.data();
  if (sign > 0 && reg.revenueRecorded) return; // 冪等：收款只記一次
  // 收款：記淨額（扣保費，保費不算館內營收）；退費：沿用既有 refundAmount 手動金額（不動，退費政策另計）
  const amount = sign > 0
    ? computeNetReceivedAmount(reg)
    : (reg.refundAmount || reg.paidAmount || reg.registrationFee || 0);
  if (!amount || amount <= 0) return;
  let recognitionDate = null, gymId = reg.gymId || null;
  try {
    const cSnap = await db.collection(COLLECTIONS.COMPETITIONS).doc(reg.competitionId).get();
    if (cSnap.exists) {
      const c = cSnap.data();
      gymId = gymId || c.gymId || null;
      if (c.eventDate) recognitionDate = dayjs(c.eventDate).subtract(1, 'day').format('YYYY-MM-DD');
    }
  } catch (e) {}
  await recordTransaction(db, {
    gymId,
    type: refund ? 'competition_refund' : 'competition',
    totalAmount: sign * Math.abs(amount),
    paymentMethod: refund ? 'refund' : (reg.paymentMethod || 'transfer'),
    memberId: reg.memberId || null,
    memberName: reg.memberName || '',
    relatedId: regId,
    notes: `${refund ? '比賽退費' : '比賽報名'}：${reg.competitionName || ''}`,
    staffId, staffName, recognitionDate,
  });
  if (sign > 0) await regRef.update({ revenueRecorded: true });
};

// 逾期未繳費自動剔除名單：正取 + 「轉帳」+ 未填匯款資料 + 有費用 + 逾繳款期限 → 取消、釋名額、遞補候補、Email 通知。
// 只剔除「轉帳且未填匯款資料」者（pending 無末五碼）；已填待確認、已收款、免費、**臨櫃現金**皆不自動剔除（現金由櫃檯人工處理）。
const sweepExpiredCompetitionPayments = async () => {
  const db = getDb();
  const now = new Date();
  // 每日 09:00 排程、全表跨賽事掃描（無 competitionId 限定）——補投影避免整份含簽名圖的
  // 文件被讀出，只取判斷/後續動作實際用到的 9 個欄位。
  const snap = await db.collection(COLLECTIONS.COMPETITION_REGISTRATIONS)
    .where('status', '==', 'confirmed')
    .where('paymentStatus', '==', 'pending')
    .select('registrationFee', 'paymentMethod', 'bankLastFive', 'paymentDeadline', 'competitionId', 'divisionId', 'email', 'memberId', 'competitionName')
    .get();
  let cancelled = 0;
  for (const doc of snap.docs) {
    const r = doc.data();
    if (!(r.registrationFee > 0)) continue;   // 免費（榮譽）不剔除
    if (r.paymentMethod !== 'transfer') continue; // 只自動剔除轉帳未匯款；臨櫃現金由櫃檯人工處理、永不自動剔除
    if (r.bankLastFive) continue;             // 已填匯款資料（待確認）→ 不剔除（球在櫃檯）
    if (!r.paymentDeadline) continue;
    const dl = r.paymentDeadline.toDate ? r.paymentDeadline.toDate()
      : new Date(r.paymentDeadline._seconds ? r.paymentDeadline._seconds * 1000 : r.paymentDeadline);
    if (dl >= now) continue;
    try {
      await doc.ref.update({ status: 'cancelled', cancelReason: 'payment_expired', paymentExpiredAt: now, updatedAt: now });
      const comp = (await db.collection(COLLECTIONS.COMPETITIONS).doc(r.competitionId).get()).data();
      const { isCompScoring, removeCompAthlete } = require('./competitionSyncService');
      if (comp && isCompScoring(comp)) { try { await removeCompAthlete(comp, doc.id); } catch (e) {} }
      try { await promoteNextWaitlist(r.competitionId, r.divisionId); } catch (e) {}
      const email = r.email || (await db.collection('members').doc(r.memberId).get()).data()?.email;
      if (email) {
        try {
          const emailService = require('./emailService');
          await emailService.sendEmail({ to: email, subject: '【紅石攀岩】比賽報名已逾期取消',
            html: `<p>您好，您報名「${r.competitionName || '比賽'}」因逾繳款期限未完成繳費，已自動取消、釋出名額。</p><p>如仍要參賽請重新報名（額滿可能改候補）。</p>` });
        } catch (e) {}
      }
      cancelled++;
    } catch (e) { console.error('sweepExpiredCompetitionPayments 單筆失敗', doc.id, e.message); }
  }
  if (cancelled > 0) console.log(`[比賽逾期] 取消 ${cancelled} 筆未繳費報名`);
  return { cancelled };
};

// ── 賽前通知：櫃檯編輯草稿後手動發送給該賽事目前有效（非取消）報名者 ────────
// 取得參賽者 email 清單（去重；沿用既有 email 欄位，缺欄位才退回查會員資料，與
// sweepExpiredCompetitionPayments 同一套 fallback）。
// Firestore Timestamp（原生實例／JSON-wire 的 {_seconds}）統一換算毫秒
const _tsMs = (v) => { if (!v) return 0; if (typeof v.toMillis === 'function') return v.toMillis(); const sec = v._seconds ?? v.seconds; return sec ? sec * 1000 : 0; };
// sinceDate：選填——只回傳「報名時間晚於此時間點」的人（賽前通知的「只寄新報名」，sinceDate 通常帶賽事上次通知時間 lastNoticeSentAt；
// 報名沒有 registeredAt 的舊資料視為更早、會被排除）
const getParticipantEmails = async (competitionId, { sinceDate } = {}) => {
  const db = getDb();
  const sinceMs = sinceDate ? _tsMs(sinceDate) : 0;
  const regs = await getCompetitionRegistrations(competitionId);
  const seen = new Set();
  const list = [];
  for (const r of regs) {
    if (r.status === 'cancelled') continue;
    if (sinceMs && _tsMs(r.registeredAt) <= sinceMs) continue;
    let email = r.email;
    if (!email && r.memberId) {
      try { const m = await db.collection('members').doc(r.memberId).get(); email = m.exists ? m.data().email : null; } catch (e) {}
    }
    email = String(email || '').trim().toLowerCase();
    if (!email || seen.has(email)) continue;
    seen.add(email);
    list.push({ name: r.memberName || '', email });
  }
  return list;
};

// BCC 分批寄送：避免單次收件人過多（Resend 對單次請求收件人數有上限，保守抓 40）；
// 用 BCC 而非 to，讓參賽者彼此看不到對方信箱（比照一般群發公告的隱私處理）。
const NOTICE_BCC_BATCH_SIZE = 40;
const sendCompetitionNotice = async ({ competitionId, subject, html, staffId, staffName, onlyNew }) => {
  const db = getDb();
  const compRef = db.collection(COLLECTIONS.COMPETITIONS).doc(competitionId);
  const compDoc = await compRef.get();
  if (!compDoc.exists) throw { code: 'NOT_FOUND', message: '查無此賽事' };
  const comp = compDoc.data();
  if (!subject || !String(subject).trim()) throw { code: 'MISSING_SUBJECT', message: '請填寫信件主旨' };
  if (!html || !String(html).trim()) throw { code: 'MISSING_BODY', message: '請填寫信件內容' };

  // onlyNew：以此賽事上次成功發送的時間點為基準，只寄給那之後才報名的人；從未發送過則沒有「舊／新」可分，視同全寄
  const sinceDate = onlyNew ? (comp.lastNoticeSentAt || null) : null;
  const list = await getParticipantEmails(competitionId, { sinceDate });
  if (!list.length) {
    throw sinceDate
      ? { code: 'NO_RECIPIENTS', message: '目前沒有「上次通知後新報名」的參賽者可寄送' }
      : { code: 'NO_RECIPIENTS', message: '目前沒有可寄送的參賽者信箱（報名可能都還未填 email 或皆已取消）' };
  }

  // 自寄信箱用該館 gyms.email（比照既有試上取消通知的 cc 慣例）；查無則退回系統預設寄件位址。
  let selfTo = process.env.FROM_EMAIL || 'noreply@redrocktaiwan.com';
  try {
    if (comp.gymId) { const g = await db.collection('gyms').doc(comp.gymId).get(); if (g.exists && g.data().email) selfTo = g.data().email; }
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
  await compRef.update({
    lastNoticeSentAt: new Date(), lastNoticeSentBy: staffId || null, lastNoticeSentByName: staffName || '',
    lastNoticeSubject: subject, lastNoticeRecipientCount: emails.length,
  });
  if (failedBatches > 0) throw { code: 'SEND_FAILED', message: `寄送失敗：${errors.join('; ')}`, recipientCount: emails.length, batchesSent: sentBatches, batchesFailed: failedBatches };
  return { recipientCount: emails.length, batchesSent: sentBatches, batchesFailed: failedBatches };
};

// ── 比賽退費政策計算（單一真相，供退費審核前預覽用）──
// refundPolicies＝多段日期分級（見 createCompetition/updateCompetition 表單），依 deadline 升冪排序，
// 找第一個「cancelDate <= deadline」的段落套用；晚於全部段落（或無政策）→ 不予退費。
// ⚠️ 會員取消 modal（MemberCompetitionsPage.jsx）另有一份「以今日日期試算」的前端估算，供送出前
// 立即參考用（畫面本身標「僅供參考，實際以館方核算為準」）——那份估算基準日是「當下這一刻」（送出即成立
// 的 cancelledAt），此處則是審核當下回溯「實際取消日」重算，兩者計算規則相同、基準日不同，刻意不共用
// 同一份程式碼（純前端預覽 vs 伺服器權威計算，跨前後端沒有共用函式的必要與機制）。
const computeCompetitionRefundPolicy = (competition, { registrationFee, cancelDate }) => {
  const policies = competition?.refundPolicies || [];
  const sorted = [...policies].sort((a, b) => String(a.deadline).localeCompare(String(b.deadline)));
  const hit = sorted.find(p => cancelDate && cancelDate <= p.deadline);
  const fee = registrationFee || 0;
  let estimate = 0, ruleLabel = '不予退費';
  if (hit) {
    if (hit.rule === 'full_minus_admin') {
      estimate = Math.max(0, fee - (hit.adminFee || 0));
      ruleLabel = `全額退費（扣行政費 NT$${hit.adminFee || 0}）`;
    } else if (hit.rule === 'half_minus_admin') {
      estimate = Math.max(0, Math.round(fee * 0.5) - (hit.adminFee || 0));
      ruleLabel = `50% 退費（扣行政費 NT$${hit.adminFee || 0}）`;
    }
  }
  return {
    policies: sorted, matchedDeadline: hit?.deadline || null, rule: hit?.rule || null,
    adminFee: hit?.adminFee || 0, ruleLabel, registrationFee: fee, cancelDate: cancelDate || null,
    estimate,
  };
};

module.exports = {
  sweepExpiredCompetitionPayments,
  SCORING_SYSTEMS,
  createCompetition, updateCompetition, getCompetitions, getCompetition,
  registerForCompetition, signParentCompetitionWaiver, pickAvailableMakeupRight, releaseMakeupRightForRegistration,
  sendWebhook, retryWebhook, promoteNextWaitlist, startScoringSync, syncFinalResults,
  getCompetitionRegistrations, getMemberRegistrations,
  recordCompetitionRevenue, computeNetReceivedAmount, memberPaidMismatch,
  computeCompetitionAgeInfo, computeCompetitionFee, isCurrentCourseStudent, computeCompetitionRefundPolicy,
  getParticipantEmails, sendCompetitionNotice,
  REGISTRATION_LIST_FIELDS,
};
