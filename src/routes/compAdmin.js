/**
 * 新版計分系統：賽事管理 API（草稿；尚未掛到 index.js，COMP_DB_MODE 預設 legacy 時一律 503）。
 * 目前只有「結束輪次／晉級」；其他端點見 docs/comp-new-system-spec.md §2。
 */
const express = require('express');
const { authenticate, auditLog } = require('../middleware/auth');
const { requireMerged, getCompStore } = require('../services/comp/compDb');
const S = require('../services/comp/compFinishService');
const R = require('../services/comp/compResultService');

const router = express.Router();
const STATUS = { COMP_NOT_FOUND: 404, CATEGORY_NOT_FOUND: 404 };
const send = (res, e) => {
  if (e && e.code && /^[A-Z_]+$/.test(e.code)) return res.status(STATUS[e.code] || (e.code === 'FORBIDDEN' ? 403 : 400)).json({ error: e.code, message: e.message });
  console.error('[compAdmin]', e); return res.status(500).json({ error: 'SERVER_ERROR', message: '伺服器錯誤' });
};

async function guard(req, res) {
  const db = getCompStore();
  const snap = await db.collection('competitions').doc(req.params.id).get();
  if (!snap.exists) { res.status(404).json({ error: 'COMP_NOT_FOUND', message: '找不到賽事' }); return null; }
  if (!S.canManage(snap.data(), req.staff)) { res.status(403).json({ error: 'FORBIDDEN', message: '無權限管理此賽事' }); return null; }
  return db;
}
const cleanIds = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === 'string').slice(0, 500) : undefined);

// 預覽：晉級名單、新增者、出場序、同分警示（不寫入）
router.post('/:id/categories/:cat/rounds/:round/finish-preview', requireMerged, authenticate, async (req, res) => {
  try {
    const db = await guard(req, res); if (!db) return;
    res.json(await S.previewFinish(db, { compId: req.params.id, categoryId: req.params.cat, round: req.params.round, manualAdvIds: cleanIds(req.body && req.body.removeAdvIds ? undefined : req.body && req.body.advIds) }));
  } catch (e) { send(res, e); }
});

// 確認結束並晉級（body.advIds＝移除部分人之後的名單；伺服器會驗證它必須是自動名單的子集）
router.post('/:id/categories/:cat/rounds/:round/finish', requireMerged, authenticate, auditLog('comp.finish_round'), async (req, res) => {
  try {
    const db = await guard(req, res); if (!db) return;
    const FieldValue = require('firebase-admin').firestore.FieldValue;
    res.json(await S.confirmFinish(db, { compId: req.params.id, categoryId: req.params.cat, round: req.params.round, manualAdvIds: cleanIds(req.body && req.body.advIds), FieldValue }));
  } catch (e) { send(res, e); }
});

// 成績更正／清除（管理者；必填原因，寫稽核）。body：{ categoryId, routeIndex, athleteId, payload（null＝清除）, reason }
router.put('/:id/results/:round', requireMerged, authenticate, auditLog('comp.result_correct'), async (req, res) => {
  try {
    const db = await guard(req, res); if (!db) return;
    const b = req.body || {};
    res.json(await R.correctResult(db, {
      compId: req.params.id, categoryId: b.categoryId, round: req.params.round, routeIndex: Number(b.routeIndex), athleteId: b.athleteId,
      payload: b.payload === undefined ? null : b.payload, reason: b.reason, actor: { id: req.staff.id, name: req.staff.name },
      FieldValue: require('firebase-admin').firestore.FieldValue,
    }));
  } catch (e) { send(res, e); }
});

// 計算最終名次（賽事須已結束）；之後由紅石報名紀錄「拉取成績」讀取
router.post('/:id/final-standings', requireMerged, authenticate, auditLog('comp.final_standings'), async (req, res) => {
  try {
    const db = await guard(req, res); if (!db) return;
    res.json(await R.computeFinalStandings(db, { compId: req.params.id, actor: { id: req.staff.id, name: req.staff.name } }));
  } catch (e) { send(res, e); }
});

module.exports = router;
