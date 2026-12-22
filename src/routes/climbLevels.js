/**
 * 攀岩等級考核（program=spider 小蜘蛛人、program=teen 青少年，各 1~16 級，16 最入門、1 最高；畫面名稱統一叫「攀岩等級」）
 *
 * 資料：
 *  - climbLevelDefs/{program}_{level}：每級定義（練習項目 / 標準 / 體能 / 說明），管理員可編修
 *  - climbLevelRecords：每次考核紀錄（只增不改；誤登用 void 作廢，不刪除）。
 *      progress 為 50/75/90/100，100 才算通過；會員目前等級＝已通過紀錄中「級數最小」者（沒有則尚未通過任何級）
 *  - systemSettings/climbLevels：哪些班別（categoryIds）啟用等級制，沒設定用 DEFAULT_PROGRAMS
 *
 * 權限：登記考核＝任何員工（含值班 operator；教練/櫃檯/正職/管理員）；編修級別定義與作廢紀錄＝super_admin / gym_manager。
 * 會員只能看自己與自己名下子會員的等級。
 */
const express = require('express');
const router = express.Router();
const { v4: uuidv4 } = require('uuid');
const { authenticate, authenticateAny } = require('../middleware/auth');
const { checkMemberOwnership } = require('../utils/memberOwnership');
const { getDb } = require('../config/firebase');
const { taiwanToday } = require('../utils/taiwanDate');
const { isManagerRole } = require('../utils/roles');
const { uniformAge } = require('../utils/uniformAge');

const DEFS = 'climbLevelDefs';
const RECORDS = 'climbLevelRecords';
const PROGRESS_VALUES = [50, 75, 90, 100];

const { getProgram, getPrograms, programForCourse } = require('../config/spiderProgram');

const isAdmin = (staff) => staff && isManagerRole(staff.role);
const requireAdmin = (req, res, next) => (isAdmin(req.staff)
  ? next()
  : res.status(403).json({ error: 'FORBIDDEN', message: '僅管理員可操作' }));

const defId = (program, level) => `${program}_${level}`;

const listDefs = async (db, program) => {
  const snap = await db.collection(DEFS).where('program', '==', program).get();
  return snap.docs.map(d => d.data()).sort((a, b) => b.level - a.level);
};

// 會員目前等級＋紀錄（紀錄新到舊）
const memberSummary = async (db, memberId, program) => {
  const snap = await db.collection(RECORDS).where('memberId', '==', memberId).get();
  const records = snap.docs.map(d => d.data()).filter(r => r.program === program)
    .sort((a, b) => (b.date || '').localeCompare(a.date || '') || ((b.createdAt?.toMillis?.() || 0) - (a.createdAt?.toMillis?.() || 0)));
  const valid = records.filter(r => !r.voided);
  const passed = valid.filter(r => r.passed).map(r => r.level);
  const currentLevel = passed.length ? Math.min(...passed) : null; // null＝尚未通過任何級
  // 各級最新進度（進行中的級別）
  const byLevel = {};
  valid.forEach(r => { if (!byLevel[r.level]) byLevel[r.level] = r; });
  return { memberId, program, currentLevel, passedLevels: [...new Set(passed)].sort((a, b) => b - a), byLevel, records };
};

// ── 級別定義 ───────────────────────────────────────────────
// GET /climb-levels/:program/defs（員工與會員皆可看）
router.get('/:program/defs', authenticateAny, async (req, res) => {
  try {
    const db = getDb();
    const prog = await getProgram(db, req.params.program);
    if (!prog) return res.status(404).json({ error: 'PROGRAM_NOT_FOUND' });
    res.json({ program: prog, defs: await listDefs(db, prog.key) });
  } catch (e) { console.error(e); res.status(500).json({ error: 'SERVER_ERROR', message: e.message }); }
});

// PUT /climb-levels/:program/defs/:level（管理員編修）
router.put('/:program/defs/:level', authenticate, requireAdmin, async (req, res) => {
  try {
    const db = getDb();
    const prog = await getProgram(db, req.params.program);
    const level = parseInt(req.params.level, 10);
    if (!prog || !(level >= prog.minLevel && level <= prog.maxLevel)) return res.status(400).json({ error: 'INVALID_LEVEL' });
    const allowed = ['title', 'standard', 'fitness', 'description', 'group'];
    const upd = {};
    allowed.forEach(k => { if (req.body[k] !== undefined) upd[k] = String(req.body[k] ?? '').slice(0, 1000); });
    upd.updatedAt = new Date(); upd.updatedBy = req.staff.id; upd.updatedByName = req.staff.name || '';
    await db.collection(DEFS).doc(defId(prog.key, level)).set({ id: defId(prog.key, level), program: prog.key, level, ...upd }, { merge: true });
    res.json({ ok: true });
  } catch (e) { console.error(e); res.status(500).json({ error: 'SERVER_ERROR', message: e.message }); }
});

