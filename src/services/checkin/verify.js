/**
 * checkin/verify.js — 會員入場資格權威判定 verifyEntry（免費短路→付費選項→instruments→續約資訊）
 * 由 checkinService.js 拆分（2026-07-13 refactor）；函式本體逐字搬移、行為不變。
 */
const { getDb } = require('../../config/firebase');
const { getValidDiscountCards } = require('../discountCardService');
const { getMemberBlackCards } = require('../legacyCardService');
const { isActiveTeamMember, TEAM_DISCOUNT_MIN_AMOUNT } = require('../teamMemberService');
const dayjs = require('dayjs');
const { DISCOUNT_CARD_RATE, PRICES, getEntryTypePrice, getOriginalEntryPrice, getPartnerVendorConfig, getPartnerGymMemberConfig, getDiscountCardPrice } = require('./pricing');
const { checkVip, getBuyablePassTypes, getCourseAccess, getRenewalInfo, getValidPasses, getValidSingleEntryTickets } = require('./eligibility');
const { runEntryGates } = require('./gates');

const verifyEntry = async (memberId, gymId) => {
  // ── 關卡 0（同日重複 / Waiver / 墜測含體驗券例外 / 分期逾期）：共用 runEntryGates ──
  const db = getDb();
  const gate = await runEntryGates(memberId, gymId);
  if (gate.blocked) {
    const resp = { allowed: false, status: gate.status, reason: gate.reason, message: gate.message };
    if (gate.reason === 'already_checked_in') {
      resp.checkInId = gate.extra?.checkInId;
      resp.checkedInAt = gate.extra?.checkedInAt;
      resp.member = { id: memberId };
    } else {
      const m = gate.member;
      resp.member = m ? { id: m.id, name: m.name, phone: m.phone } : { id: memberId };
    }
    return resp;
  }
  const member = gate.member;
  const memberType = gate.memberType;
  const fallTest = gate.fallTest;

  const memberInfo = {
    id: member.id, name: member.name, phone: member.phone,
    memberType,
    isTeamMember: isActiveTeamMember(member),
    fallTestExpiresAt: fallTest.expiresAt,
    fallTestWarning: gate.fallTestWarning || null, // 小蜘蛛人正式學員未過墜測/未簽同意書仍放行時的醒目提醒
    needsPromotion: member.isChildAccount === true && member.birthday && dayjs().diff(member.birthday, 'year') >= 18,
  };

  const isTeam = isActiveTeamMember(member);

  // 3~5. VIP／定期票／課程入館三項查詢互不相依 → 同時發出（原逐項 await），再依原順序判斷（VIP→定期票→課程，
  // 回傳內容不變）。代價：VIP／持定期票者多讀 1~2 次（課程入館）；沒被等待的查詢用 _early 吞 rejection。
  const _early = (pr) => { pr.catch(() => {}); return pr; };
  const _vipP = _early(checkVip(memberId));
  const _passesP = _early(getValidPasses(memberId, gymId));
  const _courseP = _early(getCourseAccess(memberId));
  // 3. VIP
  const vip = await _vipP;
  if (vip) {
    return {
      allowed: true, status: 'ok', entryType: 'vip', freeEntry: true,
      vip: { id: vip.id, note: vip.note },
      member: memberInfo,
    };
  }

  // 4. 定期票
  const passes = await _passesP;
  if (passes.length > 0) {
    const p = passes[0];
    // 續約偵測：有效定期票中，任一張到期 ≤14 天者可於產生 QR 時一併續約（取最先偵測到者）
    let renewal = null;
    for (const vp of passes) {
      renewal = await getRenewalInfo(vp);
      if (renewal) break;
    }
    return {
      allowed: true, status: 'ok', entryType: 'pass', freeEntry: true,
      pass: { id: p.id, name: p.passTypeName, scope: p.scope, endDate: p.effectiveEndDate || p.endDate, baseEndDate: p.endDate },
      renewal,
      member: memberInfo,
    };
  }

  // 5. 課程入館（邏輯待實作，保留位置）
  const courseAccess = await _courseP;
  if (courseAccess.length > 0) {
    const e = courseAccess[0];
    return {
      allowed: true, status: 'ok', entryType: 'course_access', freeEntry: true,
      courseAccess: { enrollmentId: e.id, courseName: e.courseName, gymAccessEnd: e.gymAccessEnd },
      member: memberInfo,
    };
  }

  // 6. 攀岩隊員（課程學員之後，一般票之前）
  if (memberType === 'climbing_team') {
    // 攀岩隊員沒有免費入場，但身份別優先，繼續往下找付費方式
    // 這裡只標記身份，不直接 return，讓後面的付費流程正常執行
  }

  // 7. 兒童/學生：不再固定免費，價格改由 entryTypes 設定決定（於下方付費流程處理；
  //    只有課程學員為固定免費，已於上方 course_access 處理）

  // 7. 員工（full_time / part_time）— 由 staff token 判斷，這裡不處理
  // 8. 無免費資格 → 需要選擇付費方式
  // 以下九項讀取（卡/票/紅利/可購票種/原價/兩個優惠設定/入場類型設定）彼此獨立 → 同時發出（原逐項 await＝9 個先後往返）。
  // 讀取內容與數量與原本完全相同。
  const [discountCards, blackCards, singleEntryTickets, bonuses, buyablePassTypes, discountOriginalPrice, pvConfig, pgmConfig, etDoc, buyCardPrice] = await Promise.all([
    getValidDiscountCards(memberId),
    getMemberBlackCards(memberId),
    getValidSingleEntryTickets(memberId),
    require('../bonusService').getMemberBonuses(memberId),
    getBuyablePassTypes(gymId),                 // 入場可購買的定期票種（該館適用）
    getOriginalEntryPrice(memberType),          // 折扣券入場 8 折基準（原價依會員身份）
    getPartnerVendorConfig(),                   // 特約廠商優惠設定
    getPartnerGymMemberConfig(),                // 友館隊員折扣設定
    db.collection('systemSettings').doc('entryTypes').get(),
    getDiscountCardPrice(),                     // 優惠折扣券購買價（可於系統設定修改）
  ]);

  // 折扣券入場 8 折基準（原價依會員身份）；有效隊員再疊加 9 折；兒童不適用折扣券
  let discountCardPrice = Math.round(discountOriginalPrice * DISCOUNT_CARD_RATE);
  if (isTeam && discountOriginalPrice >= TEAM_DISCOUNT_MIN_AMOUNT) discountCardPrice = Math.round(discountCardPrice * PRICES.team_discount_rate);
  const canUseDiscountCard = memberType !== 'child' && discountCards.length > 0;

  // 付費入場類型：與員工端同源，依 systemSettings/entryTypes 動態顯示
  //  - 過濾 active=false 與不適用身份者（memberTypes 空＝不限；course_member 需有課程權益）
  //  - 排除 course_access（課程免費入場已於上方處理，且其 price=0、memberTypes 空會誤觸免費短路）
  const withTeam = (price) => (isTeam && price >= TEAM_DISCOUNT_MIN_AMOUNT
    ? Math.round(price * PRICES.team_discount_rate) : price);
  // 特約廠商優惠設定（啟用 + 金額）；停用或金額 0 → eligible 一律 false（前端不顯示勾選）
  const pvOn = pvConfig.enabled && pvConfig.discount > 0;
  const pgmOn = pgmConfig.enabled && pgmConfig.rate > 0 && pgmConfig.rate < 1;
  const configuredTypes = (etDoc.exists ? (etDoc.data().types || []) : [])
    .filter(t => t && t.id !== 'course_access' && typeof t.price === 'number' && t.active !== false)
    .filter(t => {
      if (!t.memberTypes || t.memberTypes.length === 0) return true;
      if (t.memberTypes.includes(memberType)) return true;
      if (t.memberTypes.includes('course_member') && courseAccess.length > 0) return true;
      return false;
    });

  // 免費短路：此會員適用的入場類型中若有 price<=0（例如兒童/學生設 0），直接免費放行
  const freeType = configuredTypes.find(t => t.price <= 0);
  if (freeType) {
    return { allowed: true, status: 'ok', entryType: freeType.id, freeEntry: true, member: memberInfo };
  }

  // 付費入場類型選項；設定缺失/無適用類型時 fallback 至原本依身份的單一單次入場
  let entryTypeOptions = configuredTypes
    .filter(t => t.price > 0)
    .map(t => ({
      type: t.id,
      label: t.name,
      price: t.price,
      discountedPrice: withTeam(t.price),
      teamDiscount: isTeam && withTeam(t.price) < t.price,
      // 特約廠商優惠：僅全票（2026-08-13 拿掉學生身分適用）且非隊員；設定停用/金額0 則一律 false
      partnerVendorEligible: pvOn && t.id === 'single_ticket' && !isTeam,
      partnerGymMemberEligible: pgmOn && t.id === 'single_ticket' && !isTeam,
      available: true,
      requiresPayment: true,
    }));

  if (entryTypeOptions.length === 0) {
    let singleTypeId = 'single_ticket', singleLabel = '單次購票入場';
    let singlePrice = await getEntryTypePrice('single_ticket', PRICES.single_general);
    if (memberType === 'child') {
      singleTypeId = 'child_free'; singleLabel = '兒童入場';
      singlePrice = await getEntryTypePrice('child_free', 100);
    } else if (memberType === 'student') {
      singleTypeId = 'student_free'; singleLabel = '學生入場';
      singlePrice = await getEntryTypePrice('student_free', 250);
    }
    if (singlePrice <= 0) {
      return { allowed: true, status: 'ok', entryType: singleTypeId, freeEntry: true, member: memberInfo };
    }
    entryTypeOptions = [{
      type: singleTypeId, label: singleLabel, price: singlePrice,
      discountedPrice: withTeam(singlePrice),
      teamDiscount: isTeam && withTeam(singlePrice) < singlePrice,
      partnerVendorEligible: pvOn && singleTypeId === 'single_ticket' && !isTeam,
      partnerGymMemberEligible: pgmOn && singleTypeId === 'single_ticket' && !isTeam,
      available: true, requiresPayment: true,
    }];
  }

  return {
    allowed: true, status: 'ok', freeEntry: false,
    requiresPayment: true,
    member: memberInfo,
    partnerVendorDiscount: pvConfig.discount,   // 特約廠商定額折扣（可設定，前端顯示）
    partnerVendors: (pvConfig.vendors || []).map(v => ({ id: v.id, name: v.name, description: v.description || '' })),   // 特約廠商清單（會員勾選時顯示資訊並確認）
    partnerGymMemberRate: pgmConfig.rate,       // 友館隊員折扣率（可設定，前端顯示；預設0.9）
    partnerGyms: (pgmConfig.gyms || []).map(g => ({ id: g.id, name: g.name })),   // 友館清單（會員勾選友館隊員優惠時選擇所屬友館並確認）
    // 兩段式流程：先選身分(entryTypeOptions)，再選要不要用票券(instruments)
    entryTypeOptions,
    instruments: {
      // 折扣券 8 折金額依所選身分價格 ×rate，由前端/後端依 baseEntryType 計算（兒童不適用）
      // 有效隊員：8 折再疊隊員 9 折＝0.72（前端以 原價×rate 顯示，與後端實收/eligibility 一致）
      discountCard: {
        available: canUseDiscountCard,
        rate: isTeam ? Math.round(DISCOUNT_CARD_RATE * PRICES.team_discount_rate * 100) / 100 : DISCOUNT_CARD_RATE,
        teamStacked: isTeam,
        cards: discountCards.map(c => ({ id: c.id, remainingCredits: c.remainingCredits, expiresAt: c.expiresAt })),
      },
      blackCard: {
        available: blackCards.length > 0,
        cards: blackCards.map(c => ({ id: c.id, remainingCredits: c.remainingCredits, expiresAt: c.expiresAt })),
      },
      bonus: {
        available: bonuses.length > 0,
        bonuses: bonuses.map(b => ({ id: b.id, expiresAt: b.expiresAtFormatted, daysLeft: b.daysLeft })),
      },
      singleEntryTicket: {
        available: singleEntryTickets.length > 0,
        // rentShoes/rentChalk：2026-08-23 供「線上付款當下已一併預繳租借費用」的票券使用——會員
        // App 從付款導轉回來會整頁重載、原本勾選的租借狀態已被重置，改由這裡（伺服器權威）帶回。
        // partnerVendor/partnerGymMember：2026-08-24 同理，供線上付款當下已套用的優惠旗標帶回顯示。
        // source/createdAt：2026-09-03 補上——供前端判斷「這張是不是剛透過線上付款開通的」，
        // 見 MemberQRPage.jsx 的 recentPaidTicket 保底機制（付款完成後的瀏覽器導轉在行動裝置上
        // 不一定可靠，尤其 PWA／原生分頁情境容易跑丟；票券本身已由 payments webhook 權威授予，
        // 不依賴導轉是否成功，前端可據此自行判斷要不要直接產生 QR）。
        tickets: singleEntryTickets.map(t => ({ id: t.id, expiresAt: t.expiresAt, rentShoes: !!t.rentShoes, rentChalk: !!t.rentChalk, partnerVendor: !!t.partnerVendor, partnerGymMember: !!t.partnerGymMember, source: t.source || null, createdAt: t.createdAt || null })),
      },
      // 兒童不適用折扣券 → 不提供「購買」選項
      buyDiscountCard: { available: memberType !== 'child', price: withTeam(buyCardPrice), originalPrice: buyCardPrice },
      // 入場當下購買新定期票（比照購買折扣券）；單館票僅該館可買，QR 綁該館
      buyPass: { available: buyablePassTypes.length > 0,
        passTypes: buyablePassTypes.map(pt => ({ ...pt, originalPrice: pt.price, price: withTeam(pt.price) })) },
    },
    // 舊欄位（相容）：扁平清單
    availableOptions: [
      ...entryTypeOptions,
      // 購買優惠折扣券入場（兒童不適用折扣券，故 child 不顯示此選項）
      ...(memberType !== 'child' ? [{
        type: 'buy_discount_card',
        label: '購買優惠折扣券入場',
        price: buyCardPrice,
        note: '含本次入場＋10次八折＋紅利',
        available: true,
        requiresPayment: true,
      }] : []),
      // 使用優惠折扣券：原價 8 折（兒童不適用，故 child 不顯示此選項）
      ...(memberType !== 'child' ? [{
        type: 'discount_card',
        label: '使用優惠折扣券入場（原價 8 折）',
        price: discountOriginalPrice,
        discountedPrice: discountCardPrice,
        available: canUseDiscountCard,
        requiresPayment: true,
        discountCards: discountCards.map(c => ({
          id: c.id, remainingCredits: c.remainingCredits, expiresAt: c.expiresAt,
        })),
      }] : []),
      {
        type: 'black_card',
        label: '使用黑卡入場',
        available: blackCards.length > 0,
        blackCards: blackCards.map(c => ({
          id: c.id, remainingCredits: c.remainingCredits, expiresAt: c.expiresAt,
        })),
      },
      {
        type: 'single_entry_ticket',
        label: '使用單次入場券',
        available: singleEntryTickets.length > 0,
        tickets: singleEntryTickets.map(t => ({
          id: t.id, expiresAt: t.expiresAt,
        })),
      },
      // 使用紅利：免費入場一次
      {
        type: 'bonus',
        label: '使用紅利免費入場',
        price: 0,
        available: bonuses.length > 0,
        bonuses: bonuses.map(b => ({
          id: b.id, expiresAt: b.expiresAtFormatted, daysLeft: b.daysLeft,
        })),
      },
    ],
  };
};

// ── 產生待確認入場 QR code ───────────────────────────────────────
module.exports = { verifyEntry };
