/**
 * checkin/pricing.js — 票價 / 會員身份 / 折扣計算（隊員9折・舊折扣卡8折・特約廠商）
 * 由 checkinService.js 拆分（2026-07-13 refactor）；函式本體逐字搬移、行為不變。
 * 對外 API 仍經 services/checkinService.js 門面 re-export。
 */
const { getDb } = require('../../config/firebase');
const { isActiveTeamMember, TEAM_DISCOUNT_MIN_AMOUNT, TEAM_DISCOUNT_RATE } = require('../teamMemberService');
const { isChild, ageOf } = require('../../utils/age');
const dayjs = require('dayjs');

const PRICES = {
  single_general: 350,
  single_child: 0,       // 兒童免費（未滿13歲）
  single_student: 0,     // 學生免費（13~22歲或已驗證學生證）
  discount_card: 600,    // 購買優惠折扣券（含本次入場）
  // 隊員折扣率一律沿用 teamMemberService 的 TEAM_DISCOUNT_RATE（2026-09-12 清查發現這裡原本
  // 另外重複定義一份 0.9 常數、team_discount_min:100 更是完全沒被讀取的死值——實際門檻判斷
  // 全部改讀正確匯入的 TEAM_DISCOUNT_MIN_AMOUNT，team_discount_min 從未生效；改用同一顆常數，
  // 避免日後調整隊員折扣率時漏改其中一處）。
  team_discount_rate: TEAM_DISCOUNT_RATE,
};

// 使用優惠折扣券入場：原價 8 折（兒童不適用）。原價依會員身份取 entryTypes 價格。
const DISCOUNT_CARD_RATE = 0.8;
// 特約廠商入場優惠：成人單次票（single_ticket，不含學生票）在「無其他折扣」時定額 −N（兒童不適用；與隊員9折/舊折扣卡8折互斥）。
// 金額與啟用開關可於員工端「系統設定 → 入場規則」設定（systemSettings/partnerVendor）；讀不到 fallback 啟用+20。
const PARTNER_VENDOR_DISCOUNT = 20;   // fallback 預設
const getPartnerVendorConfig = async () => {
  try {
    const doc = await getDb().collection('systemSettings').doc('partnerVendor').get();
    const d = doc.exists ? doc.data() : {};
    return { enabled: d.enabled !== false, discount: Number.isFinite(d.discount) ? d.discount : PARTNER_VENDOR_DISCOUNT, vendors: Array.isArray(d.vendors) ? d.vendors : [] };
  } catch { return { enabled: true, discount: PARTNER_VENDOR_DISCOUNT, vendors: [] }; }
};

// 友館隊員入場優惠：成人全票（single_ticket，不含學生票）入場費 ×rate（預設 9 折），自行出示證明、櫃檯查驗（比照特約廠商）。
// 可於員工端「系統設定 → 入場規則」設定（systemSettings/partnerGymMember）；讀不到 fallback 啟用+0.9。
const PARTNER_GYM_MEMBER_RATE = 0.9;
const getPartnerGymMemberConfig = async () => {
  try {
    const doc = await getDb().collection('systemSettings').doc('partnerGymMember').get();
    const d = doc.exists ? doc.data() : {};
    let gyms = [];
    try { const g = await getDb().collection('systemSettings').doc('partnerGyms').get(); gyms = g.exists && Array.isArray(g.data().gyms) ? g.data().gyms : []; } catch { gyms = []; }
    return { enabled: d.enabled !== false, rate: (Number.isFinite(d.rate) && d.rate > 0 && d.rate < 1) ? d.rate : PARTNER_GYM_MEMBER_RATE, gyms };
  } catch { return { enabled: true, rate: PARTNER_GYM_MEMBER_RATE, gyms: [] }; }
};

// 取得「原價」（折扣券 8 折的基準）：一般→single_ticket，學生→student_free
const getOriginalEntryPrice = async (memberType) => {
  const id = memberType === 'student' ? 'student_free' : 'single_ticket';
  const fallback = memberType === 'student' ? 250 : PRICES.single_general;
  return getEntryTypePrice(id, fallback);
};

