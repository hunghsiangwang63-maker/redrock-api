/** 新版計分系統：觀眾端唯讀 API（免登入；尚未掛到 index.js，COMP_DB_MODE 預設 legacy 時 503）。 */
const express = require('express');
const rateLimit = require('express-rate-limit');
const { requireMerged, getCompStore } = require('../services/comp/compDb');
const P = require('../services/comp/compPublicService');
const X = require('../services/comp/compExportService');

const router = express.Router();
const L = require('../services/comp/compLiveCache');
// 現場常多人共用同一個場館 Wi-Fi（同一個對外 IP），成績表讀的是記憶體快取、成本很低，所以這條限流放寬
const liveLimiter = rateLimit({ windowMs: 60 * 1000, max: 30000, standardHeaders: true, legacyHeaders: false, message: { error: 'RATE_LIMITED', message: '請求過於頻繁，請稍後再試' } });
const limiter = rateLimit({ windowMs: 60 * 1000, max: 120, standardHeaders: true, legacyHeaders: false, message: { error: 'RATE_LIMITED', message: '請求過於頻繁，請稍後再試' } });
const send = (res, e) => (e && e.code === 'PRACTICE_CLOSED' ? res.status(403).json({ error: e.code, message: e.message }) : e && e.code === 'COMP_NOT_FOUND' ? res.status(404).json({ error: e.code, message: e.message }) : (console.error('[compPublic]', e), res.status(500).json({ error: 'SERVER_ERROR', message: '伺服器錯誤' })));

router.get('/', requireMerged, limiter, async (req, res) => { try { res.set('Cache-Control', 'public, max-age=10'); res.json(await P.listCompetitions(getCompStore())); } catch (e) { send(res, e); } });
// ⚠️ 固定路徑必須在 /:id 之前
router.get('/sponsors', requireMerged, limiter, async (req, res) => { try { res.set('Cache-Control', 'public, max-age=30'); res.json(await P.getSponsors(getCompStore())); } catch (e) { send(res, e); } });
router.get('/:id/export/:kind', requireMerged, limiter, async (req, res) => {
  try {
    const { buffer, filename } = await X.exportCompetition(getCompStore(), { compId: req.params.id, kind: req.params.kind, categoryId: req.query.cat, round: req.query.round });
    res.set({ 'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(filename)}` }); res.send(buffer);
  } catch (e) { if (e && ['NO_DATA', 'INVALID_KIND', 'INVALID_ROUND', 'CATEGORY_NOT_FOUND'].includes(e.code)) return res.status(400).json({ error: e.code, message: e.message }); send(res, e); }
});
// 成績資料：有即時快取時讀記憶體；帶 ?v=上次版本 且沒變動只回 { v, unchanged:true }（幾十 bytes）
router.get('/:id', requireMerged, liveLimiter, async (req, res) => {
  try {
    const db = getCompStore(); res.set('Cache-Control', 'no-store');
    if (req.query.practice === '1') return res.json(await P.getPracticeCompetition(db, req.params.id));
    res.json(L.supportsLive(db) ? await P.getCompetitionLive(db, req.params.id, req.query.v) : await P.getCompetition(db, req.params.id));
  } catch (e) { send(res, e); }
});

// 即時推播（SSE）：資料一有變動就送 { v }，前端收到再讀 /:id。每 20 秒送心跳避免中途被斷線。
router.get('/:id/stream', requireMerged, liveLimiter, async (req, res) => {
  try {
    const db = getCompStore(); if (!L.supportsLive(db)) return res.status(501).json({ error: 'NO_LIVE', message: '未支援即時推播' });
    const l = await L.getLive(db, req.params.id); if (!l.payload()) return res.status(404).json({ error: 'COMP_NOT_FOUND', message: '找不到賽事' });
    res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    res.flushHeaders(); res.write(`retry: 2000\ndata: ${JSON.stringify({ v: l.v })}\n\n`);
    const unsub = l.subscribe((v) => { res.write(`data: ${JSON.stringify({ v })}\n\n`); });
    const hb = setInterval(() => { l.touch(); res.write(': hb\n\n'); }, 20000);
    req.on('close', () => { clearInterval(hb); unsub(); l.touch(); });
  } catch (e) { if (!res.headersSent) send(res, e); }
});

module.exports = router;
