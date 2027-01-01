/**
 * 認證路由：工作人員登入 / 會員登入
 */
const express = require('express');
const router = express.Router();
const { body, validationResult } = require('express-validator');
const jwt = require('jsonwebtoken');
const { getDb, COLLECTIONS, FieldPath } = require('../config/firebase');
const memberService = require('../services/memberService');
const { authenticate, authenticateMember, checkPermission } = require('../middleware/auth');
const dayjs = require('dayjs');
const { v4: uuidv4 } = require('uuid');

const { validate } = require('../middleware/validate');
const { ageOf, isUnder4 } = require('../utils/age');

const signToken = (payload, expiresIn) =>
  jwt.sign(payload, process.env.JWT_SECRET, { expiresIn: expiresIn || process.env.JWT_EXPIRES_IN || '7d' });

// ── Email 認證總開關（可逆；systemSettings/security.emailVerificationEnabled）──
// 預設 true（自助註冊須驗證 Email 才能登入）；設 false 可暫時停用（如資料移轉/測試期），改回 true 即恢復。
// 讀取失敗一律回 true（安全預設：寧可強制、不誤放行）。與裝置綁定共用 security doc。
const isEmailVerificationEnabled = async () => {
  try {
    const doc = await getDb().collection('systemSettings').doc('security').get();
    if (doc.exists && doc.data().emailVerificationEnabled === false) return false;
    return true;
  } catch (e) { return true; }
};

// ── POST /auth/staff/login - 工作人員登入 ────────────────────────
router.post('/staff/login',
  [
    body('email').isEmail().withMessage('請輸入有效的 Email'),
    body('password').notEmpty().withMessage('請輸入密碼'),
  ],
  validate,
  async (req, res) => {
    try {
      const db = getDb();
      const { email, password } = req.body;

      // 查詢 staff
      const snapshot = await db.collection(COLLECTIONS.STAFF)
        .where('email', '==', email)
        .limit(1)
        .get();

      if (snapshot.empty) {
        return res.status(401).json({ error: 'INVALID_CREDENTIALS', message: '帳號或密碼錯誤' });
      }

      const staffDoc = snapshot.docs[0];
      const staff = staffDoc.data();

      if (!staff.isActive) {
        return res.status(401).json({ error: 'STAFF_INACTIVE', message: '帳號已停用，請聯絡管理員' });
      }

      // 逐帳號登入鎖定（放寬門檻，見 utils/loginLock）
      const loginLock = require('../utils/loginLock');
      const lock = loginLock.checkLocked(staff);
      if (lock.locked) {
        return res.status(429).json({ error: 'ACCOUNT_LOCKED', message: `密碼錯誤次數過多，帳號已鎖定，請 ${lock.mins} 分鐘後再試` });
      }

      // 驗證密碼（實際使用 bcrypt）
      const bcrypt = require('bcryptjs');
      const valid = await bcrypt.compare(password, staff.passwordHash);
      if (!valid) {
        const r = await loginLock.registerFail(COLLECTIONS.STAFF, staffDoc.id, staff);
        if (r.locked) return res.status(429).json({ error: 'ACCOUNT_LOCKED', message: `密碼錯誤次數過多，帳號鎖定 ${r.mins} 分鐘` });
        return res.status(401).json({ error: 'INVALID_CREDENTIALS', message: `帳號或密碼錯誤（剩餘 ${r.remaining} 次）` });
      }
      await loginLock.clearFail(COLLECTIONS.STAFF, staffDoc.id);

      // 裝置綁定檢查（super_admin 例外；並可經 systemSettings/security.deviceBindingEnabled 暫時停用）
      const deviceAuthService = require('../services/deviceAuthService');
      const deviceCookie = require('../utils/deviceCookie');
      const deviceToken = deviceCookie.resolveDeviceToken(req); // cookie 優先（localStorage 被清掉仍認得同一台）
      deviceCookie.setDeviceCookie(res, deviceToken);           // 密碼已驗證通過才寫入／續期
      if (staff.role !== 'super_admin' && await deviceAuthService.isDeviceBindingEnabled()) {
        const trusted = await deviceAuthService.isDeviceTrusted('staff', staffDoc.id, deviceToken);
        if (!trusted) {
          const { verificationId } = await deviceAuthService.createDeviceVerification({
            accountType: 'staff', accountId: staffDoc.id,
            accountName: staff.name,
            // notificationEmail 需為合法 email 才用（曾有員工被填 "see" 之類垃圾值 → 驗證碼寄丟）；否則退回主 email
            accountEmail: /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(staff.notificationEmail || '') ? staff.notificationEmail : staff.email,
            deviceToken,
            deviceLabel: req.headers['user-agent'] || '',
          });
          return res.status(403).json({
            error: 'DEVICE_VERIFICATION_REQUIRED',
            verificationId,
            message: '此裝置尚未授權，已發送驗證碼至您的Email，或請聯絡管理員審核此裝置',
          });
        }
      }

      // 更新最後登入時間
      await staffDoc.ref.update({ lastLoginAt: new Date() });

      const token = signToken({
        staffId: staffDoc.id,
        gymId: staff.gymId,
        role: staff.role,
        type: 'staff',
      });

      // 登入後分流資訊
      const redirectMap = {
        super_admin: '/staff/dashboard/all',
        gym_manager: '/staff/dashboard',
        full_time: '/staff/checkin',
        part_time: '/staff/checkin',
      };

      res.json({
        token,
        staff: {
          id: staffDoc.id,
          name: staff.name,
          email: staff.email,
          role: staff.role,
          gymId: staff.gymId,
          gymName: staff.gymName,
          makeupOverrideCategoryIds: staff.makeupOverrideCategoryIds || [],
        },
        redirect: redirectMap[staff.role],
        message: '登入成功',
      });
    } catch (err) {
      res.status(500).json({ error: 'SERVER_ERROR', message: err.message });
    }
  }
);

