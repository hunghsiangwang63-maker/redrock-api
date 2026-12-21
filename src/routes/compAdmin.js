/**
 * 新版計分系統：賽事管理 API（草稿；尚未掛到 index.js，COMP_DB_MODE 預設 legacy 時一律 503）。
 * 目前只有「結束輪次／晉級」；其他端點見 docs/comp-new-system-spec.md §2。
 */
const express = require('express');
const { authenticate, auditLog } = require('../middleware/auth');
const { requireMerged, getCompStore } = require('../services/comp/compDb');
const S = require('../services/comp/compFinishService');
const R = require('../services/comp/compResultService');
const T = require('../services/comp/compSeatService');
const Ath = require('../services/comp/compAthleteService');
const Cfg = require('../services/comp/compSettingsService');
const Ext = require('../services/comp/compExtrasService');
const LC = require('../services/comp/compLifecycleService');
const multer = require('multer');
const { readSheetRows } = require('../utils/xlsxReader');
const sheetUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 2 * 1024 * 1024, files: 1 } });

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

// 我可以管理的賽事清單（總管理者／館長看全部；其他員工只看被指派為管理員的）
router.get('/', requireMerged, authenticate, async (req, res) => {
  try {
    const snap = await getCompStore().collection('competitions').get();
    const list = snap.docs.map((d) => ({ id: d.id, ...d.data() })).filter((c) => S.canManage(c, req.staff))
      .map((c) => ({ id: c.id, name: (c.meta && c.meta.name) || '', date: (c.meta && c.meta.date) || '', status: c.status || 'live', scoringOpen: !!c.scoringOpen, listed: c.listed !== false }))
      .sort((a, b) => String(b.date || b.name).localeCompare(String(a.date || a.name)));
    res.json(list);
  } catch (e) { send(res, e); }
});

// 管理端總覽：賽事、選手、各輪成績（供員工端計分管理頁用引擎在前端算排名；不含任何個資）
router.get('/:id/overview', requireMerged, authenticate, async (req, res) => {
  try {
    const db = await guard(req, res); if (!db) return;
    const ref = db.collection('competitions').doc(req.params.id);
    const comp = (await ref.get()).data();
    const athletes = (await ref.collection('athletes').get()).docs.map((d) => ({ ...d.data(), id: d.id }));
    const results = {}; for (const r of ['Q', 'S', 'F']) { const s = await ref.collection('results').doc(r).get(); results[r] = s.exists ? s.data() : { routes: {} }; }
    const extra = {};
    if (comp.teamMode && comp.teamMode.enabled) { const TS = require('../services/comp/compTeamService'); extra.teams = await TS.listTeams(db, req.params.id); extra.teamEvents = await TS.listTeamEvents(db, req.params.id, { includeVoided: true }); }
    res.json({ id: req.params.id, competition: comp, athletes, results, ...extra });
  } catch (e) { send(res, e); }
});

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

// 重新計算排名：預覽（不寫入）／確認（補進新晉級者、移除不再晉級且沒成績的人、重排下一輪出場序；決賽不處理）
router.post('/:id/recalc-preview', requireMerged, authenticate, async (req, res) => {
  try { const db = await guard(req, res); if (!db) return; res.json(await S.previewRecalc(db, { compId: req.params.id })); } catch (e) { send(res, e); }
});
router.post('/:id/recalc', requireMerged, authenticate, auditLog('comp.recalc'), async (req, res) => {
  try { const db = await guard(req, res); if (!db) return; const FieldValue = require('firebase-admin').firestore.FieldValue; res.json(await S.confirmRecalc(db, { compId: req.params.id, FieldValue })); } catch (e) { send(res, e); }
});

