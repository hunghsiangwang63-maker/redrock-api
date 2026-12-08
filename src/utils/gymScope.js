// 跨館操作檢查（2026-12-08）：非總管理員的帳號（館長、值班 operator、館別電腦）只能處理「自己館」的收款／單據。
// 起因：新竹館值班人員確認了士林館的比賽現金，現金補入寫到士林結帳、實際現金在新竹，兩館結帳都對不上。
// 回傳 true＝已回應 403（呼叫端 return）。記錄沒有 gymId（舊資料）或帳號沒有館別時不擋，避免誤傷。
function blockOtherGym(req, res, recordGymId) {
  const s = req.staff || {};
  if (s.role === 'super_admin' || s.role === 'admin') return false;
  if (!s.gymId || !recordGymId) return false;
  if (s.gymId === recordGymId) return false;
  res.status(403).json({ error: 'OTHER_GYM', message: '此單屬於其他館，請由該館人員或總管理員處理' });
  return true;
}
module.exports = { blockOtherGym };
