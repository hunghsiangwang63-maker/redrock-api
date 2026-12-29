/**
 * 排班表路由
 */
const express = require('express');
const router = express.Router();
const { body, validationResult } = require('express-validator');
const { authenticate, checkPermission } = require('../middleware/auth');
const scheduleService = require('../services/scheduleService');
const { getDb } = require('../config/firebase');

const { validateWithMessage: validate } = require('../middleware/validate');

// ── 權限輔助：gym_manager只能操作自己館，super_admin不限 ────────────
const resolveGymId = (req, requestedGymId) => {
  if (req.staff.role === 'super_admin') return requestedGymId || req.staff.gymId;
  return req.staff.gymId; // gym_manager/full_time/part_time 一律鎖定自己館，即使body帶了別的gymId也忽略
};

// ── POST /schedule - 新增排班 ──────────────────────────────────────
router.post('/',
  authenticate, checkPermission('schedule.manage'),
  [
    body('staffId').notEmpty().withMessage('請指定員工'),
    body('date').isDate().withMessage('請輸入有效日期'),
    body('type').isIn(['full_day', 'custom']).withMessage('type 必須為 full_day 或 custom'),
  ],
  validate,
  async (req, res) => {
    try {
      const gymId = resolveGymId(req, req.body.gymId);
      const shift = await scheduleService.createShift({
        gymId,
        staffId: req.body.staffId,
        staffName: req.body.staffName,
        date: req.body.date,
        type: req.body.type,
        startTime: req.body.startTime,
        endTime: req.body.endTime,
        note: req.body.note,
        createdBy: req.staff.id,
        actor: { id: req.staff.id, name: req.staff.name },
      });
      res.status(201).json({ shift, message: '排班已新增' });
    } catch (err) {
      if (err.code) return res.status(400).json(err);
      res.status(500).json({ error: 'SERVER_ERROR', message: err.message });
    }
  }
);

// ── POST /schedule/recurring - 批次建立固定週班 ──────────────────────
router.post('/recurring',
  authenticate, checkPermission('schedule.manage'),
  [
    body('staffId').notEmpty().withMessage('請指定員工'),
    body('weekdays').isArray({ min: 1 }).withMessage('請至少選擇一個星期幾'),
    body('type').isIn(['full_day', 'custom']).withMessage('type 必須為 full_day 或 custom'),
    body('rangeStart').isDate().withMessage('請輸入有效的開始日期'),
    body('rangeEnd').isDate().withMessage('請輸入有效的結束日期'),
  ],
  validate,
  async (req, res) => {
    try {
      const gymId = resolveGymId(req, req.body.gymId);
      const result = await scheduleService.createRecurringShifts({
        gymId,
        staffId: req.body.staffId,
        staffName: req.body.staffName,
        weekdays: req.body.weekdays,
        type: req.body.type,
        startTime: req.body.startTime,
        endTime: req.body.endTime,
        note: req.body.note,
        rangeStart: req.body.rangeStart,
        rangeEnd: req.body.rangeEnd,
        createdBy: req.staff.id,
        actor: { id: req.staff.id, name: req.staff.name },
      });
      res.status(201).json({
        ...result,
        message: `已建立 ${result.createdCount} 筆排班` +
          (result.skippedClosed > 0 ? `，${result.skippedClosed} 天因休館跳過` : '') +
          (result.skippedDuplicate > 0 ? `，${result.skippedDuplicate} 天因當天已有整天班跳過` : '') +
          (result.adjustedSpecial > 0 ? `，${result.adjustedSpecial} 天已調整為特殊營業時段` : ''),
      });
    } catch (err) {
      if (err.code) return res.status(400).json(err);
      res.status(500).json({ error: 'SERVER_ERROR', message: err.message });
    }
  }
);