// ── 墜落測驗：有效期 1 年；到期時若有效期內（非取消）入場 ≥2 次則自動延長 1 年（2026-11-17 起；見 checkin/gates.js extendFallTestIfDue／sweepFallTestExtensions）──
const getMemberType = (member) => {
  // 兒童（<13）以出生日期一律優先於 VIP/隊員標記——避免小孩掛 VIP/隊員時 memberType
  // 蓋掉 'child' 而繞過兒童限制（如「兒童不適用優惠折扣券」，見 utils/age.js 設計說明；
  // 2026-09-12 修復：原本 vip/climbing_team 判斷在年齡之前，兒童+VIP/隊員會被誤判成
  // 非兒童身份）。13 歲以上的 VIP/隊員身份判斷不受影響，維持原順序。
  if (isChild(member)) return 'child';
  if (member.memberType === 'vip') return 'vip';
  if (member.memberType === 'climbing_team') return 'climbing_team';
  if (!member.birthday) return 'general';
  const age = ageOf(member);
  if (age <= 22) return 'student';
  if (member.memberType === 'student' && member.studentVerified) return 'student';
  return 'general';
};

const isFreeEntry = (memberType) => memberType === 'child' || memberType === 'student';

// 入場價由 systemSettings/entryTypes 設定（可隨時調整；找不到用 fallback）
const getEntryTypePrice = async (entryTypeId, fallback) => {
  try {
    const db = getDb();
    const doc = await db.collection('systemSettings').doc('entryTypes').get();
    if (!doc.exists) return fallback;
    const t = (doc.data().types || []).find(x => x.id === entryTypeId);
    return (t && typeof t.price === 'number') ? t.price : fallback;
  } catch (e) { return fallback; }
};

// 岩鞋/粉袋租借單價（可由管理員於系統設定調整；systemSettings/shoeRental 或 chalkRental
// 的 {price} 欄位，找不到設定回落靜態預設）。唯一權威來源——2026-09-12 清查發現原本
// 分散 4-5 處各自處理（QR自助/direct 信任前端傳值、電話入場正確查 Firestore、事後補租
// 兩處各自寫死 100/50、線上付款也寫死），改一處忘了同步另一處；現供入場（QR/電話/direct/
// 線上付款）與事後補租（櫃檯/會員自助）全部共用，且入場當下一律以此為準、不信前端傳值。
const RENTAL_DEFAULTS = { shoes: 100, chalk: 50 };
const RENTAL_SETTINGS_DOC = { shoes: 'shoeRental', chalk: 'chalkRental' };
const getRentalPrice = async (kind) => {
  const fallback = RENTAL_DEFAULTS[kind];
  try {
    const doc = await getDb().collection('systemSettings').doc(RENTAL_SETTINGS_DOC[kind]).get();
    return (doc.exists && typeof doc.data().price === 'number') ? doc.data().price : fallback;
  } catch (e) { return fallback; }
};

