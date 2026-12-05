/**
 * 資安警示（2026-12-05）：把「可能有人在嘗試入侵」的事件通知所有超級管理員（員工端「🔔 通知」可見）。
 * 目前偵測三種：①員工／館別電腦帳號因連續登入失敗被鎖 ②會員帳號因連續登入失敗被鎖
 * ③同一 IP 的登入／忘記密碼請求被限流（短時間大量嘗試，典型暴力破解或撞庫）。
 * 設計：同一個 key 在節流時間內只通知一次（記憶體節流，重啟後重置；避免被攻擊時通知洪水）；永不拋錯、不阻斷登入流程。
 */
const THROTTLE_MS = 6 * 60 * 60 * 1000;   // 同一帳號／同一 IP 6 小時內只通知一次
const seen = new Map();

let notifier = null;   // 測試用：可注入假通知函式
const send = async (payload) => {
  if (notifier) return notifier(payload);
  const { notifyRoleInGym } = require('./notificationService');
  return notifyRoleInGym({ gymId: null, role: 'super_admin', ...payload });
};

async function alert({ key, title, body, throttleMs = THROTTLE_MS, now = Date.now() }) {
  try {
    const last = seen.get(key);
    if (last && now - last < throttleMs) return false;
    seen.set(key, now);
    if (seen.size > 2000) { for (const [k, t] of seen) if (now - t > throttleMs) seen.delete(k); }
    console.warn(`[資安警示] ${title}｜${body}`);
    await send({ type: 'security_alert', title, body, referenceType: 'security' });
    return true;
  } catch (e) { console.error('[資安警示] 通知失敗（不影響登入）:', e.message); return false; }
}

// 員工／館別電腦帳號被鎖
const accountLocked = (collection, docId, data, mins, maxFail) => {
  const kind = collection === 'stations' ? '館別電腦帳號' : '員工帳號';
  const who = (data && (data.name || data.email)) || docId;
  return alert({
    key: `lock:${collection}:${docId}`,
    title: `🔒 ${kind}登入失敗過多被鎖定`,
    body: `${who} 連續輸入錯誤密碼 ${maxFail} 次，已鎖定 ${mins} 分鐘。若不是本人在操作，可能有人正在嘗試登入，請留意。`,
  });
};

// 會員帳號被鎖
const memberLocked = (member, memberId, maxFail, mins) => {
  const phone = String((member && member.phone) || '');
  return alert({
    key: `lock:member:${memberId}`,
    title: '🔒 會員帳號登入失敗過多被鎖定',
    body: `${(member && member.name) || '（未命名）'}（手機末 3 碼 ${phone.slice(-3) || '—'}）連續輸入錯誤密碼 ${maxFail} 次，已鎖定 ${mins} 分鐘。`,
  });
};

// 同一 IP 被限流：每個 IP 每小時最多通知一次
const rateLimited = (req, label) => {
  const ip = req.ip || (req.headers && req.headers['x-forwarded-for']) || 'unknown';
  return alert({
    key: `rl:${label}:${ip}`,
    throttleMs: 60 * 60 * 1000,
    title: `⚠️ 異常大量${label}嘗試`,
    body: `來源 IP ${ip} 在短時間內對「${label}」發出大量請求，已被系統限流（暫時擋下）。若持續發生，可能是暴力破解或撞庫攻擊。`,
  });
};

// 給 express-rate-limit 的 handler：先通知，再回 429
const limiterHandler = (label) => (req, res, next, options) => {
  rateLimited(req, label);
  res.status(options.statusCode || 429).json(options.message);
};

module.exports = { alert, accountLocked, memberLocked, rateLimited, limiterHandler, _setNotifier: (fn) => { notifier = fn; }, _reset: () => seen.clear() };