// ── PUT /schedule/:shiftId - 修改排班 ──────────────────────────────
router.put('/:shiftId',
  authenticate, checkPermission('schedule.manage'),
  async (req, res) => {
    try {
      const shift = await scheduleService.updateShift(req.params.shiftId, req.body, { id: req.staff.id, name: req.staff.name });
      res.json({ shift, message: '排班已更新' });
    } catch (err) {
      if (err.code) return res.status(400).json(err);
      res.status(500).json({ error: 'SERVER_ERROR', message: err.message });
    }
  }
);

// ── DELETE /schedule/:shiftId - 刪除排班 ───────────────────────────
router.delete('/:shiftId',
  authenticate, checkPermission('schedule.manage'),
  async (req, res) => {
    try {
      await scheduleService.deleteShift(req.params.shiftId, { id: req.staff.id, name: req.staff.name });
      res.json({ message: '排班已刪除' });
    } catch (err) {
      if (err.code) return res.status(400).json(err);
      res.status(500).json({ error: 'SERVER_ERROR', message: err.message });
    }
  }
);

// ── POST /schedule/clear-month - 清空某館某月所有排班 ──────────────
router.post('/clear-month',
  authenticate, checkPermission('schedule.manage'),
  async (req, res) => {
    try {
      const gymId = resolveGymId(req, req.body.gymId);
      const month = req.body.month;
      if (!gymId || !month) return res.status(400).json({ error: 'MISSING_PARAM', message: '請指定場館與月份' });
      const deleted = await scheduleService.clearMonthShifts(gymId, month, { id: req.staff.id, name: req.staff.name });
      res.json({ deleted, message: `已清空 ${month} 共 ${deleted} 筆排班` });
    } catch (err) {
      if (err.code) return res.status(400).json(err);
      res.status(500).json({ error: 'SERVER_ERROR', message: err.message });
    }
  }
);

// ── POST /schedule/copy-previous - 複製上月排班到本月（以星期為主）──
router.post('/copy-previous',
  authenticate, checkPermission('schedule.manage'),
  async (req, res) => {
    try {
      const gymId = resolveGymId(req, req.body.gymId);
      const month = req.body.month;
      if (!gymId || !month) return res.status(400).json({ error: 'MISSING_PARAM', message: '請指定場館與月份' });
      const result = await scheduleService.copyPreviousMonthShifts(gymId, month, req.staff.id, { id: req.staff.id, name: req.staff.name });
      res.json({ ...result, message: `已從 ${result.prevMonth} 複製 ${result.created} 筆排班（原 ${result.prevCount} 筆，以星期對應）` });
    } catch (err) {
      if (err.code) return res.status(400).json(err);
      res.status(500).json({ error: 'SERVER_ERROR', message: err.message });
    }
  }
);

// ── GET /schedule/my-upcoming - 登入員工本人近 N 日排班（待辦頁用，僅回自己）──
// 前端傳 from/to（YYYY-MM-DD，用使用者本地時區計算）；站台/值班帳號無對應排班→回空陣列。
router.get('/my-upcoming',
  authenticate,
  async (req, res) => {
    try {
      const staffId = req.staff?.id;
      if (!staffId) return res.json({ shifts: [] });
      const { from, to } = req.query;
      if (!/^\d{4}-\d{2}-\d{2}$/.test(from || '') || !/^\d{4}-\d{2}-\d{2}$/.test(to || '')) {
        return res.status(400).json({ error: 'BAD_RANGE', message: '需提供 from/to（YYYY-MM-DD）' });
      }
      const shifts = await scheduleService.getUpcomingShiftsForStaff(staffId, from, to);
      res.json({ shifts });
    } catch (err) {
      res.status(500).json({ error: 'SERVER_ERROR', message: err.message });
    }
  }
);