// ── 付費入場金額（唯一權威來源）─────────────────────────────────
// 依 entryTypes 設定計算付費入場金額，套用（可選）舊折扣卡 8 折 + 有效隊員 9 折。
// QR 自助入場（createPendingCheckIn）與站台電話入場（/checkin/phone）共用此邏輯，
// 折扣規則只有一份，避免站台漏帶隊員折扣。
// opts.legacyDiscountCard=true → 先套 8 折（舊實體折扣卡，轉換期用），有效隊員再疊 9 折。
// 隊員 9 折的門檻一律以「原價 >= TEAM_DISCOUNT_MIN_AMOUNT」判斷（與 discount_card 疊加規則一致）。
// 找不到對應的付費入場類型時回 null，由呼叫端沿用自身 fallback。
const computePaidEntryAmount = async (entryType, member, opts = {}) => {
  const db = getDb();
  const etDoc = await db.collection('systemSettings').doc('entryTypes').get();
  const t = etDoc.exists
    ? (etDoc.data().types || []).find(x => x.id === entryType && x.active !== false)
    : null;
  if (!t || typeof t.price !== 'number') return null;
  const originalAmount = t.price;
  // 兒童：不適用折扣卡、也不會是隊員 → 一律原價，任何折扣都不套（權威擋，涵蓋電話入場與 QR 自助）
  if (entryType === 'child_free') {
    return { amount: originalAmount, originalAmount, isTeamDiscount: false, legacyDiscount: false, partnerVendor: false, partnerGymMember: false };
  }
  const isTeam = isActiveTeamMember(member);
  const teamEligible = isTeam && originalAmount >= TEAM_DISCOUNT_MIN_AMOUNT;
  let amount = originalAmount;
  if (opts.legacyDiscountCard) amount = Math.round(amount * DISCOUNT_CARD_RATE); // 舊折扣卡 8 折
  if (teamEligible) amount = Math.round(amount * PRICES.team_discount_rate);      // 有效隊員再疊 9 折
  // 友館隊員(×rate,預設9折)與特約廠商(定額−N)：皆僅成人全票 single_ticket（特約廠商 2026-08-13、友館隊員 2026-11-17 起拿掉學生票
  // 適用，學生票不再顯示此選項）。皆僅【未套舊折扣卡 且 非有效隊員】、自行出示證明；
  // 兩者互斥（同時符合資格時，友館隊員優先，9折通常較優）。
  let partnerVendor = false;
  let partnerGymMember = false;
  if (!opts.legacyDiscountCard && !teamEligible) {
    if (opts.partnerGymMember && entryType === 'single_ticket') {
      const pg = await getPartnerGymMemberConfig();
      if (pg.enabled && pg.rate > 0 && pg.rate < 1) {
        amount = Math.round(originalAmount * pg.rate);
        partnerGymMember = true;
      }
    } else if (opts.partnerVendor && entryType === 'single_ticket') {
      const pv = await getPartnerVendorConfig();
      if (pv.enabled && pv.discount > 0) {
        amount = Math.max(0, originalAmount - pv.discount);
        partnerVendor = true;
      }
    }
  }
  return {
    amount, originalAmount,
    isTeamDiscount: teamEligible,
    legacyDiscount: !!opts.legacyDiscountCard,
    partnerVendor,
    partnerGymMember,
  };
};

// ── 優惠折扣券購買價：systemSettings/discountCardPrice.price（員工端「系統設定 → 入場規則」可改）；讀不到用預設 PRICES.discount_card（600）。
// 記憶體快取 60 秒；PUT /settings/discount-card-price 會呼叫 clearDiscountCardPriceCache。
let _dcPriceCache = { at: 0, price: null };
const getDiscountCardPrice = async () => {
  if (_dcPriceCache.price != null && Date.now() - _dcPriceCache.at < 60 * 1000) return _dcPriceCache.price;
  let price = PRICES.discount_card;
  try {
    const doc = await getDb().collection('systemSettings').doc('discountCardPrice').get();
    const n = doc.exists ? Number(doc.data().price) : NaN;
    if (Number.isFinite(n) && n >= 1 && n <= 100000) price = Math.round(n);
  } catch (e) { /* 讀不到用預設 */ }
  _dcPriceCache = { at: Date.now(), price };
  return price;
};
const clearDiscountCardPriceCache = () => { _dcPriceCache = { at: 0, price: null }; };

// ── 購買優惠折扣券入場：固定券價 + 有效隊員 9 折（不信前端傳值）───────────────
// 抽出供 checkin/flow.js createPendingCheckIn（現金/櫃檯）與 paymentService.js
// orderResolvers.entry（線上付款）共用，避免同段定價邏輯各自維護一份、日後改動漏同步。
const computeBuyDiscountCardAmount = async (member) => {
  const originalAmount = await getDiscountCardPrice();
  const isTeam = isActiveTeamMember(member);
  const teamEligible = isTeam && originalAmount >= TEAM_DISCOUNT_MIN_AMOUNT;
  return {
    amount: teamEligible ? Math.round(originalAmount * PRICES.team_discount_rate) : originalAmount,
    originalAmount, isTeamDiscount: teamEligible,
  };
};