// 賽事生命週期：刪除（僅總管理者，需輸入名稱確認）、複製當範本、重新開啟已結束的輪次
router.delete('/:id', requireMerged, authenticate, auditLog('comp.delete'), async (req, res) => {
  try {
    const db = await guard(req, res); if (!db) return;
    const r = await LC.deleteCompetition(db, { compId: req.params.id, confirmName: req.body && req.body.confirmName, actor: actorOf(req) });
    try { require('../services/comp/compPublicService').clearCache(); } catch (_) { /* 快取清除失敗不影響刪除 */ }
    // 紅石報名賽事若對接這一場，解除對接（避免之後同步寫到不存在的賽事）
    try { const main = require('../config/firebase').getDb(); const q = await main.collection('competitions').where('compDocId', '==', req.params.id).get(); for (const d of q.docs) await d.ref.update({ compDocId: require('firebase-admin').firestore.FieldValue.delete() }); r.unlinked = q.size; } catch (e) { r.unlinkError = true; console.error('[comp.delete] unlink', e.message); }
    res.json(r);
  } catch (e) { send(res, e); }
});
router.post('/:id/duplicate', requireMerged, authenticate, auditLog('comp.duplicate'), async (req, res) => {
  try { const db = await guard(req, res); if (!db) return; res.json(await LC.duplicateCompetition(db, { compId: req.params.id, name: req.body && req.body.name, date: req.body && req.body.date, actor: actorOf(req) })); } catch (e) { send(res, e); }
});
router.post('/:id/categories/:cat/rounds/:round/reopen', requireMerged, authenticate, auditLog('comp.reopen_round'), async (req, res) => {
  try { const db = await guard(req, res); if (!db) return; res.json(await LC.reopenRound(db, { compId: req.params.id, categoryId: req.params.cat, round: req.params.round, actor: actorOf(req) })); } catch (e) { send(res, e); }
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
    const result = await R.computeFinalStandings(db, { compId: req.params.id, actor: { id: req.staff.id, name: req.staff.name } });
    // 自動寫回會員紀錄（2026-12-20）：算完最終名次後，對應的紅石賽事（compDocId＝此賽事）立刻把名次／參賽人數寫進各報名紀錄，
    // 不再需要員工按「拉取成績」。寫回失敗不影響最終名次本身，結果附在回應 writeback，員工端可再手動重試。
    let writeback = [];
    try {
      const rr = await require('../config/firebase').getDb().collection('competitions').where('compDocId', '==', req.params.id).limit(3).get();
      for (const d of rr.docs) {
        try { writeback.push({ competitionId: d.id, ...(await require('../services/competitionService').syncFinalResults(d.id)) }); }
        catch (e2) { if (e2 && e2.code === 'NOT_COMP_SCORING') continue; writeback.push({ competitionId: d.id, error: (e2 && (e2.message || e2.code)) || String(e2) }); }
      }
    } catch (e3) { writeback = [{ error: e3.message }]; }
    res.json({ ...result, writeback });
  } catch (e) { send(res, e); }
});

// ── 裁判席位與臨時代碼、賽事管理員 ──
const actorOf = (req) => ({ id: req.staff.id, name: req.staff.name, role: req.staff.role });
const memberExists = async (id) => (await require('../config/firebase').getDb().collection('members').doc(String(id)).get()).exists;
const lookupStaff = async (id) => { const d = await require('../config/firebase').getDb().collection('staff').doc(String(id)).get(); return d.exists ? { id: d.id, ...d.data() } : null; };
const sendSeat = (res, e) => (e && e.problems ? res.status(400).json({ error: e.code, message: e.message, problems: e.problems }) : e && e.notFound ? res.status(400).json({ error: e.code, message: e.message, notFound: e.notFound }) : send(res, e));