// ── GET /schedule/my-courses - 登入員工本人當月「帶課」場次（教練視角；含代班/停課/補課人數）──
// 課程 instructor 為自由文字暱稱，比對規則見 coachCourseService。值班(operator)＝打卡的那位員工，可看自己的帶課；純館別電腦帳號無個人身分→回空陣列。
router.get('/my-courses',
  authenticate,
  async (req, res) => {
    try {
      // 值班（operator）token 就是「打卡值班的那位員工」（req.staff 已帶該員工的姓名與別名），可看自己的帶課；純館別電腦 token 過不了 authenticate
      if (req.staff?.type && !['staff', 'operator'].includes(req.staff.type)) return res.json({ sessions: [] });
      const month = /^\d{4}-\d{2}$/.test(req.query.month || '') ? req.query.month : require('dayjs')().format('YYYY-MM');
      const sessions = await require('../services/coachCourseService').getMyMonthSessions(req.staff, month);
      res.json({ sessions, month });
    } catch (err) { res.status(500).json({ error: 'SERVER_ERROR', message: err.message }); }
  }
);

// ── GET /schedule/my-courses/:sessionId/roster - 本人場次的學員名單（驗證為本人場次；不含電話）──
router.get('/my-courses/:sessionId/roster',
  authenticate,
  async (req, res) => {
    try {
      const svc = require('../services/coachCourseService');
      if (req.staff?.type && !['staff', 'operator'].includes(req.staff.type)) return res.status(403).json({ error: 'FORBIDDEN' });
      if (!(await svc.isMySession(req.staff, req.params.sessionId))) return res.status(403).json({ error: 'NOT_YOUR_SESSION', message: '非您帶的課程場次' });
      res.json({ roster: await svc.getMyRoster(req.params.sessionId) });
    } catch (err) { res.status(500).json({ error: 'SERVER_ERROR', message: err.message }); }
  }
);

// ── GET /schedule - 查詢某館某月份排班（月曆檢視，所有員工皆可查看自己館）──
router.get('/',
  authenticate, checkPermission('schedule.read'),
  async (req, res) => {
    try {
      const gymId = resolveGymId(req, req.query.gymId);
      const yearMonth = req.query.month || require('dayjs')().format('YYYY-MM');
      if (!gymId) return res.status(400).json({ error: 'MISSING_GYM', message: '請指定場館' });
      const shifts = await scheduleService.getMonthlyShifts(gymId, yearMonth);
      res.json({ shifts, gymId, month: yearMonth });
    } catch (err) {
      res.status(500).json({ error: 'SERVER_ERROR', message: err.message });
    }
  }
);

// ── GET /schedule/hours-summary - 月工時統計（管理端）───────────────
router.get('/hours-summary',
  authenticate, checkPermission('schedule.manage'),
  async (req, res) => {
    try {
      const gymId = resolveGymId(req, req.query.gymId);
      const yearMonth = req.query.month || require('dayjs')().format('YYYY-MM');
      if (!gymId) return res.status(400).json({ error: 'MISSING_GYM', message: '請指定場館' });
      const summary = await scheduleService.getMonthlyHoursSummary(gymId, yearMonth);
      res.json({ summary, gymId, month: yearMonth });
    } catch (err) {
      res.status(500).json({ error: 'SERVER_ERROR', message: err.message });
    }
  }
);

// ── GET /schedule/staff-list - 取得館內員工清單（排班指派用）─────────
router.get('/staff-list',
  authenticate, checkPermission('schedule.manage'),
  async (req, res) => {
    try {
      const gymId = resolveGymId(req, req.query.gymId);
      if (!gymId) return res.status(400).json({ error: 'MISSING_GYM', message: '請指定場館' });
      const db = getDb();
      const snap = await db.collection('staff')
        .where('gymId', '==', gymId)
        .where('isActive', '==', true)
        .get();
      const staffList = snap.docs.map(d => ({ id: d.id, name: d.data().name, role: d.data().role }));
      res.json({ staffList });
    } catch (err) {
      res.status(500).json({ error: 'SERVER_ERROR', message: err.message });
    }
  }
);


