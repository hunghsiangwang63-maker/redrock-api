/**
 * 計分系統併入：資料庫模式切換（尚未掛到任何路由，預設 legacy＝完全不啟用）。
 *   COMP_DB_MODE=legacy（預設）：新計分功能全部停用（呼叫端應回 503），舊流程（competitionSyncService＋舊專案）不變。
 *   COMP_DB_MODE=merged：使用主專案內的具名資料庫 `comp`（見 docs/comp-new-system-spec.md §5）。
 */
const admin = require('firebase-admin');

const COMP_DB_ID = 'comp';
const mode = () => (process.env.COMP_DB_MODE === 'merged' ? 'merged' : 'legacy');
const isMerged = () => mode() === 'merged';

let cached = null;
// 回傳新具名資料庫；legacy 模式回 null（呼叫端回 503 COMP_NOT_ENABLED）
function getCompStore() {
  if (!isMerged()) return null;
  if (cached) return cached;
  const { getFirestore } = require('firebase-admin/firestore');
  cached = getFirestore(admin.app(), COMP_DB_ID);
  return cached;
}

// 供路由使用：legacy 時直接回 503
function requireMerged(req, res, next) {
  if (!isMerged()) return res.status(503).json({ error: 'COMP_NOT_ENABLED', message: '新版計分系統尚未啟用' });
  next();
}

module.exports = { COMP_DB_ID, mode, isMerged, getCompStore, requireMerged };