// ── POST /auth/member/login - 會員登入 ──────────────────────────
router.post('/member/login',
  [
    body('identifier').notEmpty().withMessage('請輸入手機號碼或 Email'),
    body('password').notEmpty().withMessage('請輸入密碼'),
  ],
  validate,
  async (req, res) => {
    try {
      const db = getDb();
      const { identifier, password } = req.body;

      // 支援手機號碼或 Email 登入
      // 親子帳號常共用同一支電話／Email；登入身分應指向「可登入的正式帳號」（非子帳號），
      // 子會員只能由家長代為操作。故取所有相符者後優先挑非子帳號，避免 limit(1) 依
      // 文件 id 排序誤判成子帳號（子帳號 id 若排在前，家長將無法登入自己的帳號）。
      let memberDoc;
      const field = identifier.includes('@') ? 'email' : 'phone';
      const idKey = field === 'phone' ? String(identifier).replace(/[\s\-().]/g, '') : identifier;   // 手機登入容許空白／連字號（註冊時也是去掉後才存）
      const snapshot = await db.collection(COLLECTIONS.MEMBERS)
        .where(field, '==', idKey).get();
      if (!snapshot.empty) {
        const docs = snapshot.docs;
        memberDoc = docs.find(d => d.data().isChildAccount !== true) || docs[0];
      }

      if (!memberDoc) {
        return res.status(401).json({ error: 'INVALID_CREDENTIALS', message: '帳號或密碼錯誤' });
      }

      const member = memberDoc.data();

      // 檢查帳號是否被鎖定
      const now = new Date();
      if (member.loginLockedUntil) {
        const lockedUntil = member.loginLockedUntil.toDate?.() || new Date(member.loginLockedUntil._seconds * 1000);
        if (lockedUntil > now) {
          const mins = Math.ceil((lockedUntil - now) / 60000);
          return res.status(429).json({ error: 'ACCOUNT_LOCKED', message: `密碼錯誤次數過多，帳號已鎖定，請 ${mins} 分鐘後再試` });
        }
      }

      // 驗證密碼
      const bcrypt = require('bcryptjs');
      if (!member.passwordHash) {
        return res.status(401).json({ error: 'NO_PASSWORD', message: '請使用忘記密碼功能設定密碼' });
      }
      const valid = await bcrypt.compare(password, member.passwordHash);
      if (!valid) {
        // 累計錯誤次數
        const failCount = (member.loginFailCount || 0) + 1;
        const MAX_FAIL = 5;
        const LOCK_MINUTES = 15;
        if (failCount >= MAX_FAIL) {
          const lockUntil = new Date(now.getTime() + LOCK_MINUTES * 60000);
          await db.collection(COLLECTIONS.MEMBERS).doc(memberDoc.id).update({
            loginFailCount: failCount,
            loginLockedUntil: lockUntil,
          });
          require('../services/securityAlertService').memberLocked(member, memberDoc.id, MAX_FAIL, LOCK_MINUTES);   // 通知超級管理員（背景、不阻斷）
          return res.status(429).json({ error: 'ACCOUNT_LOCKED', message: `密碼錯誤已達 ${MAX_FAIL} 次，帳號鎖定 ${LOCK_MINUTES} 分鐘` });
        }
        await db.collection(COLLECTIONS.MEMBERS).doc(memberDoc.id).update({ loginFailCount: failCount });
        return res.status(401).json({ error: 'INVALID_CREDENTIALS', message: `帳號或密碼錯誤（剩餘 ${MAX_FAIL - failCount} 次）` });
      }

      // 登入成功，清除錯誤計數
      await db.collection(COLLECTIONS.MEMBERS).doc(memberDoc.id).update({
        loginFailCount: 0,
        loginLockedUntil: null,
      });

      // Email 未驗證的自助註冊帳號：密碼正確也不發 token，強制先完成 Email 驗證。
      // 店員建立的帳號 emailVerified 預設 true 不受影響；共用 Email 的親子帳號各自有獨立驗證 token。
      // 受系統管理員「Email 認證」總開關控管（關閉時暫不強制，如資料移轉/測試期）。
      if (member.registeredBy === 'self' && !member.emailVerified && await isEmailVerificationEnabled()) {
        return res.status(403).json({
          error: 'EMAIL_NOT_VERIFIED',
          needsEmailVerification: true,
          email: member.email,
          message: '帳號尚未完成 Email 驗證，請至信箱點擊驗證連結後再登入（可要求重新寄送）',
        });
      }

      const token = signToken({
        memberId: memberDoc.id,
        type: 'member',
      }, '30d');   // 會員登入 30 天＋使用中滑動續期（middleware/auth maybeRefreshMemberToken）

      const { isActiveTeamMember } = require('../services/teamMemberService');

      res.json({
        token,
        member: {
          id: memberDoc.id,
          name: member.name,
          phone: member.phone,
          email: member.email,
          isBlocked: member.isBlocked,
          blockReasons: member.blockReasons,
          isMinor: member.isMinor || false,
          isTeamMember: isActiveTeamMember(member),
          teamMemberUntil: member.teamMemberUntil || null,
          emergencyContact: member.emergencyContact || null,
        },
        message: '登入成功',
      });
    } catch (err) {
      res.status(500).json({ error: 'SERVER_ERROR', message: err.message });
    }
  }
);