// ── GET /schedule/settings/:gymId - 取得排班工時設定 ──────────────
router.get('/settings/:gymId',
  authenticate,
  async (req, res) => {
    try {
      const db = getDb();
      const doc = await db.collection('systemSettings').doc('scheduleHours_' + req.params.gymId).get();
      const defaultHours = { 0:11, 1:9, 2:9, 3:9, 4:9, 5:9, 6:12 };
      const settings = doc.exists ? doc.data() : { gymId: req.params.gymId, standardHours: defaultHours };
      res.json({ settings });
    } catch(err) { res.status(500).json({ error: 'SERVER_ERROR', message: err.message }); }
  }
);

// ── PUT /schedule/settings/:gymId - 更新排班工時設定 ──────────────
router.put('/settings/:gymId',
  authenticate, checkPermission('settings.manage'),
  async (req, res) => {
    try {
      const db = getDb();
      const { standardHours } = req.body;
      await db.collection('systemSettings').doc('scheduleHours_' + req.params.gymId).set({
        gymId: req.params.gymId,
        standardHours,
        updatedAt: new Date(),
      });
      res.json({ success: true });
    } catch(err) { res.status(500).json({ error: 'SERVER_ERROR', message: err.message }); }
  }
);

// ── 排班行事曆重要事項標籤（休館/比賽/維修等；獨立於員工排班，不綁 staffId）──
// GET 查詢範圍：gymId 指定館 + 全館（gymId:null）事項皆回傳；權限比照排班（read=查看、manage=新增/改/刪）。
// ── GET /schedule/history?date=YYYY-MM-DD&gymId= - 某館某天的排班／重要事項異動歷程（新→舊，最多 50 筆）──
// 所有員工帳號皆可查（排班內容視窗小字用）；一般帳號鎖自己館，super_admin 可指定館別。
router.get('/history', authenticate, async (req, res) => {
  try {
    const date = String(req.query.date || '');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return res.status(400).json({ error: 'INVALID_DATE', message: '請提供日期（YYYY-MM-DD）' });
    // gymId=__all__＝「全館」重要事項（gymId 為 null）的歷程，任何員工可查
    const gymId = req.query.gymId === '__all__' ? null
      : (req.staff.role === 'super_admin' ? (req.query.gymId || req.staff.gymId || null) : req.staff.gymId);
    const history = await scheduleService.getScheduleHistory({ gymId, date });
    res.json({ history });
  } catch (err) {
    res.status(500).json({ error: 'SERVER_ERROR', message: err.message });
  }
});

router.get('/events',
  authenticate, checkPermission('schedule.read'),
  async (req, res) => {
    try {
      const gymId = resolveGymId(req, req.query.gymId);
      const yearMonth = req.query.month || require('dayjs')().format('YYYY-MM');
      if (!gymId) return res.status(400).json({ error: 'MISSING_GYM', message: '請指定場館' });
      const events = await scheduleService.getMonthlyScheduleEvents(gymId, yearMonth);
      res.json({ events, gymId, month: yearMonth });
    } catch (err) {
      res.status(500).json({ error: 'SERVER_ERROR', message: err.message });
    }
  }
);

router.post('/events',
  authenticate, checkPermission('schedule.events'),
  [
    body('date').isDate().withMessage('請輸入有效日期'),
    body('endDate').optional({ checkFalsy: true }).isDate().withMessage('結束日期格式不正確'),
    body('category').isIn(['closure', 'competition', 'maintenance', 'routesetting', 'group_experience', 'holiday', 'other']).withMessage('類別不正確'),
  ],
  validate,
  async (req, res) => {
    try {
      // gymId 未帶（或 super_admin 明確帶 null/空字串）＝全館皆顯示；一般帳號一律鎖自己館
      const gymId = req.staff.role === 'super_admin' ? (req.body.gymId || null) : req.staff.gymId;
      const event = await scheduleService.createScheduleEvent({
        gymId, date: req.body.date, endDate: req.body.endDate || null, allDay: req.body.allDay,
        startTime: req.body.startTime, endTime: req.body.endTime,
        category: req.body.category, title: req.body.title, note: req.body.note,
        createdBy: req.staff.id, actor: { id: req.staff.id, name: req.staff.name },
      });
      res.status(201).json({ event, message: '重要事項已新增' });
    } catch (err) {
      if (err.code) return res.status(400).json(err);
      res.status(500).json({ error: 'SERVER_ERROR', message: err.message });
    }
  }
);

