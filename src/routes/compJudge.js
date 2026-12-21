/**
 * 新版計分系統：裁判端 API（草稿；尚未掛到 index.js，COMP_DB_MODE 預設 legacy 時一律 503）。
 * 登入：臨時代碼（免登入、限流）或會員帳號（須為席位持有人）；成績一律走後端（見 compSeatService）。
 */
const express = require('express');
const jwt = require('jsonwebtoken');
const rateLimit = require('express-rate-limit');
const { authenticateMember } = require('../middleware/auth');
const { requireMerged, getCompStore } = require('../services/comp/compDb');
const T = require('../services/comp/compSeatService');

const router = express.Router();
const send = (res, e) => {
  if (e && e.code && /^[A-Z_]+$/.test(e.code)) return res.status(e.code === 'COMP_NOT_FOUND' ? 404 : ['INVALID_TOKEN', 'SEAT_REVOKED'].includes(e.code) ? 401 : e.code === 'MODE_CHANGED' ? 409 : 400).json({ error: e.code, message: e.message });
  console.error('[compJudge]', e); return res.status(500).json({ error: 'SERVER_ERROR', message: '伺服器錯誤' });
};
// 代碼猜測限流：每個 IP 每 15 分鐘 20 次
const resultLimiter = rateLimit({ windowMs: 60 * 1000, max: 6000, standardHeaders: true, legacyHeaders: false, message: { error: 'RATE_LIMITED', message: '請求過於頻繁，請稍後再試' } });
const codeLimiter = rateLimit({ windowMs: 15 * 60 * 1000, max: 20, standardHeaders: true, legacyHeaders: false, message: { error: 'RATE_LIMITED', message: '嘗試次數過多，請稍後再試' } });

router.post('/:id/login-code', requireMerged, codeLimiter, async (req, res) => {
  try { res.json(await T.loginCode(getCompStore(), jwt, { compId: req.params.id, code: (req.body || {}).code })); } catch (e) { send(res, e); }
});
router.get('/my-active', requireMerged, authenticateMember, async (req, res) => {
  try { res.json({ items: await T.myActiveSeats(getCompStore(), { memberId: req.member.id }) }); } catch (e) { send(res, e); }
});
router.get('/:id/my-seats', requireMerged, authenticateMember, async (req, res) => {
  try { res.json(await T.mySeats(getCompStore(), { compId: req.params.id, memberId: req.member.id })); } catch (e) { send(res, e); }
});
router.post('/:id/login-member', requireMerged, authenticateMember, async (req, res) => {
  try { res.json(await T.loginMember(getCompStore(), jwt, { compId: req.params.id, seatId: (req.body || {}).seatId, memberId: req.member.id })); } catch (e) { send(res, e); }
});

// 裁判頁資料（僅被指派的組別輪次；無個資）
router.get('/:id/data', requireMerged, async (req, res) => {
  try {
    const claims = T.verifyJudgeToken(jwt, (req.headers.authorization || '').replace(/^Bearer\s+/i, ''));
    if (claims.compId !== req.params.id) return res.status(403).json({ error: 'WRONG_COMP', message: '憑證與賽事不符' });
    res.json(await T.judgeData(getCompStore(), { claims }));
  } catch (e) { send(res, e); }
});

// 送出成績（裁判憑證在 Authorization: Bearer）
router.put('/:id/result', requireMerged, resultLimiter, async (req, res) => {
  try {
    const token = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    const claims = T.verifyJudgeToken(jwt, token);
    if (claims.compId !== req.params.id) return res.status(403).json({ error: 'WRONG_COMP', message: '憑證與賽事不符' });
    const b = req.body || {};
    res.json(await T.submitJudgeResult(getCompStore(), { claims, categoryId: b.categoryId, round: b.round, routeIndex: Number(b.routeIndex), athleteId: b.athleteId, payload: b.payload, expectMode: b.expectMode, FieldValue: require('firebase-admin').firestore.FieldValue }));
  } catch (e) { send(res, e); }
});

// ── 雙人隊決賽：裁判送出事件（失敗／ZONE／TOP）、撤銷自己 3 分鐘內的事件、校時 ──
const TS = require('../services/comp/compTeamService');
const claimsOf = (req, id) => { const c = T.verifyJudgeToken(jwt, (req.headers.authorization || '').replace(/^Bearer\s+/i, '')); if (c.compId !== id) { const e = new Error('憑證與賽事不符'); e.code = 'WRONG_COMP'; throw e; } return c; };
router.get('/:id/time', requireMerged, (req, res) => res.json({ now: Date.now() }));
router.post('/:id/team-event', requireMerged, resultLimiter, async (req, res) => {
  try {
    const claims = claimsOf(req, req.params.id); const b = req.body || {};
    res.json(await TS.submitTeamEvent(getCompStore(), { claims, categoryId: b.categoryId, round: b.round, routeIndex: Number(b.routeIndex), athleteId: b.athleteId, type: b.type, deviceTime: b.deviceTime, clientId: b.clientId, expectMode: b.expectMode }));
  } catch (e) { send(res, e); }
});
router.post('/:id/team-event/:eid/undo', requireMerged, resultLimiter, async (req, res) => {
  try { res.json(await TS.undoTeamEvent(getCompStore(), { claims: claimsOf(req, req.params.id), eventId: req.params.eid })); } catch (e) { send(res, e); }
});

module.exports = router;
