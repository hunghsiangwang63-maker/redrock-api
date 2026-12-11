// 非入場收款事後更正（比賽／課程／體驗／器材租借）：管理員／館長限定，跨館由 blockOtherGym 擋。
// 邏輯與限制見 services/paymentCorrectionService.js 檔頭。
const express = require('express');
const router = express.Router();
const { authenticate, requireManager, auditLog } = require('../middleware/auth');
const { blockOtherGym } = require('../utils/gymScope');
const svc = require('../services/paymentCorrectionService');

router.use(authenticate, requireManager);

const fail = (res, e) => {
  if (e && e.code && e.status) return res.status(e.status).json({ error: e.code, message: e.message });
  console.error('[收款更正]', e);
  return res.status(500).json({ error: 'SERVER_ERROR', message: e.message });
};

// GET /payment-corrections/context?kind=competition|course|experience|rental&id=...
router.get('/context', async (req, res) => {
  try {
    const { kind, id } = req.query;
    if (!kind || !id) return res.status(400).json({ error: 'MISSING_FIELDS', message: '缺少 kind／id' });
    const ctx = await svc.getContext(kind, id);
    if (blockOtherGym(req, res, ctx.gymId)) return;
    res.json(ctx);
  } catch (e) { fail(res, e); }
});

// POST /payment-corrections/preview  body: { kind, id, paymentMethod?, amount? }（不寫入，回傳會做哪些事）
router.post('/preview', async (req, res) => {
  try {
    const { kind, id, paymentMethod, amount } = req.body || {};
    const ctx = await svc.getContext(kind, id);
    if (blockOtherGym(req, res, ctx.gymId)) return;
    const r = await svc.applyCorrection(kind, id, { paymentMethod, amount, reason: '預覽', staff: req.staff, dryRun: true });
    res.json(r);
  } catch (e) { fail(res, e); }
});

// POST /payment-corrections/apply  body: { kind, id, paymentMethod?, amount?, reason }
router.post('/apply', auditLog('paymentCorrection.apply'), async (req, res) => {
  try {
    const { kind, id, paymentMethod, amount, reason } = req.body || {};
    const ctx = await svc.getContext(kind, id);
    if (blockOtherGym(req, res, ctx.gymId)) return;
    const r = await svc.applyCorrection(kind, id, { paymentMethod, amount, reason, staff: req.staff });
    res.json({ success: true, ...r });
  } catch (e) { fail(res, e); }
});

module.exports = router;
