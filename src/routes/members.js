const { taiwanToday } = require('../utils/taiwanDate');
const express = require('express');
// 電話輸入常帶空白、連字號、括號（如「+34 622 660 168」「0912-345-678」）；驗證前先去掉，只留數字與開頭的 +
const normPhoneInput = (v) => (typeof v === 'string' ? v.replace(/[\s\-().]/g, '') : v);
const router = express.Router();
const { body, param, query, validationResult } = require('express-validator');
const { authenticate, authenticateAny, checkPermission, requireSameGym, auditLog, requireManagerOrStation, requireManager } = require('../middleware/auth');
const memberService = require('../services/memberService');
const waiverService = require('../services/waiverService');
const { checkMemberOwnership } = require('../utils/memberOwnership');
const { getDb, COLLECTIONS, FieldPath } = require('../config/firebase');
const dayjs = require('dayjs');
const XLSX = require('xlsx');
const { sanitizeSheet } = require('../utils/xlsxSafe');

// ── 驗證錯誤處理 ──────────────────────────────────────────────────
const { validate } = require('../middleware/validate');

// ── GET /members - 搜尋/列出會員 ────────────────────────────────
router.get('/',
  authenticate,
  checkPermission('members.read'),
  async (req, res) => {
    try {
      const { q, gymId, type, status, limit } = req.query;
      const members = await memberService.searchMembers({
        query: q,
        gymId: req.staff.role === 'super_admin' ? gymId : req.staff.gymId,
        limit: Math.min(parseInt(limit) || 50, 200), // 上限 200，避免超大 limit 造成 DoS
      });
      res.json({ members, count: members.length });
    } catch (err) {
      res.status(500).json({ error: err.code || 'SERVER_ERROR', message: err.message });
    }
  }
);

// ── GET /members/my/identity - 本人身份別與效期（會員首頁顯示）────────
// 回：攀岩隊員（效期內才回 since/until）＋ 課程學員（有效課程入館權益，含課名/入館效期）。
router.get('/my/identity', authenticateAny, async (req, res) => {
  try {
    if (!req.member?.id) return res.status(401).json({ error: 'UNAUTHORIZED' });
    const member = await memberService.getMember(req.member.id);
    if (!member) return res.status(404).json({ error: 'NOT_FOUND' });
    const { isActiveTeamMember } = require('../services/teamMemberService');
    const teamMember = isActiveTeamMember(member)
      ? { since: member.teamMemberSince || null, until: member.teamMemberUntil || null }
      : null;
    const checkinService = require('../services/checkinService');
    const access = await checkinService.getCourseAccess(req.member.id);
    const courseAccess = (access || []).map(a => ({
      courseName: a.courseName, gymAccessStart: a.gymAccessStart || null, gymAccessEnd: a.gymAccessEnd || null,
    }));
    // 墜測效期（權威 checkFallTest，含遞延後 currentExpiresAt）：passed→expiresAt；過期→expired+expiredAt；未測→null
    const ft = await checkinService.checkFallTest(req.member.id);
    const fallTest = ft?.passed
      ? { status: 'passed', expiresAt: ft.expiresAt || null }
      : (ft?.reason === 'expired' ? { status: 'expired', expiredAt: ft.expiredAt || null } : null);
    // 有效定期票（含臨時休館補償後到期日；已生效且未過期）
    const db = getDb();
    const today = taiwanToday();
    const passSnap = await db.collection(COLLECTIONS.MEMBER_PASSES)
      .where('memberId', '==', req.member.id).where('status', '==', 'active').get();
    const withEff = await require('../services/passExpiryService').attachEffectiveEndDates(
      passSnap.docs.map(d => ({ id: d.id, ...d.data() })));
    const passes = withEff
      .filter(p => (p.effectiveEndDate || p.endDate || '') >= today && (!p.startDate || p.startDate <= today))
      .map(p => ({
        passTypeName: p.passTypeName || '定期票',
        startDate: p.startDate || null,
        endDate: p.effectiveEndDate || p.endDate || null,
        credits: p.credits ?? null, // 回數票剩餘次數（時間票為 null）
      }));
    res.json({ teamMember, courseAccess, fallTest, passes });
  } catch (err) { res.status(500).json({ error: 'SERVER_ERROR', message: err.message }); }
});

// ── GET /members/my/alerts - 本人（含子女）被退回的轉帳訂單（首頁通知）────
// 來源＝各訂單集合 paymentStatus==='transfer_rejected'（重新上傳後回 pending_confirm 即消失）。
router.get('/my/alerts', authenticateAny, async (req, res) => {
  try {
    if (!req.member?.id) return res.status(401).json({ error: 'UNAUTHORIZED' });
    const db = getDb();
    // 子會員判定含共同家長（coParentIds），與 /members/my/children、checkMemberOwnership 一致——
    // 否則共同家長（非 parentMemberId 那位）看不到共同子女的通知。
    const [kidsSnap, coKidsSnap] = await Promise.all([
      db.collection(COLLECTIONS.MEMBERS).where('parentMemberId', '==', req.member.id).get(),
      db.collection(COLLECTIONS.MEMBERS).where('coParentIds', 'array-contains', req.member.id).get(),
    ]);
    const kidsMap = new Map();
    [...kidsSnap.docs, ...coKidsSnap.docs].forEach(d => kidsMap.set(d.id, d));
    const kids = { docs: [...kidsMap.values()] };
    const ids = [req.member.id, ...kids.docs.map(d => d.id)];
    const SOURCES = [
      { coll: 'courseEnrollments',        type: 'course',      label: '課程報名', link: '/member/courses',     name: (o) => o.courseName },
      { coll: 'experienceBookings',       type: 'experience',  label: '體驗預約', link: '/member/experience',  name: (o) => o.courseName || o.courseType },
      { coll: 'competitionRegistrations', type: 'competition', label: '比賽報名', link: '/member/competitions?tab=my', name: (o) => o.competitionName },
      { coll: 'equipmentRentals',         type: 'rental',      label: '裝備租借', link: '/member/rental',      name: (o) => o.itemName || o.equipmentName },
      { coll: 'teamApplications',         type: 'team_member', label: '入隊申請', link: '/member/team',        name: (o) => `${o.year} 年度攀岩隊` },
    ];
    const alerts = [];
    for (const src of SOURCES) {
      for (const id of ids) {
        const snap = await db.collection(src.coll)
          .where('memberId', '==', id).where('paymentStatus', '==', 'transfer_rejected').get();
        const seen = new Set();
        snap.docs.forEach(d => {
          const o = d.data();
          if (o.status === 'cancelled') return;   // 已取消/處理完成 → 通知自動消失
          const key = src.type === 'course' ? `${src.type}|${o.courseId}|${id}` : `${src.type}|${d.id}`;
          if (seen.has(key)) return;
          seen.add(key);
          alerts.push({
            type: src.type, label: src.label, link: src.link,
            name: src.name(o) || src.label,
            reason: o.paymentRejectReason || '',
            method: o.paymentMethod || null,   // 供前端文案：現金→繳費被退回、轉帳→轉帳被退回
            memberName: id === req.member.id ? null : (kids.docs.find(k => k.id === id)?.data()?.name || null),
          });
        });
      }
    }
    // 待補文件：未成年比賽報名待法定代理人簽署（本人+子女；簽署完成即消失）
    for (const id of ids) {
      // ⚠️ .select()：報名文件內嵌參賽同意書簽名圖 base64（~100KB+/筆），首頁每次開啟都打此查詢
      // （本人＋每位子女各一次）——只取通知判斷/顯示用欄位（2026-08-27 用量回查補投影）
      const snap = await db.collection('competitionRegistrations')
        .where('memberId', '==', id)
        .select('status', 'parentRequired', 'isComplete', 'competitionName', 'formReturned', 'formReturnReason',
          'formRejected', 'rejectedAlertDismissed', 'cancelledAt', 'cancelReason',
          'paymentStatus', 'refundAlertDismissed', 'refundedAt', 'refundAmount')
        .get();
      snap.docs.forEach(d => {
        const o = d.data();
        const kidName = id === req.member.id ? null : (kids.docs.find(k => k.id === id)?.data()?.name || null);
        // 未成年報名待法定代理人簽署
        if (o.status !== 'cancelled' && o.parentRequired && !o.isComplete) {
          alerts.push({
            type: 'competition_guardian_sign', kind: 'action',
            label: '比賽報名', link: '/member/competitions?tab=my',
            name: o.competitionName || '比賽',
            reason: '未成年報名待法定代理人簽署參賽同意書',
            memberName: kidName,
          });
        }
        // 報名表被管理員退回、待會員修改重送
        if (o.status !== 'cancelled' && o.formReturned) {
          alerts.push({
            type: 'competition_form_returned', kind: 'action',
            label: '比賽報名', link: '/member/competitions?tab=my',
            name: o.competitionName || '比賽',
            reason: `報名表被退回：${o.formReturnReason || '請修改後重送'}`,
            memberName: kidName,
          });
        }
        // 報名被管理員駁回取消（近 10 天，資訊性通知；可手動按「知道了」關閉，或重新報名同賽事自動消失）
        if (o.status === 'cancelled' && o.formRejected && !o.rejectedAlertDismissed) {
          const sec = o.cancelledAt?._seconds || o.cancelledAt?.seconds || 0;
          if (!sec || (Date.now() / 1000 - sec) < 10 * 86400) {
            alerts.push({
              type: 'competition_rejected', kind: 'reject', regId: d.id,
              label: '比賽報名', link: '/member/competitions?tab=my',
              name: o.competitionName || '比賽',
              reason: `報名已被駁回：${String(o.cancelReason || '').replace('管理員駁回：', '') || '請洽館方'}`,
              memberName: kidName,
            });
          }
        }
        // 退費已完成（近 14 天，資訊性通知；可手動按「知道了」關閉）
        if (o.paymentStatus === 'refunded' && !o.refundAlertDismissed) {
          const sec = o.refundedAt?._seconds || o.refundedAt?.seconds || 0;
          if (!sec || (Date.now() / 1000 - sec) < 14 * 86400) {
            alerts.push({
              type: 'competition_refund_done', kind: 'refund_done', regId: d.id,
              label: '比賽報名', link: '/member/competitions?tab=my',
              name: o.competitionName || '比賽',
              reason: `已退費 NT$${o.refundAmount || 0} 至留存帳號，如有疑問請洽館方`,
              memberName: kidName,
            });
          }
        }
      });
    }
    // 試上/體驗因場次取消（近 14 天，資訊性通知：請洽櫃檯改期或退費）
    for (const id of ids) {
      // ⚠️ .select()：試上預約文件可能內嵌簽名圖（訪客試上線上簽名），只取通知顯示欄位
      const snap = await db.collection('experienceBookings')
        .where('memberId', '==', id).where('cancelReason', '==', 'session_cancelled')
        .select('kind', 'courseName', 'courseType', 'cancelledAt', 'refundRequested', 'refundAmount')
        .get();
      snap.docs.forEach(d => {
        const o = d.data();
        const sec = o.cancelledAt?._seconds || o.cancelledAt?.seconds || 0;
        if (sec && (Date.now() / 1000 - sec) >= 14 * 86400) return;
        const kidName = id === req.member.id ? null : (kids.docs.find(k => k.id === id)?.data()?.name || null);
        alerts.push({
          type: 'experience_cancelled', kind: 'reject',
          label: o.kind === 'trial' ? '課程試上' : '體驗預約', link: '/member/experience?tab=my',
          name: o.courseName || o.courseType || '預約',
          reason: o.refundRequested
            ? `因場次取消，應退 NT$${o.refundAmount || 0}，請洽櫃檯辦理退費或改期`
            : '因場次取消，請洽櫃檯改期或退費',
          memberName: kidName,
        });
      });
    }
    // 休館停課補課券（未使用 → 提醒安排補課；用掉/過期自動消失）
    for (const id of ids) {
      const snap = await db.collection('courseMakeupRights')
        .where('memberId', '==', id).where('source', '==', 'closure').get();
      snap.docs.forEach(d => {
        const r = d.data();
        if (r.status !== 'available') return;
        if (r.expiresAt?.toDate && r.expiresAt.toDate() < new Date()) return;
        alerts.push({
          type: 'course_closure_makeup', kind: 'action',
          label: '課程停課', link: '/member/courses',
          name: r.courseName || '課程',
          reason: `${r.closureDate || ''} 因休館停課，已發放補課名額（不佔請假額度），請至課程頁安排補課`,
          memberName: id === req.member.id ? null : (kids.docs.find(k => k.id === id)?.data()?.name || null),
        });
      });
    }
    // 週課候補自動遞補為正取（未完成付款 → 提醒；付款確認後自動消失，同課程只顯示一次）
    // 單一等值查詢＋記憶體過濾（避免 !=/複合索引，比照全站慣例）
    // ⚠️ .select() 排除內嵌簽名圖等大欄位——此查詢在每次會員首頁載入時對本人+每位子女各跑一次，
    // 2026-08-19 查獲流量異常時一併找到（見 courseService.getCourses 同型註解）。
    for (const id of ids) {
      const snap = await db.collection('courseEnrollments')
        .where('memberId', '==', id).where('status', '==', 'confirmed')
        .select('courseId', 'courseName', 'promotedAt', 'paymentConfirmed', 'enrollmentFee', 'paymentMethod').get();
      const seenCourse = new Set();
      snap.docs.forEach(d => {
        const o = d.data();
        if (!o.promotedAt || o.paymentConfirmed === true) return;
        if (!((o.enrollmentFee || 0) > 0)) return;
        if (seenCourse.has(o.courseId)) return;
        seenCourse.add(o.courseId);
        alerts.push({
          type: 'course_waitlist_promoted', kind: 'action',
          label: '課程候補', link: '/member/courses?tab=my',
          name: o.courseName || '課程',
          reason: o.paymentMethod
            ? `候補已遞補為正取，應繳 NT$${o.enrollmentFee}，付款已提交、待工作人員確認`
            : `候補已遞補為正取，應繳 NT$${o.enrollmentFee}，請至課程頁選擇付款方式完成報名`,
          memberName: id === req.member.id ? null : (kids.docs.find(k => k.id === id)?.data()?.name || null),
        });
      });
    }

    res.json({ alerts });
  } catch (err) { res.status(500).json({ error: 'SERVER_ERROR', message: err.message }); }
});