// ── 班級學員清單（登記考核用）──────────────────────────────
// GET /climb-levels/course/:courseId/students
router.get('/course/:courseId/students', authenticate, async (req, res) => {
  try {
    const db = getDb();
    const cDoc = await db.collection('courses').doc(req.params.courseId).get();
    if (!cDoc.exists) return res.status(404).json({ error: 'COURSE_NOT_FOUND' });
    const course = cDoc.data();
    const prog = programForCourse(await getPrograms(db), course);
    if (!prog) return res.json({ enabled: false, course: { id: course.id, name: course.name }, students: [] });
    const enSnap = await db.collection('courseEnrollments').where('courseId', '==', course.id).where('status', '==', 'confirmed').select('memberId', 'memberName', 'isMakeup', 'isTrial').get();
    const names = {};
    enSnap.docs.forEach(d => { const e = d.data(); if (e.memberId && !e.isMakeup && !e.isTrial) names[e.memberId] = e.memberName || ''; });
    // 制服領取筆數（未作廢）：名單標示「已領／未領」用
    const uniformCount = {}; const uniformDocs = {};
    const ids = Object.keys(names);
    for (let i = 0; i < ids.length; i += 10) {
      const us = await db.collection('uniformIssues').where('memberId', 'in', ids.slice(i, i + 10)).get();
      us.docs.forEach(d => { const u = d.data(); if (!u.voided) { uniformCount[u.memberId] = (uniformCount[u.memberId] || 0) + 1; (uniformDocs[u.memberId] = uniformDocs[u.memberId] || []).push(u); } });
    }
    const stampBal = prog.key === 'spider' ? await require('../services/stampCardService').balancesFor(db, ids, course.id).catch(() => ({})) : null;
    const students = [];
    for (const memberId of ids) {
      const sum = await memberSummary(db, memberId, prog.key);
      students.push({ memberId, name: names[memberId], stampBalance: stampBal ? (stampBal[memberId] || 0) : null, currentLevel: sum.currentLevel, lastRecord: sum.records.find(r => !r.voided) || null, uniformCount: uniformCount[memberId] || 0, ...(() => { const a = uniformAge(uniformDocs[memberId]); return { uniformLastDate: a.lastDate, uniformOver2y: a.over2y }; })() });
    }
    students.sort((a, b) => a.name.localeCompare(b.name, 'zh-Hant'));
    res.json({ enabled: true, program: { key: prog.key, name: prog.name }, course: { id: course.id, name: course.name, instructor: course.instructor || '', gymId: course.gymId }, students });
  } catch (e) { console.error(e); res.status(500).json({ error: 'SERVER_ERROR', message: e.message }); }
});

