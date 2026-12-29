/**
 * 統一付款路由（Phase 0）
 *
 * POST /payments                 建立付款（回 paymentUrl）
 * GET  /payments/:id             查詢付款狀態（前端輪詢用）
 * POST /payments/:provider/callback   gateway 回呼（公開，由 adapter 驗簽）
 * POST /payments/mock/pay        【mock 專用】模擬使用者完成付款 → 觸發 callback
 */
const express = require('express');
const router = express.Router();
const { authenticateAny, authenticate, requireManager, auditLog } = require('../middleware/auth');
const paymentService = require('../services/paymentService');

// ── 建立付款 ──────────────────────────────────────────────────────
router.post('/', authenticateAny, async (req, res) => {
  try {
    const { provider, orderType, orderRef, gymId, amount } = req.body;
    const payment = await paymentService.createPayment({
      provider, orderType, orderRef, gymId, amount,
      memberId: req.member?.id || req.body.memberId || null,
      memberName: req.body.memberName || req.member?.name || '', // 家長代子女付款時，memberName 應為付款對象本名
    });
    res.status(201).json({
      paymentId: payment.id, status: payment.status,
      paymentUrl: payment.paymentUrl, amount: payment.amount, provider: payment.provider,
    });
  } catch (err) {
    if (err.code) return res.status(400).json(err);
    res.status(500).json({ error: 'SERVER_ERROR', message: err.message });
  }
});

// ── 某館可用的線上付款方式（per-gym + per-gateway 分段開放）──────────
router.get('/methods', authenticateAny, async (req, res) => {
  try {
    const methods = await paymentService.getAvailableMethods(req.query.gymId || null, req.member?.id || null);
    res.json({ methods });
  } catch (err) {
    res.status(500).json({ error: 'SERVER_ERROR', message: err.message });
  }
});

// ── 試算付款金額（畫面顯示用；與建立付款同一個後端算法，前端不再自己算）──
router.post('/quote', authenticateAny, async (req, res) => {
  try {
    const q = await paymentService.quotePayment({ orderType: req.body.orderType, orderRef: req.body.orderRef || {}, memberId: req.member?.id || req.body.memberId || null });
    if (!q) return res.status(404).json({ error: 'NO_RESOLVER' });
    res.json(q);
  } catch (err) {
    if (err.code) return res.status(400).json(err);
    res.status(500).json({ error: 'SERVER_ERROR', message: err.message });
  }
});

// ── 處理「需要退款」的線上付款（員工端待辦「線上付款需退款」）──────────────
// body: { manual: true|false, reason }。manual=true＝館方已另行退款只做標記；false＝呼叫金流商退款 API。
router.post('/:id/refund', authenticate, requireManager, auditLog('payment.refund'), async (req, res) => {
  try {
    const p = await paymentService.getPayment(req.params.id);
    if (!p) return res.status(404).json({ error: 'NOT_FOUND', message: '找不到付款單' });
    const { blockOtherGym } = require('../utils/gymScope');
    if (blockOtherGym(req, res, p.gymId)) return;
    const r = await paymentService.refundOnlinePayment(req.params.id, {
      staffId: req.staff.id, staffName: req.staff.name, reason: String(req.body?.reason || '').slice(0, 200), manual: req.body?.manual === true,
    });
    res.json({ ...r, message: r.method === 'manual' ? '已標記為手動退款' : '已透過金流商退款' });
  } catch (err) {
    if (err.code) return res.status(400).json(err);
    res.status(500).json({ error: 'SERVER_ERROR', message: err.message });
  }
});

// ── 查詢付款狀態 ──────────────────────────────────────────────────
router.get('/:id', authenticateAny, async (req, res) => {
  try {
    let p = await paymentService.getPayment(req.params.id);
    if (!p) return res.status(404).json({ error: 'NOT_FOUND' });
    if (req.member && p.memberId && p.memberId !== req.member.id && p.payerMemberId !== req.member.id)
      return res.status(403).json({ error: 'FORBIDDEN' });
    // 街口付款單仍待付款：順便問街口一次（回呼可能沒送到）；最多等 4 秒，失敗或逾時就照舊回報目前狀態
    if (p.provider === 'jkopay' && p.status === 'pending') {
      try {
        const r = await Promise.race([paymentService.reconcileJkopayPayment(p.id), new Promise(res2 => setTimeout(() => res2(null), 4000))]);
        if (r && r.paid) p = (await paymentService.getPayment(req.params.id)) || p;
      } catch (e) { /* 補查失敗不影響查詢 */ }
    }
    res.json({ id: p.id, status: p.status, amount: p.amount, provider: p.provider, paymentUrl: p.paymentUrl,
      orderType: p.orderType, relatedId: p.relatedId || null, gymId: p.gymId || null, memberId: p.memberId || null,
      // 付款完成後要回到的頁面（僅允許站內 /member/ 路徑；例如入場頁續約附加付完款接著入場）
      returnTo: (typeof p.orderRef?.returnTo === 'string' && /^\/member\/[A-Za-z0-9/_?=&.-]*$/.test(p.orderRef.returnTo)) ? p.orderRef.returnTo : null });
  } catch (err) {
    res.status(500).json({ error: 'SERVER_ERROR', message: err.message });
  }
});

// ── LINE Pay 付款完成導回（用戶瀏覽器 GET）：確認請款 → 一律導向前端付款結果頁 ──────────────
// 其他付款商的結果由 server-to-server callback 權威判定，瀏覽器只回前端結果頁；此路由僅 linepay 使用。
// 不論確認成功或失敗都 302 回結果頁，由結果頁讀付款單狀態呈現（避免客人看到後端的 JSON）。
router.get('/linepay/return', async (req, res) => {
  const client = (process.env.CLIENT_URL || 'https://app.redrocktaiwan.com').replace(/\/$/, '');
  const orderId = req.query?.orderId || '';
  try { await paymentService.handleCallback('linepay', req); }
  catch (err) { console.error('[linepay/return]', err.code || err.message); }
  res.redirect(302, `${client}/payment/result?paymentId=${encodeURIComponent(orderId)}`);
});

// ── gateway 回呼（公開，adapter 內驗簽）────────────────────────────
router.post('/:provider/callback', async (req, res) => {
  try {
    const result = await paymentService.handleCallback(req.params.provider, req);
    res.json({ received: true, status: result.payment.status });
  } catch (err) {
    if (err.code) return res.status(400).json(err);
    res.status(500).json({ error: 'SERVER_ERROR', message: err.message });
  }
});

// ── 【mock 專用】模擬付款完成（僅非正式環境；正式環境一律 404，避免任意標記已付）──
router.post('/mock/pay', async (req, res) => {
  if (process.env.NODE_ENV === 'production') return res.status(404).json({ error: 'NOT_FOUND' });
  try {
    const paymentId = req.body.paymentId || req.query.paymentId;
    const success = req.body.success !== false;
    const result = await paymentService.handleCallback('mock', { body: { paymentId, success } });
    res.json({ paid: result.payment.status === 'paid', status: result.payment.status });
  } catch (err) {
    if (err.code) return res.status(400).json(err);
    res.status(500).json({ error: 'SERVER_ERROR', message: err.message });
  }
});

module.exports = router;
