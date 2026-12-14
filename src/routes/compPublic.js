/** 新版計分系統：觀眾端唯讀 API（免登入；尚未掛到 index.js，COMP_DB_MODE 預設 legacy 時 503）。 */
const express = require('express');
const rateLimit = require('express-rate-limit');
const { requireMerged, getCompStore } = require('../services/comp/compDb');
const P = require('../services/comp/compPublicService');
const X = require('../services/comp/compExportService');

const router = express.Router();
const limiter = rateLimit({ windowMs: 60 * 1000, max: 120, standardHeaders: true, legacyHeaders: false, message: { error: 'RATE_LIMITED', message: '請求過於頻繁，請稍後再試' } });
const send = (res, e) => (e && e.code === 'COMP_NOT_FOUND' ? res.status(404).json({ error: e.code, message: e.message }) : (console.error('[compPublic]', e), res.status(500).json({ error: 'SERVER_ERROR', message: '伺服器錯誤' })));

router.get('/', requireMerged, limiter, async (req, res) => { try { res.set('Cache-Control', 'public, max-age=10'); res.json(await P.listCompetitions(getCompStore())); } catch (e) { send(res, e); } });
// ⚠️ 固定路徑必須在 /:id 之前
router.get('/sponsors', requireMerged, limiter, async (req, res) => { try { res.set('Cache-Control', 'public, max-age=30'); res.json(await P.getSponsors(getCompStore())); } catch (e) { send(res, e); } });
router.get('/:id/export/:kind', requireMerged, limiter, async (req, res) => {
  try {
    const { buffer, filename } = await X.exportCompetition(getCompStore(), { compId: req.params.id, kind: req.params.kind, categoryId: req.query.cat, round: req.query.round });
    res.set({ 'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(filename)}` }); res.send(buffer);
  } catch (e) { if (e && ['NO_DATA', 'INVALID_KIND', 'INVALID_ROUND', 'CATEGORY_NOT_FOUND'].includes(e.code)) return res.status(400).json({ error: e.code, message: e.message }); send(res, e); }
});
router.get('/:id', requireMerged, limiter, async (req, res) => { try { res.set('Cache-Control', 'public, max-age=2'); res.json(await P.getCompetition(getCompStore(), req.params.id)); } catch (e) { send(res, e); } });

module.exports = router;