// ── 登記考核（可批次）──────────────────────────────────────
// POST /climb-levels/records  body: { courseId, date, coachName, records:[{memberId, level, progress, description, note}] }
router.post('/records', authenticate, async (req, res) => {
  try {
    const db = getDb();
    const { courseId, coachName } = req.body;
    const date = req.body.date || taiwanToday();
    const items = Array.isArray(req.body.records) ? req.body.records : [];
    if (!items.length) return res.status(400).json({ error: 'NO_RECORDS', message: '沒有要登記的資料' });
    if (items.length > 100) return res.status(400).json({ error: 'TOO_MANY', message: '一次最多 100 筆' });
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || date > taiwanToday()) return res.status(400).json({ error: 'INVALID_DATE', message: '考核日期不可晚於今天' });
    let course = null;
    if (courseId) {
      const cDoc = await db.collection('courses').doc(courseId).get();
      if (!cDoc.exists) return res.status(404).json({ error: 'COURSE_NOT_FOUND' });
      course = cDoc.data();
    }
    // 依班級所屬等級制（小蜘蛛人／青少年）登記；沒帶班級時用 body.program，預設小蜘蛛人
    const prog = course ? programForCourse(await getPrograms(db), course) : await getProgram(db, req.body.program || 'spider');
    if (!prog) return res.status(400).json({ error: 'NOT_ENABLED', message: '此班級未啟用等級制' });
    const coach = String(coachName ?? course?.instructor ?? '').trim().slice(0, 100);
    if (!coach) return res.status(400).json({ error: 'COACH_REQUIRED', message: '請填寫考核教練' });

    const batch = db.batch();
    const now = new Date();
    const created = [];
    for (const it of items) {
      const level = parseInt(it.level, 10);
      const progress = parseInt(it.progress, 10);
      if (!(level >= prog.minLevel && level <= prog.maxLevel)) return res.status(400).json({ error: 'INVALID_LEVEL', message: `級數需為 ${prog.minLevel}~${prog.maxLevel}` });
      if (!PROGRESS_VALUES.includes(progress)) return res.status(400).json({ error: 'INVALID_PROGRESS', message: '進度需為 50/75/90/100' });
      const mDoc = await db.collection('members').doc(String(it.memberId || '')).get();
      if (!mDoc.exists) return res.status(404).json({ error: 'MEMBER_NOT_FOUND', message: '找不到會員' });
      const id = uuidv4();
      const rec = {
        id, program: prog.key, memberId: mDoc.id, memberName: mDoc.data().name || '',
        level, progress, passed: progress === 100, date,
        coachName: coach, courseId: courseId || null, courseName: course?.name || '',
        gymId: course?.gymId || req.staff.gymId || null,
        description: String(it.description || '').slice(0, 500), note: String(it.note || '').slice(0, 500),
        voided: false, createdBy: req.staff.id, createdByName: req.staff.name || '', createdAt: now,
      };
      batch.set(db.collection(RECORDS).doc(id), rec);
      created.push(rec);
    }
    await batch.commit();
    res.status(201).json({ ok: true, count: created.length, records: created });
  } catch (e) { console.error(e); res.status(500).json({ error: 'SERVER_ERROR', message: e.message }); }
});

// POST /climb-levels/records/:id/void（管理員作廢誤登；不刪除）
router.post('/records/:id/void', authenticate, requireAdmin, async (req, res) => {
  try {
    const ref = getDb().collection(RECORDS).doc(req.params.id);
    const d = await ref.get();
    if (!d.exists) return res.status(404).json({ error: 'NOT_FOUND' });
    await ref.update({ voided: true, voidedAt: new Date(), voidedBy: req.staff.id, voidedReason: String(req.body.reason || '').slice(0, 200) });
    res.json({ ok: true });
  } catch (e) { console.error(e); res.status(500).json({ error: 'SERVER_ERROR', message: e.message }); }
});

// ── 會員等級 ───────────────────────────────────────────────
// GET /climb-levels/member/:memberId（員工；會員僅限本人或名下子會員）
router.get('/member/:memberId', authenticateAny, async (req, res) => {
  try {
    const db = getDb();
    const { memberId } = req.params;
    if (req.member && req.member.id !== memberId) {
      // 本人的子會員（含共同家長 coParentIds）；查無會員一律 403（與原行為相同）
      const deny = await checkMemberOwnership(req.member, memberId, { onMissing: 403, message: '無權限查看' });
      if (deny) return res.status(deny.status).json(deny.body);
    }
    // 決定顯示哪一個等級制：query.program 指定 → 目前正式學員所屬的 → 有考核紀錄的（最近一筆）→ 小蜘蛛人
    const spiderSvc = require('../services/spiderImportService');
    let progKey = req.query.program;
    if (!progKey) {
      const keys = await spiderSvc.activeProgramKeys(db, memberId);
      if (keys.length) progKey = keys[0];
      else {
        const rs = await db.collection(RECORDS).where('memberId', '==', memberId).get();
        const last = rs.docs.map(d => d.data()).filter(r => !r.voided).sort((a, b) => (b.date || '').localeCompare(a.date || ''))[0];
        progKey = last?.program || 'spider';
      }
    }
    const prog = await getProgram(db, progKey) || await getProgram(db, 'spider');
    const [sum, defs] = await Promise.all([memberSummary(db, memberId, prog.key), listDefs(db, prog.key)]);
    // 會員端不顯示作廢紀錄與內部欄位
    const records = req.member ? sum.records.filter(r => !r.voided).map(({ createdBy, createdByName, voided, ...r }) => r) : sum.records;
    const enrolled = await spiderSvc.hasActiveSpiderEnrollment(db, memberId, prog.key);   // 目前是否為小蜘蛛人週課的正式學員（沒有任何紀錄時也要顯示等級／制服狀態）
    res.json({ ...sum, records, defs, program: { key: prog.key, name: prog.name }, enrolled });
  } catch (e) { console.error(e); res.status(500).json({ error: 'SERVER_ERROR', message: e.message }); }
});

module.exports = router;