// ── GET /members/my/children - 會員查詢自己的子會員 ────────────────
router.get('/my/children', authenticateAny, async (req, res) => {
  try {
    const memberId = req.member?.id;
    if (!memberId) return res.status(401).json({ error: 'UNAUTHORIZED' });
    const db = getDb();
    // 子會員判定以 parentMemberId 為準（唯一定義關係）；不再要求 isChildAccount:true，
    // 避免有 parentMemberId 但漏設旗標的子會員在家長「我的票券/課程」看不到、無法代操作。
    // 子會員＝主家長(parentMemberId) 或 共同家長(coParentIds) 為本人者
    const [snap, coSnap] = await Promise.all([
      db.collection(COLLECTIONS.MEMBERS).where('parentMemberId', '==', memberId).get(),
      db.collection(COLLECTIONS.MEMBERS).where('coParentIds', 'array-contains', memberId).get(),
    ]);
    const map = {};
    [...snap.docs, ...coSnap.docs].forEach(d => {
      if (map[d.id]) return;
      const { phone, email, ...rest } = d.data();
      map[d.id] = { id: d.id, ...rest };
    });
    res.json({ children: Object.values(map) });
  } catch (err) { res.status(500).json({ error: 'SERVER_ERROR', message: err.message }); }
});

// ── POST /members/my/children - 會員自行新增子會員 ─────────────────
// ── POST /members/my/skip-self-entry ─ 本人不入場、只幫家庭成員建立資料（略過本人入場文件 gate）──
router.post('/my/skip-self-entry', authenticateAny, async (req, res) => {
  try {
    if (!req.member?.id) return res.status(403).json({ error: 'MEMBER_ONLY', message: '限會員本人操作' });
    await getDb().collection('members').doc(req.member.id).update({ selfEntrySkipped: true, updatedAt: new Date() });
    res.json({ success: true, message: '已設定本人不入場（僅建立家庭成員資料）' });
  } catch (err) { res.status(500).json({ error: 'SERVER_ERROR', message: err.message }); }
});

// ── POST /members/my/resume-self-entry ─ 重啟本人入場文件簽署 ──
router.post('/my/resume-self-entry', authenticateAny, async (req, res) => {
  try {
    if (!req.member?.id) return res.status(403).json({ error: 'MEMBER_ONLY', message: '限會員本人操作' });
    await getDb().collection('members').doc(req.member.id).update({ selfEntrySkipped: false, updatedAt: new Date() });
    res.json({ success: true, message: '已重啟本人入場文件簽署' });
  } catch (err) { res.status(500).json({ error: 'SERVER_ERROR', message: err.message }); }
});

router.post('/my/children',
  authenticateAny,
  [
    body('name').trim().notEmpty().withMessage('請填寫子會員姓名'),
    body('birthday').notEmpty().withMessage('請填寫生日').isDate().withMessage('生日格式不正確'),
  ],
  validate,
  async (req, res) => {
    try {
      const memberId = req.member?.id;
      if (!memberId) return res.status(401).json({ error: 'UNAUTHORIZED' });

      const parent = await memberService.getMember(memberId);
      if (!parent) return res.status(404).json({ error: 'PARENT_NOT_FOUND' });

      // 家庭成員僅限未滿 18 歲（滿 18 歲應註冊正式會員）
      if (req.body.birthday && dayjs().diff(dayjs(req.body.birthday), 'year') >= 18) {
        return res.status(400).json({ code: 'AGE_RESTRICTION', message: '家庭成員僅限未滿 18 歲，滿 18 歲請註冊正式會員' });
      }

      const db = getDb();
      const existing = await db.collection(COLLECTIONS.MEMBERS)
        .where('parentMemberId', '==', memberId)
        .where('isChildAccount', '==', true)
        .get();
      if (existing.size >= 5) {
        return res.status(400).json({ code: 'TOO_MANY_CHILDREN', message: '最多可新增 5 位家庭成員' });
      }

      const child = await memberService.createMember({
        name: req.body.name.trim(),
        birthday: req.body.birthday || null,
        gender: req.body.gender || null,
        phone: parent.phone,
        email: parent.email,
      }, null, {
        isChildAccount: true,
        parentMemberId: memberId,
      });

      res.status(201).json({ child, message: `${req.body.name} 已加入家庭成員` });
    } catch (err) {
      if (['AGE_UNDER_5', 'AGE_RESTRICTION'].includes(err.code)) return res.status(400).json(err);
      res.status(500).json({ error: err.code || 'SERVER_ERROR', message: err.message });
    }
  }
);

// ── POST /members/my/children/:id/promote - 家長自助升級子會員為正式會員 ──
// 2026-09-02 新增：原本子會員升級只有員工端能辦（POST /:id/promote），現在家長只要
// 幫子會員準備好獨立的電話+Email+密碼，就能自己在 App 完成升級，不需臨櫃。
// 密碼在此明確要求（不像員工端可留空回退成手機末4碼）——自助流程沒有店員把關，
// 密碼交給一個容易被猜到的預設值風險較高，故強制家長自己設定。
router.post('/my/children/:id/promote',
  authenticateAny,
  [
    body('phone').customSanitizer(normPhoneInput).matches(/^09\d{8}$|^\+\d{7,15}$/).withMessage('請輸入台灣手機（09 開頭 10 碼）或國際格式（+ 開頭 7~15 碼）'),
    body('email').isEmail().withMessage('Email 格式不正確'),
    body('password').isLength({ min: 8 }).withMessage('密碼至少8碼'),
  ],
  validate,
  async (req, res) => {
    try {
      const memberId = req.member?.id;
      if (!memberId) return res.status(401).json({ error: 'UNAUTHORIZED' });

      // 擁有權檢查：只能升級自己的子會員（含共同家長 coParentIds），與 /my/children 一致
      const err = await checkMemberOwnership(req.member, req.params.id, { message: '只能升級自己的家庭成員' });
      if (err) return res.status(err.status).json(err.body);

      const { phone, email, password } = req.body;
      const result = await memberService.promoteChildToMember(req.params.id, { phone, email, password }, { memberId });
      res.json({ message: `${result.name} 已升級為正式會員，可使用新的手機號碼獨立登入` });
    } catch (err) {
      if (err.code === 'NOT_FOUND') return res.status(404).json(err);
      if (err.code === 'NOT_CHILD_ACCOUNT') return res.status(400).json(err);
      if (err.code === 'PHONE_EXISTS') return res.status(409).json(err);
      res.status(500).json({ error: 'SERVER_ERROR', message: err.message });
    }
  }
);

// 持有效定期票人員（分票種）——列表端點與 Excel 下載共用同一組裝邏輯（單一真相，避免平行複製）
const buildActivePassGroups = async (db, gymId) => {
  const today = taiwanToday(); // 台灣日期（與入場資格判定同源）
  const snap = await db.collection(COLLECTIONS.MEMBER_PASSES).where('status', '==', 'active').get();
  // endDate 用臨時休館補償後的到期日（與入場資格 getValidPasses 同源）
  let passes = (await require('../services/passExpiryService').attachEffectiveEndDates(
    snap.docs.map(d => ({ id: d.id, ...d.data() }))
  )).filter(p => (p.effectiveEndDate || p.endDate || '') >= today);
  // 與入場資格 getValidPasses 同源：全館票(scope='shared')任館可用；單館票看 targetGymId
  if (gymId) passes = passes.filter(p => p.scope === 'shared' || p.targetGymId === gymId);
  // 姓名/電話以 members 集合為權威補齊——定期票文件（POST /passes、seed）常未存 memberName，
  // 否則前端 `memberName || memberId` 會 fallback 顯示原始 memberId。
  const memberIds = [...new Set(passes.map(p => p.memberId).filter(Boolean))];
  const nameMap = {}, phoneMap = {};
  if (memberIds.length) {
    const memberDocs = await db.getAll(...memberIds.map(id => db.collection(COLLECTIONS.MEMBERS).doc(id)));
    memberDocs.forEach(d => { if (d.exists) { nameMap[d.id] = d.data().name || ''; phoneMap[d.id] = d.data().phone || ''; } });
  }
  const groups = {};
  passes.forEach(p => {
    const key = p.passTypeId || p.passTypeName || 'other';
    if (!groups[key]) groups[key] = { passTypeId: p.passTypeId || null, passTypeName: p.passTypeName || '定期票', members: [] };
    groups[key].members.push({
      memberId: p.memberId, memberName: nameMap[p.memberId] || p.memberName || '(已刪除會員)',
      phone: phoneMap[p.memberId] || '',
      startDate: p.startDate || null, endDate: p.effectiveEndDate || p.endDate || null,
      credits: p.credits ?? null, // 回數票剩餘次數（算天數票為 null）
      // 展延核准時寫入（passAdjustmentService.approvePassRequest）；停用期間內票視為非有效期，供列表下方註明
      suspendStart: p.suspendStart || null, suspendEnd: p.suspendEnd || null, suspendRequestedAt: p.suspendRequestedAt || null,
    });
  });
  const passTypes = Object.values(groups)
    .map(g => ({ ...g, count: g.members.length, members: g.members.sort((a, b) => (a.endDate || '') < (b.endDate || '') ? -1 : 1) }))
    .sort((a, b) => b.count - a.count);
  return { passTypes, total: passes.length };
};

// ── GET /members/reports/active-passes - 持有效定期票人員（分票種）──
router.get('/reports/active-passes', authenticate, async (req, res) => {
  try {
    const db = getDb();
    const gymId = req.staff.role === 'super_admin' ? (req.query.gymId || null) : req.staff.gymId;
    res.json(await buildActivePassGroups(db, gymId));
  } catch (err) { res.status(500).json({ error: 'SERVER_ERROR', message: err.message }); }
});

