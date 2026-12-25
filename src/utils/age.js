/**
 * 年齡工具 —— 一律以「出生日期」計算實際年齡，避免各處重寫 dayjs().diff，
 * 也避免用 getMemberType（memberType 可被 VIP/隊員覆蓋而繞過年齡限制）。
 */
const dayjs = require('dayjs');

// 接受 member 物件或 birthday 字串
const _birthdayOf = (x) => (x && typeof x === 'object') ? x.birthday : x;

// birthday → 整數歲（無 birthday / 格式錯誤回 null）
const ageOf = (birthday) => {
  const b = _birthdayOf(birthday);
  if (!b) return null;
  const d = dayjs(b);
  if (!d.isValid()) return null;
  return dayjs().diff(d, 'year');
};

// birthday 存在且 <4（未滿 4 歲）——2026-08-26 由 5 歲下修為 4 歲（會員註冊/課程報名/體驗試上
// 共用同一道門檻；比賽報名的年齡下限是前端獨立、無後端把關的舊碼，不受此改動影響）。
const isUnder4 = (memberOrBirthday) => {
  const age = ageOf(memberOrBirthday);
  return age !== null && age < 4;
};

// 兒童：birthday 存在且 <13。刻意用「出生日期年齡」而非 getMemberType，
// 避免小孩被設成 VIP/隊員時 memberType 蓋掉 'child' 而繞過限制。
const isChild = (memberOrBirthday) => {
  const age = ageOf(memberOrBirthday);
  return age !== null && age < 13;
};

// 未成年：birthday 存在且 <18（需家長/法定代理人簽名）
const isMinor = (memberOrBirthday) => {
  const age = ageOf(memberOrBirthday);
  return age !== null && age < 18;
};

// 青少年／小蜘蛛人類課程（group==='youth'）的報名年齡資格：班別可設 ageMax（含，例：青少年班 22）；
// 沒設就沿用「未滿 18 歲」。無生日資料時回 false（與原本 isMinor 行為一致，由呼叫端決定是否擋）。
const isYouthEligible = (memberOrBirthday, category) => {
  const max = Number(category && category.ageMax);
  if (Number.isFinite(max) && max > 0) { const age = ageOf(memberOrBirthday); return age !== null && age <= max; }
  return isMinor(memberOrBirthday);
};
const youthAgeLimitText = (category) => {
  const max = Number(category && category.ageMax);
  return Number.isFinite(max) && max > 0 ? `${max} 歲以下` : '未滿 18 歲';
};

module.exports = { ageOf, isUnder4, isChild, isMinor, isYouthEligible, youthAgeLimitText };