// 管理端檢視：席位＋持有人類型（會員顯示姓名；不回傳代碼或雜湊）
router.get('/:id/seats', requireMerged, authenticate, async (req, res) => {
  try {
    const db = await guard(req, res); if (!db) return;
    const comp = (await db.collection('competitions').doc(req.params.id).get()).data();
    const out = [];
    for (const s of comp.seats || []) {
      const p = (await db.collection('competitions').doc(req.params.id).collection('seatPrivate').doc(s.id).get()).data() || {};
      let holder = null;
      if (p.holder && p.holder.type === 'member') { const m = await require('../config/firebase').getDb().collection('members').doc(p.holder.memberId).get(); holder = { type: 'member', memberId: p.holder.memberId, name: m.exists ? m.data().name : '' }; }
      else if (p.holder) holder = { type: 'code', issuedAt: p.codeIssuedAt || null };
      out.push({ ...s, holder });
    }
    res.json({ seats: out, managers: comp.managers || [] });
  } catch (e) { send(res, e); }
});
router.put('/:id/seats', requireMerged, authenticate, auditLog('comp.seats_save'), async (req, res) => {
  try { const db = await guard(req, res); if (!db) return; res.json(await T.saveSeats(db, { compId: req.params.id, seats: (req.body || {}).seats, actor: actorOf(req) })); } catch (e) { sendSeat(res, e); }
});
router.post('/:id/seats/:seatId/member', requireMerged, authenticate, auditLog('comp.seat_member'), async (req, res) => {
  try { const db = await guard(req, res); if (!db) return; res.json(await T.assignMember(db, { compId: req.params.id, seatId: req.params.seatId, memberId: (req.body || {}).memberId, actor: actorOf(req), memberExists })); } catch (e) { sendSeat(res, e); }
});
router.post('/:id/seats/:seatId/code', requireMerged, authenticate, auditLog('comp.seat_code'), async (req, res) => {
  try { const db = await guard(req, res); if (!db) return; res.json(await T.issueCode(db, { compId: req.params.id, seatId: req.params.seatId, actor: actorOf(req) })); } catch (e) { sendSeat(res, e); }
});
router.delete('/:id/seats/:seatId/holder', requireMerged, authenticate, auditLog('comp.seat_revoke'), async (req, res) => {
  try { const db = await guard(req, res); if (!db) return; res.json(await T.revokeSeat(db, { compId: req.params.id, seatId: req.params.seatId, actor: actorOf(req) })); } catch (e) { sendSeat(res, e); }
});
router.put('/:id/managers', requireMerged, authenticate, auditLog('comp.managers_set'), async (req, res) => {
  try { const db = await guard(req, res); if (!db) return; res.json(await T.setManagers(db, { compId: req.params.id, staffIds: (req.body || {}).staffIds, actor: actorOf(req), lookupStaff })); } catch (e) { sendSeat(res, e); }
});

// ── 賽事設定、組別、選手 ──
const FV = () => require('firebase-admin').firestore.FieldValue;
const wrap = (fn, audit) => [requireMerged, authenticate, ...(audit ? [auditLog(audit)] : []), async (req, res) => { try { const db = await guard(req, res); if (!db) return; res.json(await fn(db, req)); } catch (e) { sendSeat(res, e); } }];

// ── 雙人隊賽制：賽制設定、隊伍、決賽事件更正、隊伍排名 ──
const TS = require('../services/comp/compTeamService');
router.put('/:id/team-mode', ...wrap((db, req) => TS.saveTeamMode(db, { compId: req.params.id, mode: req.body || {}, actor: actorOf(req) }), 'comp.team_mode'));
router.get('/:id/teams', ...wrap((db, req) => TS.listTeams(db, req.params.id).then((teams) => ({ teams }))));
router.put('/:id/teams', ...wrap((db, req) => TS.saveTeams(db, { compId: req.params.id, teams: (req.body || {}).teams, actor: actorOf(req) }), 'comp.teams_save'));
router.get('/:id/team-standings', ...wrap((db, req) => TS.computeTeamStandings(db, req.params.id)));
router.post('/:id/team-events', ...wrap((db, req) => TS.adminAddTeamEvent(db, { compId: req.params.id, ...(req.body || {}), routeIndex: Number((req.body || {}).routeIndex), actor: actorOf(req) }), 'comp.team_event_add'));
router.post('/:id/team-events/:eid/void', ...wrap((db, req) => TS.adminVoidTeamEvent(db, { compId: req.params.id, eventId: req.params.eid, reason: (req.body || {}).reason, actor: actorOf(req) }), 'comp.team_event_void'));