// ── GET /members/reports/active-passes/download - 定期票持有人 Excel（限管理員，比照全站下載政策 2026-07-24）──
router.get('/reports/active-passes/download', authenticate, requireManager, async (req, res) => {
  try {
    const db = getDb();
    const gymId = req.staff.role === 'super_admin' ? (req.query.gymId || null) : req.staff.gymId;
    const { passTypes } = await buildActivePassGroups(db, gymId);
    const rows = [];
    let i = 0;
    passTypes.forEach(g => g.members.forEach(m => {
      rows.push({
        '序號': ++i,
        '票種': g.passTypeName,
        '姓名': m.memberName,
        '電話': m.phone || '',
        '開始日': m.startDate || '',
        '到期日': m.endDate || '',
        '剩餘次數': m.credits != null ? m.credits : '',
        '暫停期間': m.suspendStart ? `${m.suspendStart}~${m.suspendEnd || ''}` : '',
      });
    }));
    const { sanitizeSheet } = require('../utils/xlsxSafe');
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, sanitizeSheet(XLSX.utils.json_to_sheet(rows)), '定期票持有人');
    const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="active_passes_${taiwanToday()}.xlsx"`);
    res.send(buf);
  } catch (err) { res.status(500).json({ error: 'SERVER_ERROR', message: err.message }); }
});

// 課程學員（分課程）共用工具：practiceEnd 計算、單一課程完整學員名單（含繳費/備註）、
// 全部課程的實收金額 join（跨 active/history 共用，避免邏輯分岔）。
const practiceEndOf = (c) => c.unlimitedPracticeEnd
  || (c.endDate ? dayjs(c.endDate).add(c.gymAccessDaysAfter || 1, 'day').format('YYYY-MM-DD') : null);

// 單一課程完整學員名單（Phase 3：改讀 courseRegistrations header——一次報名一筆，不用再逐筆掃
// slot 猜哪筆是「主報名列」。header 缺的 gymAccessStart 等場次層資訊本就不需要，這裡只要報名層資料）。
// ⚠️ 效能（2026-08 改版）：原本讀 courseEnrollments（每場次一筆，週課單一梯次可能累積數百筆）
// 逐一 await 每門課會把讀取量與網路往返都放大；改讀 courseRegistrations header（一次報名一筆）
// 一次查詢就同時取得「誰是學員」與「付款/備註」兩份資料。header 只在 enroll-all/enrollCourse/
// claimPendingCourseEnrollment 建立（見 courseRegistrationService.js），補課/試上（原本用 isMakeup/
// isTrial 過濾）從不建立 header，故不需要額外過濾這兩個旗標。pauseStatus 由 courseAdjustments.js
// 暫停核准/恢復兩處同步寫入 header（updateHeaderPauseStatus），維持與舊版相同的排除語意。
// 退費核准會把 courseRegistrations header 標成 status:'cancelled'，cancelReason 開頭固定是
// 這串文字（見 routes/courseAdjustments.js 的 cancelCourseEnrollments 呼叫）——用來跟「其他原因」
// 的一般取消（駁回報名表／課程本身取消等）區分，只有「因退費而取消」才視為已退費、保留在名單中顯示。
const REFUND_CANCEL_PREFIX = '退費申請核准';
const buildCourseMemberList = async (db, c) => {
  // ⚠️ header 也內嵌兩張簽名圖（createRegistrationHeader），只取名單/付款欄位（2026-08-27 補投影）
  const hSnap = await db.collection('courseRegistrations').where('courseId', '==', c.id)
    .select('memberId', 'memberName', 'status', 'cancelReason', 'pauseStatus', 'waitlistPosition', 'cancelledAt',
      'payEnrollmentId', 'fee', 'originalFee', 'feeCalcNote', 'paymentMethod', 'paymentStatus', 'paymentConfirmed', 'memberPaidAmount',
      'receivedAmountOverride', 'bankLastFive', 'paymentDate', 'enrolledAt', 'createdAt', 'enrollNote', 'healthNote',
      'referralSource', 'staffNote', 'contactPhone', 'isGuest', 'sessionCount', 'sourceEnrollmentIds')
    .get();
  const seen = new Map();
  const payMap = {};
  hSnap.docs.forEach(d => {
    const h = d.data();
    const isRefunded = h.status === 'cancelled' && String(h.cancelReason || '').startsWith(REFUND_CANCEL_PREFIX);
    if (!['confirmed', 'waitlist'].includes(h.status) && !isRefunded) return;
    if (h.status === 'confirmed' && h.pauseStatus === 'paused') return;
    if (seen.has(h.memberId)) return; // 罕見重複 header（見 [[course-enrollment-duplicate-groups]]）：採第一筆
    seen.set(h.memberId, {
      memberId: h.memberId, memberName: h.memberName || '',
      isWaitlist: h.status === 'waitlist', waitlistPosition: h.waitlistPosition ?? null,
      // 已退費：報名資料保留在名單中供查詢，僅標註、不計入「有效人數」（呼叫端另以 !refunded 篩選 count）
      refunded: isRefunded, refundedAt: isRefunded ? (h.cancelledAt || null) : null,
      refundReason: isRefunded ? (h.cancelReason || null) : null,
      // 免登入公開報名（guest_ 開頭的假 memberId，members 集合查無此人）：電話存在報名當下填的 contactPhone，
      // 非會員資料——供下方電話補齊 fallback 用（2026-09-03 查獲：公開報名學員在名單一律缺電話號碼）。
      isGuest: h.isGuest === true, contactPhone: h.contactPhone || '',
    });
    payMap[h.memberId] = {
      enrollmentId: h.payEnrollmentId,
      fee: h.fee ?? 0,
      originalFee: h.originalFee ?? null,
      feeCalcNote: h.feeCalcNote || null,
      paymentMethod: h.paymentMethod || '',
      paymentStatus: h.paymentStatus || '',
      paymentConfirmed: h.paymentConfirmed !== false,
      memberPaidAmount: h.memberPaidAmount ?? null,
      receivedAmountOverride: h.receivedAmountOverride ?? null,
      bankLastFive: h.bankLastFive || '',
      paymentDate: h.paymentDate || '',
      enrolledAt: h.enrolledAt || h.createdAt || null,
      // 報名堂數（報名當下的場次數；header 沒存 sessionCount 的舊資料退回 sourceEnrollmentIds 長度）
      sessionCount: h.sessionCount != null ? h.sessionCount : (Array.isArray(h.sourceEnrollmentIds) && h.sourceEnrollmentIds.length ? h.sourceEnrollmentIds.length : null),
      enrollNote: h.enrollNote || '',
      healthNote: h.healthNote || '',
      referralSource: h.referralSource || '',
      staffNote: h.staffNote || '',
    };
  });
  // 申請審核中（退費／暫停）：報名資格已凍結（不可入場／請假），但報名未取消仍列在名單——加註記讓櫃檯辨識（2026-11-09）
  const pendingReqByMember = {};
  try {
    const rq = await db.collection('courseAdjustmentRequests').where('courseId', '==', c.id).select('memberId', 'type', 'status').get();
    rq.docs.forEach(d => { const x = d.data(); if (x.status === 'pending' && ['refund', 'pause'].includes(x.type)) pendingReqByMember[x.memberId] = x.type; });
  } catch (e) { /* 註記失敗不影響名單 */ }
  let members = [...seen.values()].map(m => ({ ...m, ...(payMap[m.memberId] || {}), adjustPending: pendingReqByMember[m.memberId] || null }));
  // 電話以 members 集合權威補齊；guest_ 開頭的訪客報名查無會員文件，退回報名當下填的 contactPhone
  if (members.length) {
    const mdocs = await db.getAll(...members.map(m => db.collection('members').doc(m.memberId)));
    const phoneMap = {};
    mdocs.forEach(d => { if (d.exists) phoneMap[d.id] = d.data().phone || ''; });
    members = members.map(m => ({ ...m, memberPhone: phoneMap[m.memberId] || m.contactPhone || '' }));
  }
  // 正取排前、候補排後（候補內依候補順位）；正取內依報名時間排序（越後面越新，2026-09-03 改為此規則、原為姓名筆劃排序）
  const enrolledAtMs = (v) => {
    if (!v) return 0;
    if (typeof v.toMillis === 'function') return v.toMillis();
    const sec = v._seconds ?? v.seconds;
    return sec ? sec * 1000 : 0;
  };
  return members.sort((a, b) => {
    if (!!a.isWaitlist !== !!b.isWaitlist) return a.isWaitlist ? 1 : -1;
    if (a.isWaitlist) return (a.waitlistPosition ?? 999) - (b.waitlistPosition ?? 999);
    return enrolledAtMs(a.enrolledAt) - enrolledAtMs(b.enrolledAt);
  });
};

// 跨課程一次性 join「實收金額」（transferRecords.confirmedAmount 店員核對 + 管理員直接編修覆蓋）
// ＋「匯款證明」（末五碼/銀行/日期），就地寫入每位學員。
// ⚠️ courseRegistrations header 的 bankLastFive/paymentDate 只在 enroll-all 報名當下直接填寫轉帳資訊時
// 才會有值——會員走 /transfers/upload 另外提交轉帳證明（含退回重新補正）時只寫進 transferRecords，
// 從未同步回 header，導致這兩欄長期恆空。改為直接從 transferRecords 撈「最新一筆」（不限 confirmed，
// pending/rejected 也要能看到會員提交了什麼，供店員核對），蓋過 header 的值。
const attachReceivedAmounts = async (db, out) => {
  const { getTransferConfirmationData, resolveReceivedAmount } = require('../services/courseRegistrationService');
  const allEnrollIds = out.flatMap(c => c.members.map(m => m.enrollmentId));
  const { confirmedMap, proofMap: latestProofMap } = await getTransferConfirmationData(db, allEnrollIds);
  out.forEach(c => c.members.forEach(m => {
    if (m.enrollmentId && confirmedMap[m.enrollmentId]) m.confirmedAmount = confirmedMap[m.enrollmentId].amount;
    if (m.enrollmentId && latestProofMap[m.enrollmentId]) {
      const p = latestProofMap[m.enrollmentId];
      m.bankLastFive = p.bankLastFive || m.bankLastFive;
      m.bankName = p.bankName || m.bankName;
      m.paymentDate = p.paymentDate || m.paymentDate;
    }
    m.receivedAmount = resolveReceivedAmount(m);
  }));
};

// 課程效期內學員（分課程）共用建構：回傳 { courses, total }
const buildActiveCourseStudents = async (gymId) => {
  const db = getDb();
  const today = taiwanToday(); // 台灣日期（與課程入館資格同源）
  const courseSnap = await db.collection('courses').get();
  let courses = courseSnap.docs.map(d => ({ id: d.id, ...d.data() })).filter(c => c.status !== 'cancelled');
  if (gymId) courses = courses.filter(c => c.gymId === gymId);
  courses = courses.filter(c => {
    const ps = c.unlimitedPracticeStart || c.startDate;
    const pe = practiceEndOf(c);
    return ps && pe && ps <= today && today <= pe;
  });
  // ⚠️ 效能：課程數量隨系統累積越來越多（逐一 await 會把每門課的網路往返延遲相加，N 門課＝N 倍
  // 等待時間）；改 Promise.all 平行查詢，總耗時趨近「最慢那一門課」而非「全部加總」，且各課程
  // 資料互不依賴、後面本就 .sort() 重排，平行處理不影響結果。
  const memberLists = await Promise.all(courses.map(c => buildCourseMemberList(db, c)));
  const out = [];
  courses.forEach((c, i) => {
    const members = memberLists[i];
    if (members.length) {
      out.push({
        courseId: c.id, courseName: c.name, gymId: c.gymId,
        practiceStart: c.unlimitedPracticeStart || c.startDate || null,
        practiceEnd: practiceEndOf(c),
        // count＝有效人數（不含已退費，僅保留在 members 陣列供查詢／標註）
        count: members.filter(m => !m.refunded).length, members,
      });
    }
  });
  out.sort((a, b) => b.count - a.count);
  await attachReceivedAmounts(db, out);
  await attachInvoiceStatus(db, out);
  await attachSessionStats(db, out);
  return { courses: out, total: out.reduce((s, c) => s + c.count, 0) };
};

// 尚未開課（practiceStart > today）學員（分課程）共用建構：已報名/已收款但入館效期還沒開始的梯次，
// 與 buildActiveCourseStudents（效期內）/buildHistoricalCourseMeta（已過期，pe<today）三者互斥、涵蓋全部課程狀態。
const buildFutureCourseStudents = async (gymId) => {
  const db = getDb();
  const today = taiwanToday();
  const courseSnap = await db.collection('courses').get();
  let courses = courseSnap.docs.map(d => ({ id: d.id, ...d.data() })).filter(c => c.status !== 'cancelled');
  if (gymId) courses = courses.filter(c => c.gymId === gymId);
  courses = courses.filter(c => {
    const ps = c.unlimitedPracticeStart || c.startDate;
    return ps && ps > today;
  });
  // ⚠️ 效能：同 buildActiveCourseStudents，改 Promise.all 平行查詢。
  const memberLists = await Promise.all(courses.map(c => buildCourseMemberList(db, c)));
  const out = [];
  courses.forEach((c, i) => {
    const members = memberLists[i];
    if (members.length) {
      out.push({
        courseId: c.id, courseName: c.name, gymId: c.gymId,
        practiceStart: c.unlimitedPracticeStart || c.startDate || null,
        practiceEnd: practiceEndOf(c),
        count: members.filter(m => !m.refunded).length, members,
      });
    }
  });
  out.sort((a, b) => (a.practiceStart || '').localeCompare(b.practiceStart || '')); // 最快開課的排前面
  await attachReceivedAmounts(db, out);
  await attachInvoiceStatus(db, out);
  await attachSessionStats(db, out);
  return { courses: out, total: out.reduce((s, c) => s + c.count, 0) };
};

// 課程學員名單 → XLSX 列資料（active/future 下載共用；已開立發票金額/號碼讀 m.invoicedAmount/m.invoiceNo，
// 由 attachInvoiceStatus 在 builder 函式內批次 join 好，這裡不用再各自查一次）
const buildCourseStudentRows = (filtered) => {
  const gymLabel = (g) => g === 'gym-hsinchu' ? '新竹館' : g === 'gym-shilin' ? '士林館' : (g || '');
  const payLabel = (v) => ({ pending: '待確認', confirmed: '已確認', pending_confirm: '待確認', transfer_rejected: '已退回' }[v] || v || '');
  const rows = [];
  filtered.forEach(c => {
    c.members.forEach(m => {
      rows.push({
        '場館': gymLabel(c.gymId),
        '課程名稱': c.courseName || '',
        '效期起': c.practiceStart || '',
        '效期迄': c.practiceEnd || '',
        '狀態': m.isWaitlist ? `候補・第${m.waitlistPosition ?? '?'}位` : m.refunded ? '已退費' : '正取',
        '姓名': m.memberName || '',
        '電話': m.memberPhone || '',
        '報名堂數': m.sessionCount ?? '',
        '費用': m.fee ?? '',
        '付款方式': m.paymentMethod || '',
        '付款狀態': payLabel(m.paymentStatus),
        '會員自報匯款金額': m.memberPaidAmount ?? '',
        '店員核對收款金額': m.confirmedAmount ?? '',
        '實收金額（管理員可編修）': m.receivedAmount ?? '',
        '匯款末五碼': m.bankLastFive || '',
        '匯款日期': m.paymentDate || '',
        '員工備註': m.staffNote || '',
        '健康備註': m.healthNote || '',
        '如何得知': m.referralSource || '',
        '自訂備註': m.enrollNote || '',
        '已開立發票金額': m.invoicedAmount || '',
        '已開立發票號碼': m.invoiceNo || '',
      });
    });
  });
  if (rows.length === 0) rows.push({ '場館': '無資料', '課程名稱': '', '效期起': '', '效期迄': '', '狀態': '', '姓名': '', '電話': '', '報名堂數': '', '費用': '', '付款方式': '', '付款狀態': '', '會員自報匯款金額': '', '店員核對收款金額': '', '實收金額（管理員可編修）': '', '匯款末五碼': '', '匯款日期': '', '員工備註': '', '健康備註': '', '如何得知': '', '自訂備註': '', '已開立發票金額': '', '已開立發票號碼': '' });
  return rows;
};

// 課程學員每筆報名的「已開立發票」狀態 join（依 enrollmentId 批次查、直接 mutate members）——
// 優先讀真實列印版 invoices（status:'issued'），缺才退回過渡期 §9 手動記帳版 invoiceRecords
// （只計未作廢的）；兩邊都有的話以真實列印版為準。供列表 JSON（畫面按鍵即時反白＋號碼）與
// XLSX 下載共用同一份結果，不必各自再查一次。
// 各梯次場次統計（依 courseSessions）：已開堂數／待開堂數／停課堂數（2026-11-06）
//  已開＝未取消且（日期早於今天，或今天且開始時間已過）；待開＝未取消且尚未開始；
//  停課＝status:'cancelled' 且非休館停課（場次取消、課程改期取消等）；
//  休館停課＝status:'cancelled' 且為休館停課（closureCancelledBy／cancelReason 為休館停課；已發補課券，這堂沒有欠學員，
//  與「停課」分開計，2026-11-06 依管理員指示）。一次以 courseId in 分批查詢，只取必要欄位。
const attachSessionStats = async (db, courses) => {
  const ids = (courses || []).map(c => c.courseId).filter(Boolean);
  if (!ids.length) return;
  const today = taiwanToday();
  const nowHM = dayjs().format('HH:mm');
  const stats = {};
  ids.forEach(id => { stats[id] = { held: 0, upcoming: 0, cancelled: 0, closure: 0 }; });
  const chunks = [];
  for (let i = 0; i < ids.length; i += 30) chunks.push(ids.slice(i, i + 30));
  const snaps = await Promise.all(chunks.map(ch => db.collection('courseSessions')
    .where('courseId', 'in', ch).select('courseId', 'date', 'startTime', 'status', 'closureCancelledBy', 'cancelReason').get()));
  snaps.forEach(snap => snap.docs.forEach(d => {
    const x = d.data(); const st = stats[x.courseId]; if (!st) return;
    if (x.status === 'cancelled') {
      const isClosure = !!x.closureCancelledBy || String(x.cancelReason || '').startsWith('休館停課');
      if (isClosure) st.closure += 1; else st.cancelled += 1;
    }
    else if ((x.date || '') < today || ((x.date || '') === today && x.startTime && x.startTime <= nowHM)) st.held += 1;
    else st.upcoming += 1;
  }));
  courses.forEach(c => { c.sessionStats = stats[c.courseId] || { held: 0, upcoming: 0, cancelled: 0, closure: 0 }; });
};

const attachInvoiceStatus = async (db, courses) => {
  const enrollIds = [...new Set(courses.flatMap(c => c.members.map(m => m.enrollmentId).filter(Boolean)))];
  const chunks = [];
  for (let i = 0; i < enrollIds.length; i += 10) chunks.push(enrollIds.slice(i, i + 10));
  const invoiceMap = {};
  // 名單筆數多時（多批次查詢）原本逐批依序 await，一批批排隊會讓等待時間隨學員人數線性拉長；
  // 每批的兩個查詢彼此獨立、批次之間也彼此獨立，全部一次平行送出即可。
  const results = await Promise.all(chunks.map(chunk => Promise.all([
    db.collection('invoices').where('refId', 'in', chunk).get(),
    db.collection('invoiceRecords').where('refId', 'in', chunk).get(),
  ])));
  results.forEach(([realSnap, legacySnap]) => {
    legacySnap.docs.forEach(d => {
      const v = d.data();
      if (v.sourceType !== 'course' || v.status === 'voided') return;
      invoiceMap[v.refId] = { invoiceNo: v.invoiceNo || '', amount: Number(v.amount) || 0 };
    });
    realSnap.docs.forEach(d => { // 真實發票優先覆蓋（若兩邊都有，以正式列印版為準）
      const v = d.data();
      if (v.sourceType !== 'course' || v.status !== 'issued') return;
      invoiceMap[v.refId] = { invoiceNo: v.invoiceNo || '', amount: Number(v.amount) || 0 };
    });
  });
  courses.forEach(c => c.members.forEach(m => {
    const info = m.enrollmentId ? invoiceMap[m.enrollmentId] : null;
    if (info) { m.invoiceNo = info.invoiceNo; m.invoicedAmount = info.amount; }
  }));
};

// 歷史開課（已過期，practiceEnd < today）輕量清單：僅課程資訊＋人數，不含逐位學員明細
// （供畫面下拉選單使用；點選特定一梯才另打 detail 拉完整資料，避免一次撈全部歷史課程的完整名單）。
const buildHistoricalCourseMeta = async (gymId) => {
  const db = getDb();
  const today = taiwanToday();
  const courseSnap = await db.collection('courses').get();
  let courses = courseSnap.docs.map(d => ({ id: d.id, ...d.data() })).filter(c => c.status !== 'cancelled');
  if (gymId) courses = courses.filter(c => c.gymId === gymId);
  courses = courses.filter(c => {
    const ps = c.unlimitedPracticeStart || c.startDate;
    const pe = practiceEndOf(c);
    return pe && pe < today; // 已過期（practiceEnd 早於今天）
  });
  // ⚠️ 效能：改讀 courseRegistrations header（同 buildCourseMemberList 理由），並 Promise.all 平行查詢。
  const headerSnaps = await Promise.all(courses.map(c => db.collection('courseRegistrations').where('courseId', '==', c.id)
    .select('status', 'pauseStatus', 'memberId').get()));
  const out = [];
  courses.forEach((c, i) => {
    const seen = new Set();
    headerSnaps[i].docs.forEach(d => {
      const h = d.data();
      if (h.status !== 'confirmed' || h.pauseStatus === 'paused') return;
      seen.add(h.memberId);
    });
    if (seen.size) {
      out.push({
        courseId: c.id, courseName: c.name, gymId: c.gymId,
        practiceStart: c.unlimitedPracticeStart || c.startDate || null,
        practiceEnd: practiceEndOf(c),
        count: seen.size,
      });
    }
  });
  out.sort((a, b) => (b.practiceEnd || '').localeCompare(a.practiceEnd || '')); // 最近結束的排前面
  return out;
};

// 單一歷史課程完整學員名單（與 active 同形狀，供畫面共用下載/開發票流程）
const buildHistoricalCourseDetail = async (gymId, courseId) => {
  const db = getDb();
  const courseDoc = await db.collection('courses').doc(courseId).get();
  if (!courseDoc.exists) return null;
  const c = { id: courseDoc.id, ...courseDoc.data() };
  if (gymId && c.gymId !== gymId) return null; // 場館範圍防呆
  const members = await buildCourseMemberList(db, c);
  if (!members.length) return null;
  const out = [{
    courseId: c.id, courseName: c.name, gymId: c.gymId,
    practiceStart: c.unlimitedPracticeStart || c.startDate || null,
    practiceEnd: practiceEndOf(c),
    count: members.filter(m => !m.refunded).length, members,
  }];
  await attachReceivedAmounts(db, out);
  await attachInvoiceStatus(db, out);
  await attachSessionStats(db, out);
  return out[0];
};

// ── GET /members/reports/active-course-students - 課程效期內學員（分課程）──
router.get('/reports/active-course-students', authenticate, async (req, res) => {
  try {
    const gymId = req.staff.role === 'super_admin' ? (req.query.gymId || null) : req.staff.gymId;
    res.json(await buildActiveCourseStudents(gymId));
  } catch (err) { res.status(500).json({ error: 'SERVER_ERROR', message: err.message }); }
});

// ── GET /members/reports/future-course-students - 尚未開課學員（分課程，總表）──
router.get('/reports/future-course-students', authenticate, async (req, res) => {
  try {
    const gymId = req.staff.role === 'super_admin' ? (req.query.gymId || null) : req.staff.gymId;
    res.json(await buildFutureCourseStudents(gymId));
  } catch (err) { res.status(500).json({ error: 'SERVER_ERROR', message: err.message }); }
});

// ── GET /members/reports/future-course-students/download - 尚未開課學員名單下載（XLSX；管理員）──
// 不帶 courseId＝總表（全部尚未開課梯次彙整一份）；帶 courseId＝單一梯別。
router.get('/reports/future-course-students/download', authenticate, requireManager, async (req, res) => {
  try {
    const gymId = req.staff.role === 'super_admin' ? (req.query.gymId || null) : req.staff.gymId;
    const { courses } = await buildFutureCourseStudents(gymId);
    const courseId = req.query.courseId || null;
    const filtered = courseId ? courses.filter(c => c.courseId === courseId) : courses;

    const rows = buildCourseStudentRows(filtered);

    const ws = sanitizeSheet(XLSX.utils.json_to_sheet(rows));
    ws['!cols'] = [8, 24, 10, 10, 10, 12, 8, 10, 10, 10, 12, 12, 16, 10, 10, 20, 20, 14, 20, 12, 14].map(w => ({ wch: w }));
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, '未開課學員名單');
    const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });

    const today = taiwanToday();
    const fname = courseId ? `future_course_students_${courseId}_${today}.xlsx` : `future_course_students_all_${today}.xlsx`;
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="${fname}"`);
    res.send(buf);
  } catch (err) { res.status(500).json({ error: 'SERVER_ERROR', message: err.message }); }
});

