/**
 * 小蜘蛛人集點卡（新竹）。權限：給點／兌換＝任何員工帳號；獎品維護與作廢＝管理員／館長；會員只能看自己與名下子會員。
 * 詳見 services/stampCardService.js
 */
const express = require('express');
const router = express.Router();
const { authenticate, authenticateAny } = require('../middleware/auth');
const { checkMemberOwnership } = require('../utils/memberOwnership');
const { getDb } = require('../config/firebase');
const { isManagerRole } = require('../utils/roles');
const svc = require('../services/stampCardService');

const requireAdmin = (req, res, next) => (req.staff && isManagerRole(req.staff.role)
  ? next() : res.status(403).json({ error: 'FORBIDDEN', message: '僅管理員可操作' }));
const fail = (res, e) => {
  if (e && e.code && e.message && e.status) return res.status(e.status).json({ error: e.code, message: e.message });
  console.error(e); return res.status(500).json({ error: 'SERVER_ERROR', message: e && e.message });
};

// 獎品清單（員工含下架；會員只看上架）
router.get('/rewards', authenticateAny, async (req, res) => {
  try { res.json({ rewards: await svc.listRewards(getDb(), { includeInactive: !!req.staff }) }); } catch (e) { fail(res, e); }
});
router.post('/rewards', authenticate, requireAdmin, async (req, res) => { try { res.json({ reward: await svc.createReward(req.body || {}, req.staff) }); } catch (e) { fail(res, e); } });
router.put('/rewards/:id', authenticate, requireAdmin, async (req, res) => { try { res.json({ reward: await svc.updateReward(req.params.id, req.body || {}, req.staff) }); } catch (e) { fail(res, e); } });

// 給點／兌換／作廢
router.post('/grant', authenticate, async (req, res) => { try { res.json(await svc.grant(req.body || {}, req.staff)); } catch (e) { fail(res, e); } });
router.post('/redeem', authenticate, async (req, res) => { try { res.json(await svc.redeem(req.body || {}, req.staff)); } catch (e) { fail(res, e); } });
router.post('/ledger/:id/void', authenticate, requireAdmin, async (req, res) => { try { res.json(await svc.voidEntry(req.params.id, req.body?.reason, req.staff)); } catch (e) { fail(res, e); } });

// 單一會員：餘額、流水帳、獎品（員工看全部含作廢；會員只看自己與名下子會員）
router.get('/member/:memberId', authenticateAny, async (req, res) => {
  try {
    if (req.member && req.member.id !== req.params.memberId) {
      const deny = await checkMemberOwnership(req.member, req.params.memberId, { onMissing: 403, message: '無權限查看' });
      if (deny) return res.status(deny.status).json(deny.body);
    }
    res.json(await svc.memberView(getDb(), req.params.memberId, { forStaff: !!req.staff }));
  } catch (e) { fail(res, e); }
});

module.exports = router;