// ── POST /events/recurring - 重要事項循環安排（每週／每兩週／每月固定日期，起始日期起算最長 6 個月，
// 可帶 endDate 自訂結束日期，不可超過 6 個月上限）──
router.post('/events/recurring',
  authenticate, checkPermission('schedule.events'),
  [
    body('startDate').isDate().withMessage('請輸入有效起始日期'),
    body('endDate').optional({ checkFalsy: true }).isDate().withMessage('結束日期格式不正確'),
    body('recurType').isIn(['weekly', 'biweekly', 'monthly']).withMessage('循環類型不正確'),
    body('category').isIn(['closure', 'competition', 'maintenance', 'routesetting', 'group_experience', 'holiday', 'other']).withMessage('類別不正確'),
  ],
  validate,
  async (req, res) => {
    try {
      const gymId = req.staff.role === 'super_admin' ? (req.body.gymId || null) : req.staff.gymId;
      const result = await scheduleService.createRecurringScheduleEvents({
        gymId, startDate: req.body.startDate, endDate: req.body.endDate || null, recurType: req.body.recurType,
        allDay: req.body.allDay, startTime: req.body.startTime, endTime: req.body.endTime,
        category: req.body.category, title: req.body.title, note: req.body.note,
        createdBy: req.staff.id, actor: { id: req.staff.id, name: req.staff.name },
      });
      res.status(201).json({ ...result, message: `已建立 ${result.count} 筆循環重要事項` });
    } catch (err) {
      if (err.code) return res.status(400).json(err);
      res.status(500).json({ error: 'SERVER_ERROR', message: err.message });
    }
  }
);

// scope（single｜following｜all）決定套用範圍——single＝只有這一筆；following＝這筆及同系列
// 日期在它之後（含）的所有筆；all＝整個循環系列。非循環系列事項一律視同 single（後端權威判斷，
// 不理會前端傳錯的 scope）。
router.put('/events/:eventId',
  authenticate, checkPermission('schedule.events'),
  async (req, res) => {
    try {
      const scope = ['single', 'following', 'all'].includes(req.body.scope) ? req.body.scope : 'single';
      const result = await scheduleService.updateScheduleEvent(req.params.eventId, req.body, scope, { id: req.staff.id, name: req.staff.name });
      const message = result.count > 1 ? `已更新 ${result.count} 筆重要事項` : '重要事項已更新';
      res.json({ ...result, message });
    } catch (err) {
      if (err.code) return res.status(400).json(err);
      res.status(500).json({ error: 'SERVER_ERROR', message: err.message });
    }
  }
);

router.delete('/events/:eventId',
  authenticate, checkPermission('schedule.events'),
  async (req, res) => {
    try {
      const scope = ['single', 'following', 'all'].includes(req.query.scope) ? req.query.scope : 'single';
      const result = await scheduleService.deleteScheduleEvent(req.params.eventId, scope, { id: req.staff.id, name: req.staff.name });
      const message = result.count > 1 ? `已刪除 ${result.count} 筆重要事項` : '重要事項已刪除';
      res.json({ ...result, message });
    } catch (err) {
      if (err.code) return res.status(400).json(err);
      res.status(500).json({ error: 'SERVER_ERROR', message: err.message });
    }
  }
);

module.exports = router;