// ── GET /members/reports/course-students-history - 歷史開課資料（已過期梯次，輕量清單）──
router.get('/reports/course-students-history', authenticate, async (req, res) => {
  try {
    const gymId = req.staff.role === 'super_admin' ? (req.query.gymId || null) : req.staff.gymId;
    const courses = await buildHistoricalCourseMeta(gymId);
    res.json({ courses, total: courses.reduce((s, c) => s + c.count, 0) });
  } catch (err) { res.status(500).json({ error: 'SERVER_ERROR', message: err.message }); }
});

// ── GET /members/reports/course-students-history/:courseId - 單一歷史課程完整學員名單 ──
router.get('/reports/course-students-history/:courseId', authenticate, async (req, res) => {
  try {
    const gymId = req.staff.role === 'super_admin' ? (req.query.gymId || null) : req.staff.gymId;
    const course = await buildHistoricalCourseDetail(gymId, req.params.courseId);
    if (!course) return res.status(404).json({ error: 'NOT_FOUND', message: '找不到此歷史課程或無學員資料' });
    res.json({ course });
  } catch (err) { res.status(500).json({ error: 'SERVER_ERROR', message: err.message }); }
});

// ── PUT /members/course-enrollments/:enrollmentId/received-amount - 課程學員頁直接編修「實收金額」（管理員）──
// 寫在該報名主報名列（fee/paymentMethod 所在列）的 receivedAmountOverride 欄位；
// 優先序最高（覆蓋店員核對/會員自報/應繳費用），供畫面顯示與開發票金額預填共用。
router.put('/course-enrollments/:enrollmentId/received-amount', authenticate, requireManager, async (req, res) => {
  try {
    const db = getDb();
    const { enrollmentId } = req.params;
    const raw = req.body.amount;
    // 允許清空（回到自動判斷：店員核對>會員自報>應繳費用）
    const amount = (raw === null || raw === '' || raw === undefined) ? null : Number(raw);
    if (amount !== null && (isNaN(amount) || amount < 0)) {
      return res.status(400).json({ error: 'INVALID_AMOUNT', message: '實收金額需為 0 或正數' });
    }
    const ref = db.collection('courseEnrollments').doc(enrollmentId);
    const doc = await ref.get();
    if (!doc.exists) return res.status(404).json({ error: 'NOT_FOUND', message: '找不到此報名紀錄' });
    const now = new Date();
    await ref.update({ receivedAmountOverride: amount, receivedAmountEditedBy: req.staff.id, receivedAmountEditedAt: now, updatedAt: now });
    // 雙寫（Phase 1）：連動更新 header
    try {
      const en = doc.data();
      if (en.memberId && en.courseId) {
        const { updateRegistrationStatusByCourseMember } = require('../services/courseRegistrationService');
        await updateRegistrationStatusByCourseMember(db, en.memberId, en.courseId, {
          receivedAmountOverride: amount, receivedAmountEditedBy: req.staff.id, receivedAmountEditedAt: now,
        });
      }
    } catch (e) { console.error('[雙寫] header 實收金額更新失敗（不影響編修）:', e.message); }
    res.json({ success: true, receivedAmountOverride: amount });
  } catch (err) { res.status(500).json({ error: 'SERVER_ERROR', message: err.message }); }
});