// ── POST /auth/member/resend-verification - 重新寄送 Email 驗證信 ──
// 登入被 EMAIL_NOT_VERIFIED 擋下時使用；需帶密碼避免變成對外濫發入口。
router.post('/member/resend-verification',
  [
    body('identifier').notEmpty().withMessage('請輸入手機號碼或 Email'),
    body('password').notEmpty().withMessage('請輸入密碼'),
    body('newEmail').optional({ nullable: true }).isEmail().withMessage('新 Email 格式不正確'),
  ],
  validate,
  async (req, res) => {
    try {
      const db = getDb();
      const { identifier, password, newEmail } = req.body;

      const field = identifier.includes('@') ? 'email' : 'phone';
      const idKey = field === 'phone' ? String(identifier).replace(/[\s\-().]/g, '') : identifier;
      const snapshot = await db.collection(COLLECTIONS.MEMBERS)
        .where(field, '==', idKey).get();
      let memberDoc;
      if (!snapshot.empty) {
        const docs = snapshot.docs;
        memberDoc = docs.find(d => d.data().isChildAccount !== true) || docs[0];
      }
      if (!memberDoc) return res.status(401).json({ error: 'INVALID_CREDENTIALS', message: '帳號或密碼錯誤' });

      const member = memberDoc.data();
      const bcrypt = require('bcryptjs');
      if (!member.passwordHash || !(await bcrypt.compare(password, member.passwordHash))) {
        return res.status(401).json({ error: 'INVALID_CREDENTIALS', message: '帳號或密碼錯誤' });
      }
      if (member.emailVerified) {
        return res.json({ alreadyVerified: true, message: '此帳號 Email 已完成驗證，可直接登入' });
      }

      // 允許重寄時順便修正 Email（當初打錯的情況）。共用 Email 已允許，故不做唯一性檢查。
      let targetEmail = member.email;
      if (newEmail && newEmail !== member.email) {
        await db.collection(COLLECTIONS.MEMBERS).doc(memberDoc.id).update({
          email: newEmail,
          updatedAt: new Date(),
        });
        targetEmail = newEmail;
      }

      const emailService = require('../services/emailService');
      await emailService.sendEmailVerification(memberDoc.id, targetEmail, member.name);
      res.json({
        message: '驗證信已重新寄出，請至信箱點擊連結完成驗證',
        email: targetEmail,
        ...(targetEmail !== member.email ? { emailUpdated: true } : {}),
      });
    } catch (err) {
      res.status(500).json({ error: 'SERVER_ERROR', message: err.message });
    }
  }
);

// ── POST /auth/member/forgot-password - 忘記密碼 ───────────────
// ── GET /auth/member/me - 取得目前登入會員的最新資料（含即時 blockReasons）─
router.get('/member/me', authenticateMember, async (req, res) => {
  try {
    const db = getDb();
    const memberId = req.member.id;
    const memberDoc = await db.collection('members').doc(memberId).get();
    if (!memberDoc.exists) return res.status(404).json({ error: 'NOT_FOUND' });
    const member = memberDoc.data();

    // 即時計算 blockReasons（不依賴快取欄位）——這是會員 App 最高頻的端點（每次開 App／切頁都會打），
    // 只需要這三個小欄位判斷是否簽署完成，waivers 文件平均 ~76KB（內嵌簽名 base64 圖），
    // 加 .select() 避免整張簽名圖被白白傳一次。DocumentReference 沒有 .select()——改用
    // collection query + documentId() 過濾（QuerySnapshot：.empty/.docs[0] 取代 .exists/.data()）。
    const waiverSnap = await db.collection('waivers').where(FieldPath.documentId(), '==', memberId)
      .select('isComplete', 'parentRequired', 'parentSignedAt', 'memberSignedAt').limit(1).get();
    const waiverData = !waiverSnap.empty ? waiverSnap.docs[0].data() : null;
    const blockReasons = [];
    if (!waiverData || !waiverData.isComplete) {
      if (!waiverData) blockReasons.push('waiver_unsigned');
      // 「等待法定代理人」須本人真的簽過（memberSignedAt）才成立——與 memberService.getBlockReasons
      // 同一顆修正（2026-09-26），避免員工退回未成年會員重簽後被誤判成「已簽、等家長」死路狀態。
      else if (waiverData.parentRequired && waiverData.memberSignedAt && !waiverData.parentSignedAt) blockReasons.push('parent_waiver_pending');
      else blockReasons.push('waiver_unsigned');
    }

    const { isActiveTeamMember } = require('../services/teamMemberService');
    res.json({
      member: {
        id: memberId,
        name: member.name,
        phone: member.phone,
        email: member.email,
        birthday: member.birthday,
        gender: member.gender,
        nickname: member.nickname || null,
        emergencyContact: member.emergencyContact || null,
        isBlocked: blockReasons.length > 0,
        blockReasons,
        isMinor: member.isMinor || false,
        isTeamMember: isActiveTeamMember(member),
        waiverSigned: waiverData?.isComplete || false,
        fallTestScheduleSkipped: member.fallTestScheduleSkipped || false,
        isSimulation: member.isSimulation === true,
        isStaff: member.isStaff === true,
        selfEntrySkipped: member.selfEntrySkipped === true,
      },
    });
  } catch (err) { res.status(500).json({ error: 'SERVER_ERROR', message: err.message }); }
});

router.post('/member/forgot-password',
  [body('email').isEmail()],
  validate,
  async (req, res) => {
    try {
      const db = getDb();
      // 家長與子會員常共用同一個 Email：必須優先挑「非子帳號」（子帳號不能登入，重設了也沒用；
      // 與 /member/login 的挑選規則一致）。原本 limit(1) 會隨機挑到子帳號，造成「重設成功但登入仍失敗」（2026-12-01 陳子羽／陳嘉祥案）。
      const snapshot = await db.collection(COLLECTIONS.MEMBERS)
        .where('email', '==', req.body.email).get();

      // 無論是否找到都回傳成功（安全考量）
      if (!snapshot.empty) {
        const doc = snapshot.docs.find(d => d.data().isChildAccount !== true);   // 只給主帳號；Email 只對應到子帳號時不寄（子帳號不能有密碼）
        if (doc) {
        const resetToken = uuidv4();
        const expiry = dayjs().add(24, 'hour').toDate();

        await doc.ref.update({ resetPasswordToken: resetToken, resetPasswordExpiry: expiry });

        const emailService = require('../services/emailService');
        const resetUrl = `${process.env.CLIENT_MEMBER_URL || 'https://app.redrocktaiwan.com'}/member/reset-password?token=${resetToken}`;
        const lang = emailService.normLang(doc.data().preferredLang);   // 會員在 App 存的語言偏好（沒有＝中文）
        const L = emailService.L;
        await emailService.sendEmail({
          to: req.body.email,
          subject: L(lang, '【紅石攀岩】密碼重設連結', '[RedRock] Password reset link', '【RedRock】パスワード再設定リンク'),
          html: `<div style="font-family:sans-serif;max-width:480px;margin:0 auto;padding:24px">
            <h2 style="color:#8B1A1A">${L(lang, '紅石攀岩 RedRock', 'RedRock Climbing Gym', 'RedRock クライミングジム')}</h2>
            <p>${L(lang, `親愛的 ${emailService.esc(doc.data().name)}，`, `Dear ${emailService.esc(doc.data().name)},`, `${emailService.esc(doc.data().name)} 様`)}</p>
            <p>${L(lang, '您申請了密碼重設，請點擊下方按鈕設定新密碼：', 'You requested a password reset. Please click the button below to set a new password:', 'パスワードの再設定が申請されました。下のボタンをクリックして、新しいパスワードを設定してください：')}</p>
            <a href="${resetUrl}" style="display:inline-block;margin:20px 0;padding:12px 28px;background:#8B1A1A;color:#fff;text-decoration:none;border-radius:8px;font-weight:bold">${L(lang, '🔑 重設密碼', '🔑 Reset password', '🔑 パスワードを再設定')}</a>
            <p style="color:#999;font-size:12px">${L(lang, '此連結 24 小時內有效。若非本人操作請忽略此信。', 'This link is valid for 24 hours. If you did not request this, please ignore this email.', 'このリンクの有効期限は24時間です。お心当たりがない場合は、このメールを無視してください。')}</p>
          </div>`,
        });
        }
      }

      res.json({ message: '如此 Email 有對應帳號，重設連結已發送' });
    } catch (err) {
      res.status(500).json({ error: 'SERVER_ERROR', message: err.message });
    }
  }
);