// ── 使用（已持有的）優惠折扣券入場：所選身分(baseEntryType)原價 8 折 + 有效隊員再疊 9 折──
// 與 computeBuyDiscountCardAmount（購買一張全新的券，固定券價）不同——這裡是刷已經持有的
// 券，價格隨 baseEntryType（成人/學生/兒童）浮動。原本只內嵌在 checkin/flow.js
// createPendingCheckIn（現金/櫃檯）裡，2026-08-27 抽出供線上付款（paymentService.js
// orderResolvers.entry）共用，避免同段定價邏輯各自維護一份、日後改動漏同步。
const computeUseDiscountCardAmount = async (member, baseEntryType) => {
  const memberType = getMemberType(member);
  let base;
  if (baseEntryType) {
    const fb = baseEntryType === 'student_free' ? 250 : baseEntryType === 'child_free' ? 100 : PRICES.single_general;
    base = await getEntryTypePrice(baseEntryType, fb);
  } else {
    base = await getOriginalEntryPrice(memberType);
  }
  let amount = Math.round(base * DISCOUNT_CARD_RATE);
  const isTeam = isActiveTeamMember(member);
  const isTeamDiscount = isTeam && base >= TEAM_DISCOUNT_MIN_AMOUNT;
  if (isTeamDiscount) amount = Math.round(amount * PRICES.team_discount_rate);
  return { originalAmount: base, amount, isTeamDiscount };
};

// ── 購買新定期票入場：票種原價 + 單館票限購館別 + 有效隊員 9 折（不信前端傳值）───
// 同上，抽出供兩處共用；驗證失敗的錯誤碼與訊息與既有行為逐字一致（沿用既有呼叫端相容）。
const computeBuyPassAmount = async (db, buyPassTypeId, gymId, member) => {
  if (!buyPassTypeId) throw { code: 'PASS_TYPE_REQUIRED', message: '請選擇要購買的定期票種' };
  const ptDoc = await db.collection('passTypes').doc(buyPassTypeId).get();
  if (!ptDoc.exists || ptDoc.data().isActive === false) throw { code: 'PASS_TYPE_INVALID', message: '定期票種無效或已停用' };
  const pt = ptDoc.data();
  if (pt.scope !== 'shared' && (pt.targetGymId || pt.gymId) !== gymId) {
    throw { code: 'PASS_GYM_MISMATCH', message: '此為單館定期票，僅限適用場館購買入場' };
  }
  const isTeam = isActiveTeamMember(member);
  const teamEligible = isTeam && pt.price >= TEAM_DISCOUNT_MIN_AMOUNT;
  return {
    passType: pt,
    amount: teamEligible ? Math.round(pt.price * PRICES.team_discount_rate) : pt.price,
    originalAmount: pt.price, isTeamDiscount: teamEligible,
  };
};

// ── 取得有效定期票 ───────────────────────────────────────────────
// endDate 改用「補償後到期日」（臨時休館延長票期，公休不補）→ 不在 Firestore 端以 endDate 預篩，
// 改抓全部 active 後在程式碼用 effectiveEndDate 判斷（會員 active 票很少，成本可忽略）。
module.exports = { PRICES, getDiscountCardPrice, clearDiscountCardPriceCache, DISCOUNT_CARD_RATE, PARTNER_VENDOR_DISCOUNT, PARTNER_GYM_MEMBER_RATE, getPartnerVendorConfig, getPartnerGymMemberConfig, getOriginalEntryPrice, getMemberType, isFreeEntry, getEntryTypePrice, getRentalPrice, computePaidEntryAmount, computeBuyDiscountCardAmount, computeUseDiscountCardAmount, computeBuyPassAmount };