// ── GET /members/reports/active-course-students/download - 課程學員名單下載（XLSX；管理員）──
// 不帶 courseId＝總表（僅目前效期內班別彙整一份）；帶 courseId＝單一班別
// （先查現行效期內班別，查無則視為歷史開課再查一次，涵蓋已過期梯次的下載）。
router.get('/reports/active-course-students/download', authenticate, requireManager, async (req, res) => {
  try {
    const gymId = req.staff.role === 'super_admin' ? (req.query.gymId || null) : req.staff.gymId;
    const { courses } = await buildActiveCourseStudents(gymId);
    const courseId = req.query.courseId || null;
    let filtered = courseId ? courses.filter(c => c.courseId === courseId) : courses;
    if (courseId && filtered.length === 0) {
      const hist = await buildHistoricalCourseDetail(gymId, courseId);
      if (hist) filtered = [hist];
    }
    if (courseId && filtered.length === 0) {
      const { courses: futureCourses } = await buildFutureCourseStudents(gymId);
      filtered = futureCourses.filter(c => c.courseId === courseId);
    }

    const rows = buildCourseStudentRows(filtered);

    const ws = sanitizeSheet(XLSX.utils.json_to_sheet(rows));
    ws['!cols'] = [8, 24, 10, 10, 10, 12, 8, 10, 10, 10, 12, 12, 16, 10, 10, 20, 20, 14, 20, 12, 14].map(w => ({ wch: w }));
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, '課程學員名單');
    const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });

    const today = taiwanToday();
    const fname = courseId ? `course_students_${courseId}_${today}.xlsx` : `course_students_all_${today}.xlsx`;
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="${fname}"`);
    res.send(buf);
  } catch (err) { res.status(500).json({ error: 'SERVER_ERROR', message: err.message }); }
});

// ── 開立發票（預先建立，待日後發票機串接）─────────────────────────
// 課程學員頁「開立發票」：記錄一筆發票資料（日期時間/品項/金額/統編/備註），
// 並將金額寫入當日結帳「加減項」（+發票開立）使其計入當日營收；不影響原報名時已認列的課程營收交易
// （課程/比賽營收改用發票開立日期計算的重新設計，留待發票功能正式上線時再討論）。
// 底層共用 invoiceService（sourceType:'course'，refId=enrollmentId），與比賽報名發票（competitions.js）同一套規則。
router.get('/course-invoices', authenticate, async (req, res) => {
  try {
    const db = getDb();
    const { enrollmentId, memberId, courseId } = req.query;
    let ref = db.collection('invoiceRecords').where('sourceType', '==', 'course');
    if (enrollmentId) ref = ref.where('refId', '==', enrollmentId);
    else if (memberId && courseId) ref = ref.where('memberId', '==', memberId).where('courseId', '==', courseId);
    else if (memberId) ref = ref.where('memberId', '==', memberId);
    else return res.status(400).json({ error: 'MISSING_QUERY', message: '請帶 enrollmentId 或 memberId' });
    const snap = await ref.get();
    const invoices = snap.docs.map(d => ({ id: d.id, ...d.data() }))
      .sort((a, b) => (b.issuedAt?._seconds || 0) - (a.issuedAt?._seconds || 0));
    res.json({ invoices });
  } catch (err) { res.status(500).json({ error: 'SERVER_ERROR', message: err.message }); }
});

// 同一報名（enrollmentId）同時最多一張「已開立」發票——開立後若要修改/重開，須先「作廢」才能再開立新的一張。
// 2026-08-17 放寬值班站台可開（原僅管理員，與入場/補租/租借三個發票流程對齊；金額實收覆蓋
// PUT /course-enrollments/:enrollmentId/received-amount 仍維持 requireManager，未一併放寬）。
router.post('/course-invoices', authenticate, requireManagerOrStation, async (req, res) => {
  try {
    const db = getDb();
    const { enrollmentId, memberId, memberName, courseId, courseName, gymId, itemName, amount, taxId, note, issuedAt, track, number } = req.body;
    if (!memberId || !courseId || !enrollmentId) return res.status(400).json({ error: 'MISSING_FIELDS', message: '缺少會員或課程資訊' });
    // 2026-08-xx 補：原本完全信任 req.body（含 memberId/courseId），改為以 enrollmentId 讀回報名文件核對，
    // 並取得真實 paymentMethod 供發票的現金加減項判斷用（不再無條件當現金）。
    const enrollDoc = await db.collection('courseEnrollments').doc(enrollmentId).get();
    if (!enrollDoc.exists) return res.status(404).json({ error: 'ENROLLMENT_NOT_FOUND', message: '查無此報名紀錄' });
    const enroll = enrollDoc.data();
    if (enroll.memberId !== memberId || enroll.courseId !== courseId) {
      return res.status(400).json({ error: 'ENROLLMENT_MISMATCH', message: '報名紀錄與提供的會員/課程不符' });
    }
    await require('./invoices').checkInvoiceIssuanceTiming(db, 'course', enrollmentId); // 須等課程最後一堂才能開票
    const invoiceService = require('../services/invoiceService');
    const record = await invoiceService.createInvoice(db, {
      sourceType: 'course', refId: enrollmentId, memberId, memberName,
      itemName: itemName || courseName || '課程費用', amount, taxId, note, gymId, issuedAt, track, number,
      staffId: req.staff.id, staffName: req.staff.name || '',
      paymentMethod: enroll.paymentMethod,
      meta: { enrollmentId, courseId, courseName: courseName || '' },
    });
    res.json({ success: true, invoice: record });
  } catch (err) {
    const map = { INVALID_AMOUNT: 400, MISSING_FIELDS: 400, ALREADY_INVOICED: 400, INVALID_TRACK: 400, INVALID_NUMBER: 400, INVALID_TAX_ID: 400, INVOICE_TOO_EARLY: 400 };
    if (err.code && map[err.code]) return res.status(map[err.code]).json({ error: err.code, message: err.message });
    res.status(500).json({ error: 'SERVER_ERROR', message: err.message });
  }
});

// ── POST /members/course-invoices/:id/void - 作廢發票（沖銷當日加減項；作廢後可重新開立）── 2026-08-17 放寬值班站台
router.post('/course-invoices/:id/void', authenticate, requireManagerOrStation, async (req, res) => {
  try {
    const db = getDb();
    const invoiceService = require('../services/invoiceService');
    await invoiceService.voidInvoice(db, req.params.id, req.staff.id, req.staff.name, req.body.voidReason);
    res.json({ success: true });
  } catch (err) {
    const map = { NOT_FOUND: 404, ALREADY_VOIDED: 400 };
    if (err.code && map[err.code]) return res.status(map[err.code]).json({ error: err.code, message: err.message });
    res.status(500).json({ error: 'SERVER_ERROR', message: err.message });
  }
});

// ── GET /members/download - 下載會員名單（XLSX，含最後兩次入場時間；管理員）──
// 注意：此路由必須在 GET /:id 之前，否則會被 /:id 攔截。
router.get('/download',
  authenticate,
  requireManager,
  checkPermission('members.read'),
  async (req, res) => {
    try {
      const db = getDb();
      // 場館範圍：super_admin 可指定 gymId（不指定＝全部館）；其他角色鎖自己館
      const effectiveGymId = req.staff.role === 'super_admin' ? (req.query.gymId || null) : req.staff.gymId;
      let ref = db.collection(COLLECTIONS.MEMBERS);
      if (effectiveGymId) ref = ref.where('gymId', '==', effectiveGymId);
      const snap = await ref.get();
      const members = snap.docs.map(d => ({ id: d.id, ...d.data() }));

      // 台北時間字串（Firestore Timestamp / {_seconds} / Date 皆可）
      const fmtTs = (ts) => {
        if (!ts) return '';
        const ms = ts._seconds != null ? ts._seconds * 1000
          : (typeof ts.toDate === 'function' ? ts.toDate().getTime() : new Date(ts).getTime());
        if (!ms || isNaN(ms)) return '';
        return new Date(ms + 8 * 3600000).toISOString().slice(0, 16).replace('T', ' ');
      };

      // 每位會員最後兩次入場時間：以 memberId 撈其 checkIns（單欄等值，免 composite index），
      // 記憶體排序後取最近兩筆。分批並行避免一次發太多查詢。
      const lastVisits = {};
      for (let i = 0; i < members.length; i += 50) {
        const chunk = members.slice(i, i + 50);
        await Promise.all(chunk.map(async m => {
          const vs = await db.collection(COLLECTIONS.CHECK_INS).where('memberId', '==', m.id).get();
          const times = vs.docs.map(d => d.data().checkedInAt).filter(Boolean)
            .map(t => (t._seconds != null ? t._seconds * 1000 : (t.toDate ? t.toDate().getTime() : new Date(t).getTime())))
            .filter(ms => ms && !isNaN(ms))
            .sort((a, b) => b - a);
          lastVisits[m.id] = times.slice(0, 2);
        }));
      }

      const gymLabel = (g) => g === 'gym-hsinchu' ? '新竹館' : g === 'gym-shilin' ? '士林館' : (g || '');
      members.sort((a, b) => String(a.name || '').localeCompare(String(b.name || ''), 'zh-Hant'));
      const rows = members.map(m => ({
        '會員ID': m.id,
        '姓名': m.name || '',
        '電話': m.phone || '',
        'Email': m.email || '',
        '生日': m.birthday || '',
        '性別': m.gender || '',
        '子帳號': m.isChildAccount ? '是' : '',
        '家長ID': m.parentMemberId || '',
        '場館': gymLabel(m.gymId),
        '註冊來源': m.registeredBy || '',
        '狀態': m.isBlocked ? '封鎖' : '正常',
        '最近入場': fmtTs((lastVisits[m.id] || [])[0]),
        '前次入場': fmtTs((lastVisits[m.id] || [])[1]),
      }));
      if (rows.length === 0) rows.push({ '會員ID': '無資料', '姓名': '', '電話': '', 'Email': '', '生日': '', '性別': '', '子帳號': '', '家長ID': '', '場館': '', '註冊來源': '', '狀態': '', '最近入場': '', '前次入場': '' });

      const ws = sanitizeSheet(XLSX.utils.json_to_sheet(rows));
      ws['!cols'] = [24, 10, 12, 22, 12, 6, 6, 24, 8, 10, 8, 18, 18].map(w => ({ wch: w }));
      const wb = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(wb, ws, '會員名單');
      const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });

      const today = taiwanToday();
      res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      res.setHeader('Content-Disposition', `attachment; filename="members_${today}.xlsx"`);
      res.send(buf);
    } catch (err) { res.status(500).json({ error: 'SERVER_ERROR', message: err.message }); }
  }
);

// ── GET /members/:id - 取得單一會員 ─────────────────────────────
router.get('/:id',
  authenticate,
  checkPermission('members.read'),
  async (req, res) => {
    try {
      const member = await memberService.getMember(req.params.id); // 不存在即 throw MEMBER_NOT_FOUND → 404
      const db = getDb();
      const today = dayjs().format('YYYY-MM-DD');

      // 獨立查詢一次並行（原本逐項序列 await ~2s）；查詢失敗個別退回空、不阻斷整體
      const [waiverSnap, ftSnap, passesSnap, childrenSnap, fallTestSigSnap, blockReasons, discCards, blackCards, singleTickets, bonuses] = await Promise.all([
        // 2026-07-15 的「strip 簽名圖」只有刪 HTTP 回應欄位（省前端 payload），Firestore 讀取當下
        // 仍整份撈回（含 ~66KB 簽名圖），完全沒省到 Firestore 傳輸費——這裡才是真正的省法：
        // 直接在查詢層只選這頁會用到的欄位（=waiverOut 最終保留的欄位，逐字對齊，勿漏掉新欄位）。
        // DocumentReference 沒有 .select()——改用 collection query + documentId() 過濾
        // （QuerySnapshot：.empty/.docs[0] 取代 .exists/.data()）。
        db.collection(COLLECTIONS.WAIVERS).where(FieldPath.documentId(), '==', req.params.id).select(
          'contentSnapshot', 'createdAt', 'isComplete', 'lockedAt', 'memberId', 'memberName',
          'memberSignedAt', 'memberSignedBy', 'memberSignedIp', 'parentEmail', 'parentEmailSentAt',
          'parentName', 'parentPhone', 'parentRelation', 'parentRequired', 'parentSignToken',
          'parentSignTokenExpiry', 'parentSignedAt', 'parentSignedIp', 'source',
        ).limit(1).get(),
        db.collection(COLLECTIONS.FALL_TESTS).where('memberId', '==', req.params.id).get().catch(() => ({ empty: true, docs: [] })),
        // 定期票：改單 where(memberId) + 記憶體過濾 endDate/status（避免 memberId+endDate+status 複合索引造成偶發 FAILED_PRECONDITION）
        db.collection(COLLECTIONS.MEMBER_PASSES).where('memberId', '==', req.params.id).get().catch(() => ({ docs: [] })),
        db.collection(COLLECTIONS.MEMBERS).where('parentMemberId', '==', req.params.id).get().catch(() => ({ docs: [] })),
        db.collection('fallTestSignatures').where('memberId', '==', req.params.id).select().get().catch(() => ({ empty: true })),
        memberService.refreshBlockStatus(req.params.id).catch(() => []),
        // 各類有效票券摘要（沿用既有權威 getter，各自 catch 不阻斷）
        require('../services/discountCardService').getMemberDiscountCards(req.params.id).catch(() => []),
        require('../services/legacyCardService').getMemberBlackCards(req.params.id).catch(() => []),
        require('../services/checkinService').getValidSingleEntryTickets(req.params.id).catch(() => []),
        require('../services/bonusService').getMemberBonuses(req.params.id).catch(() => []),
      ]);

      // 最近墜落測驗（記憶體排序取最新）
      let latestFallTest = null;
      if (!ftSnap.empty) {
        latestFallTest = ftSnap.docs.map(d => d.data()).sort((a, b) => {
          const ta = a.testedAt?.seconds || a.testedAt?._seconds || 0;
          const tb = b.testedAt?.seconds || b.testedAt?._seconds || 0;
          return tb - ta;
        })[0];
      }

      // 有效定期票（記憶體過濾）
      const activePasses = passesSnap.docs
        .map(d => ({ id: d.id, ...d.data() }))
        .filter(p => p.status === 'active' && (p.endDate || '') >= today);

      const hasFallTestSignature = !fallTestSigSnap.empty;

      // 各類有效票券摘要（getter 已做權威有效判定）
      const activeCards = [
        ...(discCards || []).map(c => ({ kind: 'discount', id: c.id, remainingCredits: c.remainingCredits ?? 0, source: c.source || null, expiresAt: c.expiresAtFormatted || null })),
        ...(blackCards || []).map(c => ({ kind: 'black', id: c.id, remainingCredits: c.remainingCredits ?? 0, source: c.source || null, expiresAt: c.expiresAtFormatted || null })),
      ];
      // paymentId/paymentMethod/amount 供員工端判斷「是否為線上付款預購票券、可否一鍵真實退款」（見
      // POST /passes/single-entry/:id/refund，2026-08-22）；非線上付款票券 paymentId 恆為 undefined。
      const activeSingleTickets = (singleTickets || []).map(t => ({
        id: t.id, ticketType: t.ticketType || 'single', validDate: t.validDate || null, expiresAt: t.expiresAt || null,
        paymentId: t.paymentId || null, paymentMethod: t.paymentMethod || null, amount: t.amount || 0,
      }));
      const activeBonuses = (bonuses || []).map(b => ({ id: b.id, expiresAt: b.expiresAtFormatted || null }));

      // waiver 簽署狀態（供顯示）
      const waiverExists = !waiverSnap.empty;
      const waiverData = waiverExists ? waiverSnap.docs[0].data() : null;
      const liveWaiverSigned = !!(waiverData && waiverData.isComplete);
      member.waiverSigned = liveWaiverSigned;
      member.blockReasons = blockReasons;
      member.isBlocked = blockReasons.length > 0;

      // 同步 waiverSigned（背景寫、不阻斷回應）
      db.collection(COLLECTIONS.MEMBERS).doc(req.params.id).update({ waiverSigned: liveWaiverSigned }).catch(() => {});

      // 詳情頁只用 waiver 的狀態布林（isComplete/parentRequired/parentSignedAt…）；
      // 66KB 的簽名 base64 圖只在「查看副本/列印」modal 才需要（另打 GET /members/:id/waiver）。
      // 查詢層已用 .select() 排除簽名欄位，這裡的 delete 純防呆保留（欄位本就不存在，no-op）。
      let waiverOut = null;
      if (waiverExists) {
        const w = { ...waiverData };
        delete w.memberSignatureUrl; delete w.parentSignatureUrl;
        delete w.memberSignatureData; delete w.parentSignatureData;
        waiverOut = w;
      }
      res.json({
        member,
        waiver: waiverOut,
        latestFallTest,
        activePasses,
        activeCards,
        activeSingleTickets,
        activeBonuses,
        children: childrenSnap.docs.map(d => ({ id: d.id, name: d.data().name, birthday: d.data().birthday, memberType: d.data().memberType, isChildAccount: d.data().isChildAccount !== false })),
        hasFallTestSignature,
      });
    } catch (err) {
      if (err.code === 'MEMBER_NOT_FOUND') return res.status(404).json(err);
      res.status(500).json({ error: 'SERVER_ERROR', message: err.message });
    }
  }
);

// ── GET /members/:id/waiver - 查看已簽署的聲明書（會員僅能查看自己的）──
router.get('/:id/waiver', authenticateAny, async (req, res) => {
  try {
    const memberId = req.params.id;
    const db = getDb();
    if (req.member && req.member.id !== memberId) {
      // 允許父會員（含共同家長 coParentIds）查看子會員的聲明書
      const deny = await checkMemberOwnership(req.member, memberId, { onMissing: 403, message: '只能查看自己或子會員的聲明書' });
      if (deny) return res.status(deny.status).json(deny.body);
    }
    const waiverDoc = await db.collection(COLLECTIONS.WAIVERS).doc(memberId).get();
    if (!waiverDoc.exists) {
      return res.status(404).json({ error: 'NOT_FOUND', message: '尚未簽署聲明書' });
    }
    const waiver = waiverDoc.data();

    // 舊紀錄（此功能上線前簽署）沒有文字快照，退而求其次顯示目前範本內容，並明確標註非簽署當時版本
    if (!waiver.contentSnapshot) {
      const contentDoc = await db.collection('systemSettings').doc('waiver').get();
      waiver.contentSnapshot = contentDoc.exists ? { zh: contentDoc.data().zh || '', en: contentDoc.data().en || '', ja: contentDoc.data().ja || '' } : { zh: '', en: '', ja: '' };
      waiver.contentIsFallback = true; // 標註：這是現行版本，非簽署當下的逐字快照
    }

    await require('../utils/storageUrl').signFields(waiver, ['memberSignatureUrl', 'parentSignatureUrl']);
    res.json({ waiver, waiverSigned: !!waiver.isComplete });
  } catch (err) {
    res.status(500).json({ error: 'SERVER_ERROR', message: err.message });
  }
});

// ── GET /members/:id/waiver/pdf - 下載風險安全聲明書副本 PDF（簽署當下文字快照＋簽名圖）──
router.get('/:id/waiver/pdf', authenticateAny, async (req, res) => {
  try {
    const memberId = req.params.id;
    const db = getDb();
    if (req.member && req.member.id !== memberId) {
      const deny = await checkMemberOwnership(req.member, memberId, { onMissing: 403, message: '只能查看自己或子會員的聲明書' });
      if (deny) return res.status(deny.status).json(deny.body);
    }
    const waiverDoc = await db.collection(COLLECTIONS.WAIVERS).doc(memberId).get();
    if (!waiverDoc.exists) return res.status(404).json({ error: 'NOT_FOUND', message: '尚未簽署聲明書' });
    const w = waiverDoc.data();
    let body = w.contentSnapshot?.zh || '';
    let notice = null;
    if (!w.contentSnapshot) {
      const contentDoc = await db.collection('systemSettings').doc('waiver').get();
      body = contentDoc.exists ? (contentDoc.data().zh || '') : '';
      notice = '此為舊紀錄，內容為現行版本，非簽署當時的逐字內容';
    }
    const member = await memberService.getMember(memberId);
    const fmt = (t) => (t && (t._seconds || t.seconds || t.toDate)) ? dayjs(t.toDate ? t.toDate() : (t._seconds || t.seconds) * 1000).format('YYYY/MM/DD HH:mm') : '-';
    const { buildSignedDocPdfBuffer } = require('../utils/signedDocPdf');
    const buf = await buildSignedDocPdfBuffer({
      title: '紅石攀岩 風險安全聲明書', memberName: member?.name || '', signedAtText: fmt(w.memberSignedAt), body, notice,
      signerLabel: member?.isChildAccount ? '法定代理人簽名' : '本人簽名', signatureImg: w.memberSignatureUrl,
      guardian: w.parentSignatureUrl ? { name: w.parentName, relation: w.parentRelation || '法定代理人', signedAtText: fmt(w.parentSignedAt), signatureImg: w.parentSignatureUrl } : null,
    });
    const fileName = `風險安全聲明書_${member?.name || memberId}_${dayjs().format('YYYYMMDD')}.pdf`;
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="waiver.pdf"; filename*=UTF-8''${encodeURIComponent(fileName)}`);
    res.send(buf);
  } catch (err) {
    res.status(500).json({ error: 'SERVER_ERROR', message: err.message });
  }
});