// ── POST /auth/waiver/parent/:token - 家長遠端簽名 ─────────────
router.get('/waiver/parent/:token',
  async (req, res) => {
    try {
      const db = getDb();
      const snapshot = await db.collection(COLLECTIONS.WAIVERS)
        .where('parentSignToken', '==', req.params.token)
        .limit(1)
        .get();

      if (snapshot.empty) {
        return res.status(404).json({ error: 'INVALID_TOKEN', message: '無效的簽名連結' });
      }

      const waiver = snapshot.docs[0].data();

      // 已簽署優先於過期判斷：簽完後再點連結（即使已過 72 小時）都顯示「已完成簽署」而非「已過期/無效」
      if (waiver.parentSignedAt) {
        return res.status(409).json({ error: 'ALREADY_SIGNED', message: '已完成簽署' });
      }

      if (dayjs().isAfter(dayjs(waiver.parentSignTokenExpiry.toDate()))) {
        return res.status(410).json({ error: 'TOKEN_EXPIRED', message: '簽名連結已過期（72小時有效）' });
      }

      // 一併載入該會員的墜落測驗同意書（本人已簽、待家長簽）供同頁簽署
      let fallTest = null;
      const ftSnap = await db.collection('fallTestSignatures')
        .where('memberId', '==', waiver.memberId)
        .select('signedAt', 'contentSnapshot', 'parentRequired', 'guardianSignedAt').get();
      if (!ftSnap.empty) {
        const latest = ftSnap.docs
          .map(d => d.data())
          .sort((a, b) => (b.signedAt?._seconds || b.signedAt?.seconds || 0) - (a.signedAt?._seconds || a.signedAt?.seconds || 0))[0];
        fallTest = {
          content: latest.contentSnapshot || { zh: '', en: '', ja: '' },
          pending: latest.parentRequired === true && !latest.guardianSignedAt,
        };
      }

      // 回傳給前端的 Waiver 頁面資訊
      res.json({
        memberId: waiver.memberId,
        memberName: waiver.memberName,
        parentName: waiver.parentName,
        fallTest,           // { content:{zh,en}, pending } 或 null
        isValid: true,
      });
    } catch (err) {
      res.status(500).json({ error: 'SERVER_ERROR', message: err.message });
    }
  }
);

router.post('/waiver/parent/:token',
  [body('signatureData').notEmpty().withMessage('簽名資料不可為空')],
  validate,
  async (req, res) => {
    try {
      const db = getDb();
      const snapshot = await db.collection(COLLECTIONS.WAIVERS)
        .where('parentSignToken', '==', req.params.token)
        .limit(1)
        .get();

      if (snapshot.empty) return res.status(404).json({ error: 'INVALID_TOKEN' });

      const waiverDoc = snapshot.docs[0];
      const waiver = waiverDoc.data();

      if (waiver.parentSignedAt) {
        return res.status(409).json({ error: 'ALREADY_SIGNED', message: '已完成簽署' });
      }
      if (dayjs().isAfter(dayjs(waiver.parentSignTokenExpiry.toDate()))) {
        return res.status(410).json({ error: 'TOKEN_EXPIRED' });
      }

      // 上傳簽名圖
      const waiverService = require('../services/waiverService');
      const signatureUrl = await waiverService.uploadSignature(
        waiver.memberId,
        'parent',
        req.body.signatureData
      );

      const now = new Date();
      await waiverDoc.ref.update({
        parentSignatureUrl: signatureUrl,
        parentSignedAt: now,
        parentSignedIp: req.ip,
        isComplete: true,
        lockedAt: now,
        // 保留 parentSignToken / expiry：讓已簽後再點 email 連結能顯示「已完成簽署」
        //（重簽由上方 parentSignedAt 擋 409 ALREADY_SIGNED，token 只剩唯讀查詢用途）
      });

      // 同一簽名一併套用到「墜落測驗同意書」（待家長簽的那份）→ 統一一次簽名兩份都完成
      try {
        const ftSnap = await db.collection('fallTestSignatures')
          .where('memberId', '==', waiver.memberId)
          .select('signedAt', 'parentRequired', 'guardianSignedAt').get();
        if (!ftSnap.empty) {
          const target = ftSnap.docs
            .filter(d => d.data().parentRequired === true && !d.data().guardianSignedAt)
            .sort((a, b) => (b.data().signedAt?._seconds || 0) - (a.data().signedAt?._seconds || 0))[0]
            || ftSnap.docs.sort((a, b) => (b.data().signedAt?._seconds || 0) - (a.data().signedAt?._seconds || 0))[0];
          await target.ref.update({
            guardianSignatureData: signatureUrl,
            guardianName: waiver.parentName || null,
            guardianSignedAt: now,
          });
        }
      } catch (e) { console.error('家長簽名套用墜測同意書失敗（waiver 已完成）:', e.message); }

      // 解除會員封鎖
      await memberService.refreshBlockStatus(waiver.memberId);

      // 通知工作人員（非關鍵；函式不存在/寄信失敗都不應讓家長簽署 500）
      try {
        const emailService = require('../services/emailService');
        if (typeof emailService.notifyParentWaiverComplete === 'function') {
          await emailService.notifyParentWaiverComplete(waiver.memberId, waiver.memberName);
        }
      } catch (e) { console.error('家長簽署完成通知失敗（簽署已保存）:', e.message); }

      res.json({ message: '簽名完成，謝謝您！風險安全聲明書與墜落測驗同意書皆已完成。' });
    } catch (err) {
      res.status(500).json({ error: 'SERVER_ERROR', message: err.message });
    }
  }
);

