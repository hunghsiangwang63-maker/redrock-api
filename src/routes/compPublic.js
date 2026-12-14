/** 新版計分系統：觀眾端唯讀 API（免登入；尚未掛到 index.js，COMP_DB_MODE 預設 legacy 時 503）。 */
const express = require('express');
const rateLimit = require('express-rate-limit');
const { requireMerged, getCompStore } = require('../services/comp/compDb');
const P = require('../services/comp/compPublicService');

const router = express.Router();
const limiter = rateLimit({ windowMs: 60 * 1000, max: 120, standardHeaders: true, legacyHeaders: false, message: { error: 'RATE_LIMITED', message: '請求過於頻繁，請稍後再試' } });
const send = (res, e) => (e && e.code === 'COMP_NOT_FOUND' ? res.status(404).json({ error: e.code, message: e.message }) : (console.error('[compPublic]', e), res.status(500).json({ error: 'SERVER_ERROR', message: '伺服器錯誤' })));

router.get('/', requireMerged, limiter, async (req, res) => { try { res.set('Cache-Control', 'public, max-age=10'); res.json(await P.listCompetitions(getCompStore())); } catch (e) { send(res, e); } });
router.get('/:id', requireMerged, limiter, async (req, res) => { try { res.set('Cache-Control', 'public, max-age=2'); res.json(await P.getCompetition(getCompStore(), req.params.id)); } catch (e) { send(res, e); } });

module.exports = router;