router.put('/:id/settings', ...wrap((db, req) => Cfg.updateSettings(db, { compId: req.params.id, patch: req.body || {}, actor: actorOf(req) }), 'comp.settings'));
// 對接狀態：這場計分賽事是否由紅石報名賽事對接？賽前 10 分鐘會不會自動切正式計分？
router.get('/:id/link-status', ...wrap(async (db, req) => {
  const main = require('../config/firebase').getDb();
  const snap = await main.collection('competitions').where('compDocId', '==', req.params.id).get();
  if (snap.empty) return { linked: false, reason: '沒有對接紅石報名賽事：不會自動切換，開賽前請手動按「正式計分」' };
  const c = snap.docs[0].data(); const hasTime = /^\d{2}:\d{2}$/.test(c.eventStartTime || ''); const st = hasTime ? c.eventStartTime : '09:00';
  const [hh, mm] = st.split(':').map(Number); const t = hh * 60 + mm - 10; const at = `${String(Math.floor(t / 60)).padStart(2, '0')}:${String(t % 60).padStart(2, '0')}`;
  const problems = [];
  if (c.status !== 'open') problems.push(`紅石賽事狀態是「${c.status}」（已結束／關閉），只有「進行中、尚未結束（open）」的賽事才會自動切換`);
  if (!c.eventDate) problems.push('紅石賽事沒有設定賽事日期'); if (!hasTime) problems.push('紅石賽事沒有填開賽時間，以預設 09:00 計算');
  return { linked: true, name: c.name || '', eventDate: c.eventDate || null, eventStartTime: st, startTimeDefault: !hasTime, autoSwitchAt: c.eventDate ? `${c.eventDate} ${at}` : null, autoDoneAt: c.scoringAutoEnabledAt || null, redrockStatus: c.status, problems };
}));
router.post('/:id/practice/clear', ...wrap((db, req) => Cfg.clearPractice(db, { compId: req.params.id, actor: actorOf(req) }), 'comp.practice_clear'));
router.put('/:id/categories', ...wrap((db, req) => Cfg.saveCategories(db, { compId: req.params.id, categories: (req.body || {}).categories, actor: actorOf(req) }), 'comp.categories'));

router.put('/:id/schedule-events', ...wrap((db, req) => Ext.setScheduleEvents(db, { compId: req.params.id, events: (req.body || {}).events }), 'comp.schedule_events'));
router.put('/:id/photos', ...wrap((db, req) => Ext.setPhotoAlbums(db, { compId: req.params.id, albums: (req.body || {}).albums }), 'comp.photos'));

router.post('/:id/athletes', ...wrap((db, req) => Ath.addAthlete(db, { compId: req.params.id, ...(req.body || {}) }), 'comp.athlete_add'));
router.put('/:id/athletes/:aid', ...wrap((db, req) => Ath.updateAthlete(db, { compId: req.params.id, athleteId: req.params.aid, patch: req.body || {} }), 'comp.athlete_update'));
router.delete('/:id/athletes/:aid', ...wrap((db, req) => Ath.removeAthlete(db, { compId: req.params.id, athleteId: req.params.aid, round: req.query.round || undefined, FieldValue: FV() }), 'comp.athlete_remove'));
router.post('/:id/athletes-order', ...wrap((db, req) => Ath.reorder(db, { compId: req.params.id, mode: (req.body || {}).mode }), 'comp.athlete_order'));
router.post('/:id/athletes-import', requireMerged, authenticate, auditLog('comp.athlete_import'), sheetUpload.single('file'), async (req, res) => {
  try {
    const db = await guard(req, res); if (!db) return;
    if (!req.file) return res.status(400).json({ error: 'NO_FILE', message: '請選擇檔案' });
    const { rows } = await readSheetRows(req.file.buffer, { filename: req.file.originalname, maxRows: 600 });
    res.json(await Ath.importAthletes(db, { compId: req.params.id, rows }));
  } catch (e) { sendSeat(res, e); }
});

module.exports = router;