// ── POST /auth/staff/logout-all - 員工「登出其他所有裝置」（2026-12-05）──────────
// 把「自己」帳號所有已發出的登入憑證作廢（含其他電腦／手機的個人登入，以及用此帳號打卡值班的憑證；
// 沿用 forceLogoutAfter 機制，middleware/auth 的 isTokenRevoked 會擋），回傳新 token 讓目前這台繼續登入。
// 需輸入目前密碼（防止拿到登入狀態的人自己換新憑證、同時把本人踢掉）；密碼錯誤沿用員工登入的鎖定規則（連錯 10 次鎖 10 分鐘）。
router.post('/staff/logout-all',
  authenticate,
  [body('currentPassword').notEmpty().withMessage('請輸入目前密碼')],
  validate,
  async (req, res) => {
    try {
      const db = getDb();
      const bcrypt = require('bcryptjs');
      const loginLock = require('../utils/loginLock');
      const ref = db.collection(COLLECTIONS.STAFF).doc(req.staff.id);
      const doc = await ref.get();
      const st = doc.exists ? doc.data() : null;
      if (!st || !st.passwordHash) return res.status(400).json({ error: 'NO_PASSWORD', message: '此帳號沒有設定密碼' });
      const lock = loginLock.checkLocked(st);
      if (lock.locked) return res.status(429).json({ error: 'ACCOUNT_LOCKED', message: `密碼錯誤次數過多，帳號已鎖定，請 ${lock.mins} 分鐘後再試` });
      if (!(await bcrypt.compare(req.body.currentPassword, st.passwordHash))) {
        const r = await loginLock.registerFail(COLLECTIONS.STAFF, doc.id, st);
        if (r.locked) return res.status(429).json({ error: 'ACCOUNT_LOCKED', message: `密碼錯誤次數過多，帳號鎖定 ${r.mins} 分鐘` });
        return res.status(400).json({ error: 'WRONG_PASSWORD', message: `目前密碼不正確（剩餘 ${r.remaining} 次）` });
      }
      await loginLock.clearFail(COLLECTIONS.STAFF, doc.id);
      // 設為「目前這一秒的開頭」：之前簽發的 token（iat 較早）失效；稍後簽的新 token（iat 為本秒）不受影響
      const cut = new Date(Math.floor(Date.now() / 1000) * 1000);
      await ref.update({ forceLogoutAfter: cut, updatedAt: new Date() });
      const token = signToken({ staffId: doc.id, gymId: st.gymId, role: st.role, type: 'staff' });
      res.json({ success: true, message: '已登出其他所有裝置', token });
    } catch (err) { res.status(500).json({ error: 'SERVER_ERROR', message: err.message }); }
  }
);

// ── POST /auth/staff/force-logout-all - 強制登出全部員工/館別電腦（super_admin）──
// 用途：開始裝置認證管制前，作廢所有既有 token（super_admin 本人除外）→
// 員工/站台下次操作即 401 SESSION_REVOKED，重新登入時走裝置綁定驗證。
router.post('/staff/force-logout-all', authenticate, async (req, res) => {
  try {
    if (req.staff?.role !== 'super_admin') {
      return res.status(403).json({ error: 'FORBIDDEN', message: '僅系統管理員可執行' });
    }
    const db = getDb();
    const now = new Date();
    const batch = db.batch();
    let staffCount = 0, stationCount = 0;
    const staffSnap = await db.collection(COLLECTIONS.STAFF).get();
    staffSnap.docs.forEach(d => {
      if (d.data().role === 'super_admin') return; // 系統管理員除外
      batch.update(d.ref, { forceLogoutAfter: now, updatedAt: now });
      staffCount++;
    });
    const stationSnap = await db.collection('stations').get();
    stationSnap.docs.forEach(d => { batch.update(d.ref, { forceLogoutAfter: now, updatedAt: now }); stationCount++; });
    await batch.commit();
    res.json({ success: true, staffCount, stationCount, forceLogoutAfter: now.toISOString() });
  } catch (err) { res.status(500).json({ error: 'SERVER_ERROR', message: err.message }); }
});