// ── POST /members/:id/waiver/sign - 簽署風險安全聲明書 ───────────────
// 會員本人自助簽署，或工作人員於毱台協助操作（authenticateAny）
router.post('/:id/waiver/sign',
  authenticateAny,
  [body('signatureData').notEmpty().withMessage('請先簽名')],
  validate,
  async (req, res) => {
    try {
      const memberId = req.params.id;
      // 會員只能簽自己的，或代簽自己的子會員；工作人員可代簽任何會員
      const deny = await checkMemberOwnership(req.member, memberId, {
        onMissing: 404, message: '只能簽署自己或子會員的聲明書',
      });
      if (deny) return res.status(deny.status).json(deny.body);

      const member = await memberService.getMember(memberId);
      const { signatureData, parentEmail: rawParentEmail, parentName, parentPhone, parentRelation } = req.body;

      // 子會員：自動帶入父會員 Email，不需另外填寫
      let parentEmail = rawParentEmail;
      if (member.isChildAccount && member.parentMemberId && !parentEmail) {
        const parentMember = await memberService.getMember(member.parentMemberId);
        parentEmail = parentMember?.email || parentMember?.phone || '';
      }

      if (member.isMinor && !member.isChildAccount && !parentEmail) {
        return res.status(400).json({ error: 'PARENT_EMAIL_REQUIRED', message: '未成年會員需提供法定代理人 Email' });
      }

      const result = await waiverService.signWaiver({
        memberId, memberName: member.name, isMinor: member.isMinor,
        isChildAccount: member.isChildAccount || false,
        signatureData, parentEmail, parentName, parentPhone, parentRelation,
        staffId: req.staff?.id || null,
        ip: req.ip,
      });

      // 更新 member 文件的 waiverSigned，確保搜尋列表即時反映
      const db = getDb();
      await db.collection(COLLECTIONS.MEMBERS).doc(memberId).update({
        waiverSigned: true,
        isBlocked: false,
        blockReasons: [],
        updatedAt: new Date(),
      });

      res.json({
        message: member.isMinor ? '簽署成功，已發送 Email 通知法定代理人共同簽署' : '簽署成功',
        ...result,
      });
    } catch (err) {
      if (err.code) return res.status(400).json(err);
      res.status(500).json({ error: 'SERVER_ERROR', message: err.message });
    }
  }
);