// ── POST /auth/device/verify-otp - 新裝置驗證碼自助驗證 ──────────
// 驗證成功後直接核發正式登入token（跟原登入流程同一套token格式）
router.post('/device/verify-otp',
  [body('verificationId').notEmpty(), body('code').notEmpty()],
  validate,
  async (req, res) => {
    try {
      const deviceAuthService = require('../services/deviceAuthService');
      const v = await deviceAuthService.verifyDeviceOtp(req.body.verificationId, req.body.code);
      require('../utils/deviceCookie').setDeviceCookie(res, v.deviceToken); // 驗證成功：cookie 綁定這個已信任的識別碼

      const db = getDb();
      if (v.accountType === 'staff') {
        const staffDoc = await db.collection(COLLECTIONS.STAFF).doc(v.accountId).get();
        if (!staffDoc.exists) return res.status(404).json({ error: 'STAFF_NOT_FOUND' });
        const staff = staffDoc.data();
        await staffDoc.ref.update({ lastLoginAt: new Date() });
        const token = signToken({ staffId: staffDoc.id, gymId: staff.gymId, role: staff.role, type: 'staff' });
        const redirectMap = {
          super_admin: '/staff/dashboard/all', gym_manager: '/staff/dashboard',
          full_time: '/staff/checkin', part_time: '/staff/checkin',
        };
        return res.json({
          token,
          staff: { id: staffDoc.id, name: staff.name, email: staff.email, role: staff.role, gymId: staff.gymId, gymName: staff.gymName },
          redirect: redirectMap[staff.role],
          message: '裝置驗證成功，登入成功',
        });
      }

      if (v.accountType === 'station') {
        const stationDoc = await db.collection('stations').doc(v.accountId).get();
        if (!stationDoc.exists) return res.status(404).json({ error: 'STATION_NOT_FOUND' });
        const station = stationDoc.data();
        await stationDoc.ref.update({ lastLoginAt: new Date() });
        const token = signToken({ stationId: stationDoc.id, gymId: station.gymId, gymName: station.gymName, type: 'station' }, '30d');
        return res.json({
          token,
          station: { id: stationDoc.id, name: station.name, gymId: station.gymId, gymName: station.gymName },
          message: '裝置驗證成功，登入成功',
        });
      }

      res.status(400).json({ error: 'UNKNOWN_ACCOUNT_TYPE' });
    } catch (err) {
      if (err.code) return res.status(400).json(err);
      res.status(500).json({ error: 'SERVER_ERROR', message: err.message });
    }
  }
);

// ── 裝置審核（管理員後台）─────────────────────────────────────────
router.get('/device/pending', authenticate, checkPermission('devices.manage'), async (req, res) => {
  try {
    const db = getDb();
    const snap = await db.collection('deviceVerifications')
      .where('status', '==', 'pending')
      .orderBy('createdAt', 'desc')
      .limit(50).get();
    res.json({ devices: snap.docs.map(d => ({ id: d.id, ...d.data() })) });
  } catch (err) {
    res.status(500).json({ error: 'SERVER_ERROR', message: err.message });
  }
});

router.post('/device/pending/:id/approve', authenticate, checkPermission('devices.manage'), async (req, res) => {
  try {
    const deviceAuthService = require('../services/deviceAuthService');
    await deviceAuthService.approveDeviceVerification(req.params.id, `admin:${req.staff.id}`);
    res.json({ message: '已核准此裝置' });
  } catch (err) {
    if (err.code) return res.status(400).json(err);
    res.status(500).json({ error: 'SERVER_ERROR', message: err.message });
  }
});

// ── GET /auth/device/trusted - 已核准（信任）裝置清單 ─────────────
router.get('/device/trusted', authenticate, checkPermission('devices.manage'), async (req, res) => {
  try {
    const db = getDb();
    const snap = await db.collection('trustedDevices').get();
    const rows = snap.docs.map(d => ({ id: d.id, ...d.data() }));
    // 權威補帳號名稱（staff / stations）
    const staffSnap = await db.collection(COLLECTIONS.STAFF).get();
    const stationSnap = await db.collection('stations').get();
    const staffMap = Object.fromEntries(staffSnap.docs.map(d => [d.id, d.data()]));
    const stationMap = Object.fromEntries(stationSnap.docs.map(d => [d.id, d.data()]));
    const devices = rows.map(r => {
      const acc = r.accountType === 'station' ? stationMap[r.accountId] : staffMap[r.accountId];
      return {
        id: r.id, accountType: r.accountType, accountId: r.accountId,
        accountName: acc ? (acc.name || acc.gymName || r.accountId) : `${r.accountId}（帳號已不存在）`,
        accountRole: acc?.role || null,
        deviceLabel: r.deviceLabel || '',
        approvedBy: r.approvedBy || '',
        approvedAt: r.approvedAt || null,
        lastUsedAt: r.lastUsedAt || null,
      };
    }).sort((a, b) => (a.accountType || '').localeCompare(b.accountType || '') || (a.accountName || '').localeCompare(b.accountName || ''));
    res.json({ devices });
  } catch (err) { res.status(500).json({ error: 'SERVER_ERROR', message: err.message }); }
});

// ── DELETE /auth/device/trusted/:id - 移除信任裝置（該裝置下次登入需重新驗證）──
router.delete('/device/trusted/:id', authenticate, checkPermission('devices.manage'), async (req, res) => {
  try {
    const db = getDb();
    const ref = db.collection('trustedDevices').doc(req.params.id);
    const doc = await ref.get();
    if (!doc.exists) return res.status(404).json({ error: 'NOT_FOUND', message: '找不到此裝置' });
    await ref.delete();
    res.json({ success: true, message: '已移除信任裝置，該裝置下次登入需重新驗證' });
  } catch (err) { res.status(500).json({ error: 'SERVER_ERROR', message: err.message }); }
});

router.post('/device/pending/:id/reject', authenticate, checkPermission('devices.manage'), async (req, res) => {
  try {
    const deviceAuthService = require('../services/deviceAuthService');
    await deviceAuthService.rejectDeviceVerification(req.params.id, `admin:${req.staff.id}`);
    res.json({ message: '已拒絕此裝置' });
  } catch (err) {
    if (err.code) return res.status(400).json(err);
    res.status(500).json({ error: 'SERVER_ERROR', message: err.message });
  }
});