// ── POST /members/:id/entry-docs/sign - 合併簽署：風險安全聲明書＋墜落測驗同意書 ──
// 一次簽名同時完成兩份文件（2026-09-26）；只會簽署「這位會員目前還沒簽過的那一份/兩份」，
// 不會動已完成的部分（員工只退回其中一份重簽的修復情境亦適用）。會員本人自助簽署，
// 或家長代簽子會員（:id 為子會員 id），authenticateAny 讓兩者共用同一套擁有權檢查。
router.post('/:id/entry-docs/sign',
  authenticateAny,
  [body('signatureData').notEmpty().withMessage('請先簽名')],
  validate,
  async (req, res) => {
    try {
      const memberId = req.params.id;
      const deny = await checkMemberOwnership(req.member, memberId, {
        onMissing: 404, message: '只能簽署自己或子會員的文件',
      });
      if (deny) return res.status(deny.status).json(deny.body);

      const member = await memberService.getMember(memberId);
      const { signatureData, parentEmail: rawParentEmail, parentName, parentPhone, parentRelation, watchPercent, agreedParagraphs } = req.body;
      // 子會員（小孩由家長代簽）可另外附「小朋友自己的簽名」（保險要保書用；選填，只收子會員）
      const childSignatureData = member.isChildAccount && typeof req.body.childSignatureData === 'string' && req.body.childSignatureData.startsWith('data:image/') ? req.body.childSignatureData : null;

      // 子會員：自動帶入父會員 Email，不需另外填寫（與 /waiver/sign 一致）
      let parentEmail = rawParentEmail;
      if (member.isChildAccount && member.parentMemberId && !parentEmail) {
        const parentMember = await memberService.getMember(member.parentMemberId);
        parentEmail = parentMember?.email || parentMember?.phone || '';
      }
      // 未成年本人：只有「聲明書這份還需要簽」時才要家長 Email；聲明書已完成（例如家長已用連結簽完）只剩墜測同意書時不再要求，
      // 否則本人永遠送不出（周岑恩 2026-12-25）。聲明書已存有家長 Email（退回重簽）時沿用。
      if (member.isMinor && !member.isChildAccount && !parentEmail) {
        const wd = await getDb().collection('waivers').doc(memberId).get();
        const w = wd.exists ? wd.data() : null;
        if (w && w.isComplete) parentEmail = w.parentEmail || '';
        else if (w && w.parentEmail) parentEmail = w.parentEmail;
        else return res.status(400).json({ error: 'PARENT_EMAIL_REQUIRED', message: '未成年會員需提供法定代理人 Email' });
      }

      const result = await waiverService.signEntryDocs({
        memberId, memberName: member.name, isMinor: member.isMinor,
        isChildAccount: member.isChildAccount || false,
        signatureData, childSignatureData, parentEmail, parentName, parentPhone, parentRelation,
        watchPercent, agreedParagraphs,
        staffId: req.staff?.id || null,
        ip: req.ip,
      });

      // 只更新既有的 waiverSigned 快速篩選欄位；isBlocked/blockReasons 一律信任
      // waiverService.signEntryDocs 內部算好的 refreshBlockStatus 結果，不在這裡另外覆蓋
      // （/waiver/sign 尾端曾無條件清空 blockReasons，會蓋掉正確值，此端點不重蹈覆轍）。
      if (result.waiverResult) {
        const db = getDb();
        await db.collection(COLLECTIONS.MEMBERS).doc(memberId).update({ waiverSigned: true, updatedAt: new Date() });
      }

      res.json({
        message: member.isMinor && result.waiverResult ? '簽署成功，已發送 Email 通知法定代理人共同簽署' : '簽署成功',
        ...result,
      });
    } catch (err) {
      if (err.status) return res.status(err.status).json({ error: err.code, message: err.message });
      if (err.code) return res.status(400).json({ error: err.code, message: err.message });
      res.status(500).json({ error: 'SERVER_ERROR', message: err.message });
    }
  }
);

// ── POST /members/:id/waiver/resend-parent - 重新發送家長簽名連結 ──
router.post('/:id/waiver/resend-parent',
  authenticateAny,
  async (req, res) => {
    try {
      const memberId = req.params.id;
      if (req.member && req.member.id !== memberId) {
        return res.status(403).json({ error: 'FORBIDDEN' });
      }
      const result = await waiverService.resendParentWaiverLink(memberId, req.staff?.id || null);
      res.json(result);
    } catch (err) {
      if (err.code) return res.status(400).json(err);
      res.status(500).json({ error: 'SERVER_ERROR', message: err.message });
    }
  }
);

// ── POST /members - 建立新會員（店員端）────────────────────────
router.post('/',
  authenticate,
  checkPermission('members.create'),
  auditLog('member.create'),
  [
    body('name').trim().notEmpty().withMessage('姓名為必填'),
    body('phone').customSanitizer(normPhoneInput).matches(/^09\d{8}$|^\+\d{7,15}$/).withMessage('電話格式不正確'),
    body('birthday').optional({ nullable: true }).isDate().withMessage('生日格式不正確（YYYY-MM-DD）'),
    body('email').optional().isEmail().withMessage('Email 格式不正確'),
  ],
  validate,
  async (req, res) => {
    try {
      const member = await memberService.createMember(req.body, req.staff.id);
      res.status(201).json({ member, message: '會員建立成功' });
    } catch (err) {
      if (err.code === 'PHONE_EXISTS') return res.status(409).json(err);
      if (err.code === 'AGE_UNDER_5') return res.status(400).json(err);
      res.status(500).json({ error: 'SERVER_ERROR', message: err.message });
    }
  }
);

// ── POST /members/self-register - 會員自助註冊 ──────────────────
router.post('/self-register',
  [
    body('name').trim().notEmpty().withMessage('姓名為必填'),
    body('phone').customSanitizer(normPhoneInput).matches(/^09\d{8}$|^\+\d{7,15}$/).withMessage('請輸入台灣手機（09 開頭 10 碼）或國際格式（+ 開頭 7~15 碼）'),
    body('birthday').notEmpty().withMessage('生日為必填').bail().isDate().withMessage('生日格式不正確'),
    body('email').isEmail().withMessage('Email 格式不正確'),
    body('password').isLength({ min: 8 }).withMessage('密碼至少8碼'),
    body('nickname').optional({ checkFalsy: true }).isLength({ max: 10 }).withMessage('暱稱最多 10 個字'),
  ],
  validate,
  async (req, res) => {
    try {
      // 未滿 18 歲（未成年）→ 家長/法定代理人 姓名/電話/關係 皆必填（後端權威）
      if (require('../utils/age').isMinor(req.body.birthday)) {
        const { parentName, parentPhone, parentRelation } = req.body;
        if (!parentName?.trim() || !parentPhone?.trim() || !parentRelation?.trim()) {
          return res.status(400).json({ error: 'PARENT_INFO_REQUIRED', message: '未滿 18 歲需填寫家長姓名、電話與關係' });
        }
      }

      // 密碼雜湊
      const bcrypt = require('bcryptjs');
      const passwordHash = await bcrypt.hash(req.body.password, 10);

      // 建立會員（未滿 4 歲會於 createMember throw AGE_UNDER_5）
      // 註冊當下的介面語言（zh／en／ja）：存成 preferredLang，驗證信與之後的通知信依此選語言（不傳＝中文）
      const { lang: signupLang, ...memberBody } = req.body;
      const member = await memberService.createMember({
        ...memberBody,
        registeredBy: 'self',
      }, null);

      // 存入 passwordHash（與語言偏好）
      const db = getDb();
      await db.collection(COLLECTIONS.MEMBERS).doc(member.id).update({
        passwordHash,
        ...(['en', 'ja'].includes(signupLang) ? { preferredLang: signupLang, preferredLangAt: new Date() } : {}),
      });

      // 發送 Email 驗證信
      const emailService = require('../services/emailService');
      await emailService.sendEmailVerification(member.id, member.email, member.name);

      res.status(201).json({
        member: { id: member.id, name: member.name, phone: member.phone },
        message: '註冊成功，請至信箱完成驗證',
        nextStep: 'email_verification',
      });
    } catch (err) {
      if (err.code === 'PHONE_EXISTS') return res.status(409).json(err);
      if (err.code === 'AGE_UNDER_5') return res.status(400).json(err);
      res.status(500).json({ error: 'SERVER_ERROR', message: err.message });
    }
  }
);

// ── 櫃檯修正「尚未完成註冊」會員的聯絡資料（Email／家長 Email／電話；規則與限制見 memberContactFixService）──
// 僅限管理員、館長、值班中的櫃檯（requireManagerOrStation）；每次修改寫 memberContactFixLogs＋稽核
router.get('/:id/contact-fix-eligibility', authenticate, requireManagerOrStation, async (req, res) => {
  try {
    const { out } = await require('../services/memberContactFixService').getEligibility(req.params.id);
    res.json(out);
  } catch (e) { res.status(e.status || 500).json({ error: e.code || 'SERVER_ERROR', message: e.message }); }
});
router.post('/:id/contact-fix', authenticate, requireManagerOrStation, auditLog('member.contact_fix'), async (req, res) => {
  try {
    const { email, parentEmail, phone } = req.body || {};
    const results = await require('../services/memberContactFixService').applyFix(req.params.id, { email, parentEmail, phone }, req.staff);
    res.json({ success: true, results });
  } catch (e) { res.status(e.status || 500).json({ error: e.code || 'SERVER_ERROR', message: e.message }); }
});