// ── PUT /auth/member/profile - 會員更新個人資料 ─────────────────
router.put('/member/profile',
  authenticateMember,
  [
    body('name').trim().notEmpty().withMessage('姓名不可為空'),
    body('email').optional({ nullable: true }).isEmail().withMessage('Email 格式不正確'),
    body('nickname').optional({ nullable: true }).isLength({ max: 10 }).withMessage('暱稱最多 10 個字'),
  ],
  validate,
  async (req, res) => {
    try {
      if (!req.member) return res.status(403).json({ error: 'FORBIDDEN', message: '僅會員可使用' });
      const db = getDb();
      const { name, email, birthday, gender, emergencyContact, nickname } = req.body;
      const curSnap = await db.collection(COLLECTIONS.MEMBERS).doc(req.member.id).get();
      const cur = curSnap.data() || {};
      const now = new Date();
      const newName = String(name).trim();
      const updates = { name: newName, updatedAt: now };
      const changes = []; // 要留紀錄的異動：姓名、生日、Email（2027-01-01）
      if (newName !== (cur.name || '')) changes.push({ field: 'name', before: cur.name || null, after: newName });

      if (birthday !== undefined) {
        const nb = birthday ? String(birthday).trim() : null;
        if (nb) {
          if (!/^\d{4}-\d{2}-\d{2}$/.test(nb) || !dayjs(nb).isValid()) return res.status(400).json({ error: 'INVALID_BIRTHDAY', message: '生日格式不正確' });
          if (dayjs(nb).isAfter(dayjs(), 'day')) return res.status(400).json({ error: 'INVALID_BIRTHDAY', message: '生日不可晚於今天' });
          if (isUnder4(nb)) return res.status(400).json({ error: 'AGE_UNDER_5', message: '未滿 4 歲無法成為會員' });
        }
        if (nb !== (cur.birthday || null)) {
          changes.push({ field: 'birthday', before: cur.birthday || null, after: nb });
          updates.birthday = nb;
          const a = ageOf(nb);
          updates.isMinor = a !== null && a < 18; // 生日影響未成年判斷（持久化欄位），一併重算
        }
      }

      let emailChanged = false, newEmail = null;
      if (email !== undefined) {
        newEmail = email ? String(email).trim().toLowerCase() : null;
        const curEmail = cur.email ? String(cur.email).trim().toLowerCase() : null;
        if (newEmail !== curEmail) {
          emailChanged = true;
          changes.push({ field: 'email', before: cur.email || null, after: newEmail });
          updates.email = newEmail;
          // Email 改了就要重新驗證：清舊 token、狀態改未驗證（自助註冊者未驗證前會被擋入場，見 getBlockReasons）
          updates.emailVerified = false; updates.emailVerifyToken = null; updates.emailVerifyExpiry = null;
        }
      }
      if (gender !== undefined) updates.gender = gender || null;
      if (emergencyContact !== undefined) updates.emergencyContact = emergencyContact || null;
      if (nickname !== undefined) updates.nickname = nickname ? String(nickname).trim().slice(0, 10) : null;

      await db.collection(COLLECTIONS.MEMBERS).doc(req.member.id).update(updates);
      if (changes.length) {
        const batch = db.batch();
        changes.forEach(c => batch.set(db.collection('memberProfileChangeLogs').doc(), {
          memberId: req.member.id, memberName: cur.name || '', field: c.field, before: c.before, after: c.after,
          by: 'member', at: now, ip: req.ip || null,
        }));
        await batch.commit().catch(e => console.error('[個資異動紀錄] 寫入失敗', e.message));
      }
      let emailSent = false;
      if (emailChanged) {
        if (newEmail) {
          try { const r = await require('../services/emailService').sendEmailVerification(req.member.id, newEmail, newName); emailSent = !!r?.success; }
          catch (e) { console.error('[個人資料] 驗證信寄送失敗', e.message); }
        }
        await memberService.refreshBlockStatus(req.member.id).catch(() => {});
      } else if (updates.birthday !== undefined) {
        await memberService.refreshBlockStatus(req.member.id).catch(() => {});
      }
      const snap = await db.collection(COLLECTIONS.MEMBERS).doc(req.member.id).get();
      // 回傳給本人也不帶密碼雜湊與各種 token／鎖定欄位（原本整份文件直接回傳，含 passwordHash）
      const { passwordHash, emailVerifyToken, emailVerifyExpiry, resetPasswordToken, resetPasswordExpiry, loginFailCount, loginLockedUntil, ...safeMember } = snap.data();
      res.json({ success: true, emailChanged, verificationSent: emailSent, member: { id: snap.id, ...safeMember } });
    } catch (err) { res.status(500).json({ error: 'SERVER_ERROR', message: err.message }); }
  }
);

// ── POST /auth/member/logout-all - 登出所有裝置（2026-12-05）──────────────
// 把此會員所有已發出的登入憑證作廢（含其他手機／瀏覽器；middleware/auth memberTokenRevoked 看 tokensRevokedAt），
// 回傳新 token 讓「目前這台」繼續登入。**需輸入目前密碼**：避免拿到別人登入狀態的人用這支把真正的會員踢掉、
// 同時替自己換到新憑證；密碼錯誤沿用登入的鎖定規則（錯 5 次鎖 15 分鐘）。沒有密碼的帳號（子帳號）不提供。
router.post('/member/logout-all',
  authenticateMember,
  [body('currentPassword').notEmpty().withMessage('請輸入目前密碼')],
  validate,
  async (req, res) => {
    try {
      const bcrypt = require('bcryptjs');
      const db = getDb();
      const member = req.member;
      const doc = await db.collection(COLLECTIONS.MEMBERS).doc(member.id).get();
      const m = doc.exists ? doc.data() : null;
      if (!m || !m.passwordHash) return res.status(400).json({ error: 'NO_PASSWORD', message: '此帳號尚未設定密碼，請先使用「忘記密碼」設定' });
      const now = new Date();
      if (m.loginLockedUntil) {
        const lu = m.loginLockedUntil.toDate?.() || new Date(m.loginLockedUntil._seconds * 1000);
        if (lu > now) return res.status(429).json({ error: 'ACCOUNT_LOCKED', message: `錯誤次數過多，請 ${Math.ceil((lu - now) / 60000)} 分鐘後再試` });
      }
      if (!(await bcrypt.compare(req.body.currentPassword, m.passwordHash))) {
        const failCount = (m.loginFailCount || 0) + 1;
        const upd = { loginFailCount: failCount };
        if (failCount >= 5) upd.loginLockedUntil = new Date(now.getTime() + 15 * 60000);
        await doc.ref.update(upd);
        return res.status(400).json({ error: 'WRONG_PASSWORD', message: '目前密碼不正確' });
      }
      await doc.ref.update({ loginFailCount: 0, loginLockedUntil: null, tokensRevokedAt: now, updatedAt: now });
      res.json({ success: true, message: '已登出所有其他裝置', token: signToken({ memberId: member.id, type: 'member' }, '30d') });
    } catch (err) { res.status(500).json({ error: 'SERVER_ERROR', message: err.message }); }
  }
);

// ── PUT /auth/member/password - 會員登入後修改密碼 ───────────────
// ── PUT /auth/member/lang：會員存「介面語言偏好」（zh／en／ja）──
// 會員在 App 切換語言時前端呼叫；系統寄 Email 等通知時依此偏好選語言（沒有偏好＝中文）。
// 子帳號（isChildAccount）寄信會用家長的信箱，語言以家長帳號的偏好為準，所以不需要為子帳號另外存。
router.put('/member/lang', authenticateMember, async (req, res) => {
  try {
    const lang = req.body && req.body.lang;
    if (!['zh', 'en', 'ja'].includes(lang)) return res.status(400).json({ error: 'INVALID_LANG', message: 'lang 須為 zh、en 或 ja' });
    await getDb().collection('members').doc(req.member.id).update({ preferredLang: lang, preferredLangAt: new Date() });
    res.json({ success: true, lang });
  } catch (err) { res.status(500).json({ error: 'SERVER_ERROR', message: err.message }); }
});

router.put('/member/password',
  authenticateMember,
  [
    body('currentPassword').notEmpty().withMessage('請輸入目前密碼'),
    body('newPassword').isLength({ min: 8 }).withMessage('新密碼至少 8 碼'),
  ],
  validate,
  async (req, res) => {
    try {
      if (!req.member) return res.status(403).json({ error: 'FORBIDDEN', message: '僅會員可使用' });
      const db = getDb();
      const bcrypt = require('bcryptjs');
      const { currentPassword, newPassword } = req.body;
      const member = req.member;
      if (!member.passwordHash) {
        return res.status(400).json({ error: 'NO_PASSWORD', message: '此帳號尚未設定密碼，請用「忘記密碼」設定' });
      }
      // 沿用登入的鎖定機制（5 次 / 15 分鐘），避免拿到登入狀態的人暴力猜目前密碼
      const now = new Date();
      if (member.loginLockedUntil) {
        const lu = member.loginLockedUntil.toDate?.() || new Date(member.loginLockedUntil._seconds * 1000);
        if (lu > now) {
          return res.status(429).json({ error: 'ACCOUNT_LOCKED', message: `錯誤次數過多，請 ${Math.ceil((lu - now) / 60000)} 分鐘後再試` });
        }
      }
      const ref = db.collection(COLLECTIONS.MEMBERS).doc(member.id);
      if (!(await bcrypt.compare(currentPassword, member.passwordHash))) {
        const failCount = (member.loginFailCount || 0) + 1;
        const upd = { loginFailCount: failCount };
        if (failCount >= 5) upd.loginLockedUntil = new Date(now.getTime() + 15 * 60000);
        await ref.update(upd);
        return res.status(400).json({ error: 'WRONG_PASSWORD', message: '目前密碼不正確' });
      }
      if (await bcrypt.compare(newPassword, member.passwordHash)) {
        return res.status(400).json({ error: 'SAME_PASSWORD', message: '新密碼不可與目前密碼相同' });
      }
      await ref.update({
        passwordHash: await bcrypt.hash(newPassword, 10),
        loginFailCount: 0,
        loginLockedUntil: null,
        resetPasswordToken: null,
        resetPasswordExpiry: null,
        passwordChangedAt: new Date(),
        updatedAt: new Date(),
      });
      // 改密碼後舊 token 全部失效（middleware/auth memberTokenRevoked）；本次回傳新 token 讓目前這台裝置繼續登入
      res.json({ success: true, message: '密碼已更新', token: signToken({ memberId: member.id, type: 'member' }, '30d') });
    } catch (err) { res.status(500).json({ error: 'SERVER_ERROR', message: err.message }); }
  }
);

// ── POST /auth/member/reset-password ───────────────────────────
router.post('/member/reset-password',
  [
    body('token').notEmpty().withMessage('缺少 token'),
    body('newPassword').isLength({ min: 8 }).withMessage('密碼至少 8 碼'),
  ],
  validate,
  async (req, res) => {
    try {
      const db = getDb();
      const { token, newPassword } = req.body;
      const snap = await db.collection(COLLECTIONS.MEMBERS).where('resetPasswordToken', '==', token).limit(1).get();
      if (snap.empty) return res.status(400).json({ error: 'INVALID_TOKEN', message: '連結無效或已過期' });
      const doc = snap.docs[0];
      const member = doc.data();
      // 子會員不能有密碼（只能由家長代為操作）；token 若記在子帳號上一律拒絕，避免替子帳號寫入密碼（2026-12-01 陳子羽案）
      if (member.isChildAccount === true) return res.status(400).json({ error: 'INVALID_TOKEN', message: '連結無效，請重新申請密碼重設' });
      if (member.resetPasswordExpiry?.toDate?.() < new Date() ||
          new Date(member.resetPasswordExpiry?._seconds * 1000) < new Date()) {
        return res.status(400).json({ error: 'TOKEN_EXPIRED', message: '連結已過期，請重新申請' });
      }
      const bcrypt = require('bcryptjs');
      const passwordHash = await bcrypt.hash(newPassword, 10);
      await db.collection(COLLECTIONS.MEMBERS).doc(doc.id).update({
        passwordHash,
        resetPasswordToken: null,
        resetPasswordExpiry: null,
        passwordChangedAt: new Date(),   // 舊 token 失效
        updatedAt: new Date(),
      });
      res.json({ success: true, message: '密碼已重設，請重新登入' });
    } catch (err) { res.status(500).json({ error: 'SERVER_ERROR', message: err.message }); }
  }
);

module.exports = router;