// ── GET /members/:id/change-logs - 個資異動紀錄（會員自改姓名／生日／Email ＋ 櫃檯修正聯絡資料）──
router.get('/:id/change-logs', authenticate, requireManagerOrStation, async (req, res) => {
  try {
    const db = getDb();
    const [a, b] = await Promise.all([
      db.collection('memberProfileChangeLogs').where('memberId', '==', req.params.id).get(),
      db.collection('memberContactFixLogs').where('memberId', '==', req.params.id).get(),
    ]);
    const ms = (t) => (t && t.toDate ? t.toDate().getTime() : new Date(t || 0).getTime());
    const rows = [
      ...a.docs.map(d => { const x = d.data(); return { field: x.field, before: x.before ?? null, after: x.after ?? null, by: '會員本人', at: ms(x.at) }; }),
      ...b.docs.map(d => { const x = d.data(); return { field: x.field, before: x.before ?? null, after: x.after ?? null, by: `櫃檯：${x.staffName || x.staffId || ''}`, at: ms(x.at) }; }),
    ].sort((p, q) => q.at - p.at).slice(0, 100);
    res.json({ logs: rows });
  } catch (e) { res.status(500).json({ error: 'SERVER_ERROR', message: e.message }); }
});

// ── PUT /members/:id - 更新會員資料 ─────────────────────────────
router.put('/:id',
  authenticate,
  checkPermission('members.update'),
  auditLog('member.update'),
  async (req, res) => {
    try {
      const db = getDb();
      // 2027-01-01：員工端「編輯資料」只開放備註。姓名／Email／緊急聯絡人／性別一律不由此端點修改
      // （姓名錯誤由管理員於後台直接處理；Email 僅限 contact-fix 端點的限縮情境），避免畫面沒有入口卻能打 API 亂改。
      const allowedFields = ['notes'];
      const blocked = ['name', 'email', 'emergencyContact', 'gender'].filter(f => req.body[f] !== undefined);
      if (blocked.length) return res.status(400).json({ error: 'FIELD_NOT_EDITABLE', message: `此端點只能修改備註，不可修改：${blocked.join('、')}` });
      const updates = {};
      allowedFields.forEach(f => { if (req.body[f] !== undefined) updates[f] = req.body[f]; });
      updates.updatedAt = new Date();

      await db.collection(COLLECTIONS.MEMBERS).doc(req.params.id).update(updates);
      res.json({ message: '更新成功' });
    } catch (err) {
      res.status(500).json({ error: 'SERVER_ERROR', message: err.message });
    }
  }
);

// ── POST /members/sweep-ghosts - 幽靈帳號清除（super_admin；供手動觸發/測試）──
// 排程每日自動跑；此端點供手動觸發或 dry-run 預覽。body: { dryRun?:bool, graceDays?:number }
router.post('/sweep-ghosts',
  authenticate,
  async (req, res) => {
    try {
      if (req.staff?.role !== 'super_admin') return res.status(403).json({ error: 'FORBIDDEN', message: '僅系統管理員可執行' });
      const dryRun = req.body?.dryRun === true;
      const graceDays = Number.isFinite(req.body?.graceDays) ? req.body.graceDays : undefined;
      const result = await require('../services/ghostAccountService').sweepGhostAccounts({ commit: !dryRun, graceDays });
      res.json(result);
    } catch (err) {
      res.status(500).json({ error: 'SERVER_ERROR', message: err.message });
    }
  }
);

// ── DELETE /members/:id - 刪除會員（僅管理員；一併刪其子帳號）─────────
// 只刪會員檔案本身與其子帳號；入場/交易/票券/報名等歷史紀錄保留（內含 memberId 快照，供對帳）。
router.delete('/:id',
  authenticate,
  checkPermission('members.delete'),
  auditLog('member.delete'),
  async (req, res) => {
    try {
      const db = getDb();
      const ref = db.collection(COLLECTIONS.MEMBERS).doc(req.params.id);
      const doc = await ref.get();
      if (!doc.exists) return res.status(404).json({ error: 'NOT_FOUND', message: '查無此會員' });

      // 一併刪除其子帳號（子帳號無法脫離家長獨立存在）
      const childSnap = await db.collection(COLLECTIONS.MEMBERS)
        .where('parentMemberId', '==', req.params.id).get();
      const deletedChildren = childSnap.docs.map(d => ({ id: d.id, name: d.data().name }));

      const batch = db.batch();
      childSnap.docs.forEach(d => batch.delete(d.ref));
      batch.delete(ref);
      await batch.commit();

      res.json({
        success: true,
        deleted: { id: req.params.id, name: doc.data().name || '' },
        deletedChildren,
        note: '已刪除會員與其子帳號；入場/交易/票券等歷史紀錄保留',
      });
    } catch (err) {
      res.status(500).json({ error: 'SERVER_ERROR', message: err.message });
    }
  }
);



// ── POST /members/:id/children - 新增子會員 ──────────────────────
router.post('/:id/children',
  authenticate,
  checkPermission('members.create'),
  [
    body('name').trim().notEmpty().withMessage('子會員姓名為必填'),
    body('birthday').optional({ nullable: true }).isDate().withMessage('生日格式不正確'),
  ],
  validate,
  async (req, res) => {
    try {
      const parent = await memberService.getMember(req.params.id);

      const child = await memberService.createMember({
        name: req.body.name,
        birthday: req.body.birthday,
        gender: req.body.gender,
        phone: parent.phone, // 共用家長電話
        email: parent.email, // 共用家長 Email
      }, req.staff.id, {
        isChildAccount: true,
        parentMemberId: req.params.id,
      });

      res.status(201).json({ child, message: '子會員建立成功' });
    } catch (err) {
      if (['AGE_UNDER_5', 'AGE_RESTRICTION'].includes(err.code)) return res.status(400).json(err);
      res.status(500).json({ error: 'SERVER_ERROR', message: err.message });
    }
  }
);

// ── GET /members/verify-email/:token - 驗證 Email ────────────────
router.get('/verify-email/:token',
  async (req, res) => {
    try {
      const result = await memberService.verifyEmail(req.params.token);
      // 重導向到前端成功頁（already＝本就已驗證，重複點擊/預抓也顯示成功）
      res.redirect(`${process.env.CLIENT_URL}/member/verify?status=success${result.already ? '&already=1' : ''}`);
    } catch (err) {
      res.redirect(`${process.env.CLIENT_URL}/member/verify?status=error&code=${err.code}`);
    }
  }
);

// 註：舊端點 POST /members/:id/fall-test 已移除。
// 它寫入 result:'pass'/'fail'，但全系統（verify / eligibility / blockReasons）已統一只認
// 'passed'/'failed'，舊端點為前端未使用的死碼且會產生不相容資料。登記墜測請改用
// POST /fall-tests（routes/fallTests.js）。

// ── POST /members/:id/promote - 子會員升級為正式會員 ──────────────
router.post('/:id/promote', authenticate, checkPermission('members.create'),
  [
    body('phone').customSanitizer(normPhoneInput).matches(/^09\d{8}$|^\+\d{7,15}$/).withMessage('請輸入台灣手機（09 開頭 10 碼）或國際格式（+ 開頭 7~15 碼）'),
    body('email').isEmail().withMessage('Email 格式不正確'),
    body('password').optional().isLength({ min: 8 }).withMessage('密碼至少8碼'),
  ],
  validate,
  async (req, res) => {
    try {
      const { phone, email } = req.body;
      const password = req.body.password || phone.slice(-4); // 未指定密碼 → 預設手機末4碼（既有行為，維持不變）
      const result = await memberService.promoteChildToMember(req.params.id, { phone, email, password }, { staffId: req.staff.id });
      res.json({ message: `${result.name} 已升級為正式會員，可使用新手機號碼獨立登入` });
    } catch (err) {
      if (err.code === 'NOT_FOUND') return res.status(404).json(err);
      if (err.code === 'NOT_CHILD_ACCOUNT') return res.status(400).json(err);
      if (err.code === 'PHONE_EXISTS') return res.status(409).json(err);
      res.status(500).json({ error: 'SERVER_ERROR', message: err.message });
    }
  }
);

// ── POST /members/:id/waiver/reset - 員工退回 Waiver 重簽 ────────────
router.post('/:id/waiver/reset',
  authenticate, requireManagerOrStation,
  async (req, res) => {
    try {
      const db = getDb();
      const memberId = req.params.id;
      const { reason, force } = req.body;
      if (!reason?.trim()) return res.status(400).json({ error: 'MISSING_REASON', message: '請填寫退回原因' });

      // 保護：墜落測驗已通過的會員，兩份文件不可退回重簽（避免誤觸把在籍會員踢回入場前置流程）。
      // 僅 super_admin 帶 force:true 可強制覆寫（供條款改版等正當重簽情境）。
      const canForce = force === true && req.staff?.role === 'super_admin';
      if (!canForce) {
        const { checkFallTest } = require('../services/checkinService');
        const ft = await checkFallTest(memberId);
        if (ft.passed) {
          return res.status(409).json({
            error: 'FALL_TEST_PASSED_LOCKED',
            message: '此會員墜落測驗已通過，風險安全聲明與墜測同意書已鎖定、無法退回重簽（避免誤觸）',
          });
        }
      }

      const waiverRef = db.collection(COLLECTIONS.WAIVERS).doc(memberId);
      const waiverDoc = await waiverRef.get();
      if (!waiverDoc.exists) return res.status(404).json({ error: 'NOT_FOUND', message: '此會員尚未簽署 Waiver' });
      const w = waiverDoc.data();

      // 封存舊簽署紀錄到 waiverResetLogs，供後台查詢
      // ⚠ 2026-09-27 修正：原本讀 signatureData（signWaiver 從未寫入這個欄位名，實際是
      // memberSignatureUrl／parentSignatureUrl）——導致這裡永遠存成 null，稽核完全留不住舊簽名圖。
      await db.collection('waiverResetLogs').add({
        memberId,
        resetBy: req.staff?.id || req.staff?.name || 'staff',
        resetByName: req.staff?.name || '',
        reason: reason.trim(),
        previousMemberSignatureUrl: w.memberSignatureUrl || null,
        previousParentSignatureUrl: w.parentSignatureUrl || null,
        hadParentSigned: !!w.parentSignedAt,
        resetAt: new Date(),
      });

      // 清除簽署狀態（保留 parentRequired 等欄位結構，只清除簽署資料）。
      // ⚠ 2026-09-27 修正：舊版清的是 signedAt／signatureData，signWaiver 實際寫入的欄位是
      // memberSignedAt／memberSignatureUrl——名稱兜不起來，導致舊簽名圖從沒真的被清掉，且
      // 未成年會員若在家長簽署前被退回，memberSignedAt 殘留的舊值會讓合併簽署頁誤判成
      // 「本人已簽、等家長簽署」的死路狀態，本人反而看不到重簽表單。這裡改清正確欄位名，
      // 並比照「整份重來」語意，一併清掉家長簽名/連結（家長也需要重新簽）。
      // signedAt／signatureData 屬從未寫入過的舊欄位名，一併清除僅為防禦性相容（若真有極舊
      // 資料曾用過這兩個名稱）。
      await waiverRef.update({
        signedAt: null,
        signatureData: null,
        memberSignedAt: null,
        memberSignatureUrl: null,
        memberSignedIp: null,
        memberSignedBy: null,
        parentSignedAt: null,
        parentSignatureUrl: null,
        parentSignedIp: null,
        parentSignToken: null,
        parentSignTokenExpiry: null,
        parentEmailSentAt: null,
        isComplete: false,
        resetAt: new Date(),
        resetReason: reason.trim(),
      });

      // 更新會員的 waiverSigned 狀態及 blockReasons（讓搜尋結果即時反映）
      await db.collection(COLLECTIONS.MEMBERS).doc(memberId).update({
        waiverSigned: false,
        isBlocked: true,
        blockReasons: ['waiver_unsigned'],
        updatedAt: new Date(),
      });

      res.json({ message: 'Waiver 已退回，會員需重新簽署' });
    } catch (err) { res.status(500).json({ error: 'SERVER_ERROR', message: err.message }); }
  }
);


module.exports = router;
