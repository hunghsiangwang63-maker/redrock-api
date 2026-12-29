const { taiwanToday } = require('../utils/taiwanDate');
const express = require('express');
const router = express.Router();
const { authenticate } = require('../middleware/auth');
const { getDb, COLLECTIONS } = require('../config/firebase');
const dayjs = require('dayjs');
const { REGISTRATION_LIST_FIELDS: COMP_REG_FIELDS } = require('../services/competitionService');

// 日期補星期幾（體驗課程日期在通知／近7天報名列表帶星期幾，方便不用另外查日曆；
// 格式對齊前端既有慣例，如 PendingTasksPage.jsx 排班區塊 `MM/DD（週X）`）
const WEEKDAY_ZH = ['日', '一', '二', '三', '四', '五', '六'];
const dateWithWeekday = (dateStr) => {
  if (!dateStr) return dateStr;
  const wd = WEEKDAY_ZH[dayjs(dateStr).day()];
  return wd ? `${dateStr}（週${wd}）` : dateStr;
};

// 個人帳號（兼職／正職，未打卡值班）待辦頁權限收斂（2026-08-08 拍板，同日再擴及正職）：
// 只看「今日提醒／預約」+ 我的近7日班表，墜落測驗待安排／需審核／待收款／近7天報名動態一律不回傳（非僅前端隱藏，後端直接不給資料）。
// 值班中（operator）與管理員（super_admin/gym_manager）不受此限——仍走既有 COUNTER_PERMS / 管理權限。
const REMIND_TYPES = ['rental_pickup', 'rental_return', 'experience', 'member_inquiry'];
// 器材租借的借出日／歸還日（待辦「今日提醒／預約」的取件、歸還兩種提醒都寫完整期間；月租置物櫃為起租／到期）
const rentalPeriodText = (r) => {
  const md = (d) => (d ? String(d).slice(5).replace('-', '/') : '—');   // YYYY-MM-DD → MM/DD（待辦列桌機版單行省略顯示，縮短避免日期被截掉）
  return r.rentalType === 'monthly' ? `起租 ${md(r.pickupDate)} ～ 到期 ${md(r.returnDate)}` : `借出 ${md(r.pickupDate)} ～ 歸還 ${md(r.returnDate)}`;
};
const isRestrictedPersonalStaff = (staff) => staff?.type === 'staff' && ['part_time', 'full_time'].includes(staff?.role);

// ── GET /pending-tasks - 彙整所有待處理事項 ──────────────────────────
// 體驗課程預約段落回傳給前端的欄位（.select() 投影，排除簽名圖大欄位）
const EXP_TASK_FIELDS = ['id', 'coachId', 'coachName', 'participants', 'contactName', 'contactPhone',
  'contactEmail', 'bookingDate', 'bookingTime', 'courseType', 'numParticipants', 'totalFee', 'gymId',
  'bankName', 'bankLastFive', 'paymentDate', 'facebookName', 'notes',
  'status', 'ticketsIssued', 'createdAt', 'kind', 'courseName'];

router.get('/', authenticate, async (req, res) => {
  try {
    const db = getDb();
    const gymId = req.staff.role === 'super_admin' ? req.query.gymId : req.staff.gymId;
    const today = taiwanToday();
    const sevenDaysAgo = new Date(Date.now() - 7*86400000);
    const withGym = (query) => gymId ? query.where('gymId', '==', gymId) : query;
    // ⚠️ 2026-09-26 查獲：StaffLayout.jsx 的待辦數量徽章每 3 分鐘輪詢一次（見該檔註解），
    // 每個開著的員工分頁都在跑，但畫面只用到 `total`（＝tasks.length，不含 registrations）。
    // 下方「近7天報名」四條查詢（course/comp/exp/team）純粹是給待辦頁本身的「近7天報名」動態
    // 資訊卡用，跟 badge 完全無關（原本的中文註解也寫「資訊性，不計入待辦 badge」）——但輪詢
    // 呼叫的是完整版端點，這四條查詢照樣白白執行、白白計費。加 `countOnly` 參數讓徽章輪詢跳過
    // 這四條查詢（連 fire 都不 fire，不是收到結果後才丟棄），待辦頁本身的呼叫不受影響。
    const countOnly = req.query.countOnly === '1' || req.query.countOnly === 'true';

    const tasks = [];

    // ── 一次性平行發出全部互相獨立的 Firestore 查詢 ──────────────────────
    // 原本這 15+ 條查詢逐一 await（每條等前一條回來才發下一條），是待辦頁「重新整理」
    // 偏慢的主因（單條查詢本身不慢，疊加起來才慢）；改成全部立刻發出、平行等待，
    // 總耗時由「最慢的一條」決定，而非全部加總。下方每個 try/catch 區塊的業務邏輯
    // （欄位篩選/組 task/錯誤處理）完全不動，只是把「發查詢」跟「處理結果」拆開成
    // 兩個階段——查詢在最上面就先發出去，處理仍照原本的先後順序進行（部分區塊如
    // transferRefIds／ctLabelMap 的計算順序需要維持，才不會被後面依賴它們的區塊
    // 讀到還沒算好的值；這裡「處理順序」跟原本完全一樣，只有「查詢起跑時間」提前）。
    const ORDER_COLL = { course:'courseEnrollments', experience:'experienceBookings', competition:'competitionRegistrations', rental:'equipmentRentals', team_member:'teamApplications' };
    const ctDocPromise = db.collection('systemSettings').doc('experienceCourses').get();
    const trSnapPromise = db.collection('transferRecords').where('status', '==', 'pending').get();
    const rentalPendingPromise = withGym(db.collection('equipmentRentals').where('status', '==', 'pending')).get();
    const courseAdjPromise = db.collection('courseAdjustmentRequests').where('status', '==', 'pending').get();
    const passReqPromise = db.collection('passRequests').where('status', '==', 'pending').get();
    const compPaymentPromise = db.collection('competitionRegistrations')
      .where('paymentStatus', '==', 'pending').where('status', '==', 'confirmed').select(...COMP_REG_FIELDS).get();
    const compRefundPromise = db.collection('competitionRegistrations').where('refundRequested', '==', true).select(...COMP_REG_FIELDS).get();
    const teamPendingPromise = db.collection('teamMembers').where('status', '==', 'pending').get();
    const rentalPickupPromise = withGym(db.collection('equipmentRentals').where('status', '==', 'confirmed')).get();
    const rentalReturnPromise = withGym(db.collection('equipmentRentals').where('status', '==', 'active')).get();
    const expTaskPromise = withGym(db.collection('experienceBookings')).select(...EXP_TASK_FIELDS).get();
    const transferConfirmPromise = withGym(db.collection('transferRecords').where('status', '==', 'pending')).get();
    const ticketApprovalPromise = withGym(db.collection('singleEntryTickets').where('status', '==', 'pending_approval')).get();
    const paymentRefundPromise = withGym(db.collection('payments').where('needsRefund', '==', true)).get();
    const fallTestPromise = withGym(db.collection('fallTestBookings').where('status', '==', 'pending')).get();
    const installmentPromise = db.collection('installmentPlans').where('status', 'in', ['active', 'overdue']).get();
    const inquiryPromise = withGym(db.collection('memberInquiries').where('status', '==', 'pending')).get();
    // countOnly（badge 輪詢）時完全不 fire 這四條查詢——不是拿到結果不處理，是根本不發出去。
    const courseRegPromise = countOnly ? null : db.collection('courseRegistrations').where('createdAt', '>=', sevenDaysAgo)
      .select('status', 'gymId', 'memberName', 'courseName', 'sessionCount', 'createdAt', 'courseId').get();
    const compRegPromise = countOnly ? null : db.collection('competitionRegistrations').where('registeredAt', '>=', sevenDaysAgo)
      .select('status', 'memberName', 'competitionName', 'divisionName', 'registeredAt', 'competitionId').get();
    const expRegPromise = countOnly ? null : db.collection('experienceBookings').where('createdAt', '>=', sevenDaysAgo)
      .select('gymId', 'participants', 'contactName', 'courseName', 'courseType', 'bookingDate', 'numParticipants', 'createdAt').get();
    const teamRegPromise = countOnly ? null : db.collection('teamApplications').where('createdAt', '>=', sevenDaysAgo)
      .select('status', 'memberName', 'year', 'primaryGym', 'createdAt').get();

    // 體驗課程類型標籤對照（供下方通知/待辦顯示用；避免原本 record.courseType/b.courseType
    // 直接顯示原始 id（如 'general'）——courseType 目前只剩 general，但保留通用查表寫法。
    let ctLabelMap = {};
    try {
      const ctDoc = await ctDocPromise;
      const ctList = (ctDoc.exists ? ctDoc.data().courseTypes : null) || require('../services/experienceService').defaultSettings().courseTypes;
      ctLabelMap = Object.fromEntries((ctList || []).map(c => [c.id, c.label]));
    } catch (e) {}

    // 轉帳確認單一來源：凡有「待確認 transferRecords」的訂單，一律由轉帳確認段處理，
    // 其各自待辦任務(租借/比賽/體驗…)以 refId 排除，避免雙列。
    const transferRefIds = new Set();
    try {
      const trSnap = await trSnapPromise;
      trSnap.forEach(d => { const r = d.data(); if (r.refId) transferRefIds.add(r.refId); });
    } catch(e) {}

    // 1. 器材租借 - 待確認
    try {
      const snap = await rentalPendingPromise;
      snap.forEach(d => {
        const r = d.data();
        if (transferRefIds.has(d.id)) return; // 已有轉帳待確認 → 走轉帳確認段
        tasks.push({
          id: `rental_${d.id}`, type: 'rental', targetId: d.id,
          title: `器材租借申請`,
          desc: `${r.memberName} — ${r.items?.map(i=>`${i.name}×${i.quantity}`).join('、')} (${r.rentalType==='weekend'?'週末':'七天'})${r.feePaidOnline ? `｜租借費用已線上付款，尚需收取押金 NT$${r.totalDeposit}` : ''}${r.crashPadOverStock ? ' ⚠ 抱石墊超過常態數量，需調度' : ''}`,
          date: r.createdAt?._seconds ? new Date(r.createdAt._seconds*1000).toISOString().slice(0,10) : today,
          createdAt: r.createdAt?._seconds || 0,
          gymId: r.gymId, memberName: r.memberName,
          link: '/staff/rentals',
          record: { id: d.id, ...r },
        });
      });
    } catch(e) {}

    // 2. 課程退費/暫停申請
    try {
      const snap = await courseAdjPromise;
      snap.forEach(d => {
        const r = d.data();
        if (gymId && r.gymId && r.gymId !== gymId) return;
        tasks.push({
          id: `courseAdj_${d.id}`, type: 'course_adjustment', targetId: d.id,
          title: r.type === 'refund' ? '課程退費申請' : '課程暫停申請',
          desc: `${r.memberName} — ${r.courseName || ''}`,
          date: r.createdAt?._seconds ? new Date(r.createdAt._seconds*1000).toISOString().slice(0,10) : today,
          createdAt: r.createdAt?._seconds || 0,
          gymId: r.gymId, memberName: r.memberName,
          link: '/staff/pending-tasks',   // 審核走本頁「審核」鈕開 CourseAdjustmentReviewModal，此連結僅比照 pass_adjustment 停留原頁（無「票券頁 courseRequests」分頁，舊連結為死連結）
          record: (({ proofFiles, ...rest }) => ({ id: d.id, ...rest, proofCount: Array.isArray(proofFiles) ? proofFiles.length : 0, proofNames: Array.isArray(proofFiles) ? proofFiles.map(f => f.name) : [] }))(r), // 證明檔本體另由 GET /course-adjustments/requests/:id/proof 取
        });
      });
    } catch(e) {}

    // 3. 票券展延/退費申請
    try {
      const snap = await passReqPromise;
      snap.forEach(d => {
        const r = d.data();
        if (gymId && r.gymId && r.gymId !== gymId) return;
        tasks.push({
          id: `passAdj_${d.id}`, type: 'pass_adjustment', targetId: d.id,
          title: r.type === 'extension' ? '定期票展延申請'
               : r.type === 'refund' ? '定期票退費申請'
               : r.type === 'transfer' ? '票券轉讓申請'
               : r.type === 'course_practice_deferral' ? '課程練習期遞延申請' : '票券調整申請',
          desc: `${r.memberName} — ${r.reasonLabel || r.reason || ''}`,
          date: r.createdAt?._seconds ? new Date(r.createdAt._seconds*1000).toISOString().slice(0,10) : today,
          createdAt: r.createdAt?._seconds || 0,
          gymId: r.gymId, memberName: r.memberName,
          link: '/staff/pending-tasks',
          record: { id: d.id, ...r },
        });
      });
    } catch(e) {}

    // 4. 比賽報名待收款
    // ⚠️ record:{...r} 整份丟給前端 CompetitionActionModal 使用，需要的欄位比純顯示查詢多——
    // 沿用 competitionService.REGISTRATION_LIST_FIELDS（同一份已排除簽名圖的權威清單，見該檔註解）
    // 而非另建一份，避免兩處欄位清單各自維護、日後漏同步。
    try {
      const snap = await compPaymentPromise;
      snap.forEach(d => {
        const r = d.data();
        if (transferRefIds.has(d.id)) return; // 已有轉帳待確認 → 走轉帳確認段
        tasks.push({
          id: `compReg_${d.id}`, type: 'competition_payment', targetId: d.id,
          title: '比賽報名待收款',
          desc: `${r.memberName} — ${r.competitionName || ''} NT$${r.registrationFee || ''}${(r.paymentMethod === 'transfer' && r.bankLastFive) ? `（末五碼 ${r.bankLastFive}）` : ''}`,
          date: r.registeredAt?._seconds ? new Date(r.registeredAt._seconds*1000).toISOString().slice(0,10) : today,
          createdAt: r.registeredAt?._seconds || 0,
          gymId: null, memberName: r.memberName,
          link: '/staff/competitions',
          record: { id: d.id, ...r },
        });
      });
    } catch(e) {}

    // 線上付款需退款：付款成功但業務已無法完成（如補租重複付款）。員工按「線上退款」或「已手動退款」後消失
    try {
      const snap = await paymentRefundPromise;
      const { supportsAutoRefund } = require('../services/paymentService');
      snap.forEach(d => {
        const p = d.data();
        if (p.status !== 'paid') return;
        const ts = p.paidAt?.toMillis ? p.paidAt.toMillis() / 1000 : (p.paidAt?._seconds || 0);
        tasks.push({
          id: `payRefund_${d.id}`, type: 'payment_refund', targetId: d.id,
          title: '線上付款需退款',
          desc: `${p.memberName || ''} — NT$${p.amount}（${p.provider}）· ${p.orderType === 'rental_addon' ? '補租器材重複付款' : ({ rental_cancelled: '租借已取消（租金已線上付款）', experience_cancelled: '體驗預約已取消', checkin_cancelled: '入場已取消（補租款已線上付款，尚未退）' }[p.businessError] || p.businessError || '付款後無法完成')}`,
          date: ts ? new Date(ts * 1000).toISOString().slice(0, 10) : today, createdAt: ts,
          gymId: p.gymId || null, memberName: p.memberName,
          link: '/staff/pending',
          record: { id: d.id, amount: p.amount, provider: p.provider, orderType: p.orderType, businessError: p.businessError || null, memberName: p.memberName || '', autoRefund: supportsAutoRefund(p.provider) },
        });
      });
    } catch(e) { console.error('[待辦] 線上付款需退款載入失敗', e.message); }

    // 比賽退費待處理（會員取消報名且已收過款 → 需人工匯退款；員工按「退費已處理」後消失）
    try {
      const snap = await compRefundPromise;
      snap.forEach(d => {
        const r = d.data();
        if (r.status !== 'cancelled' || r.paymentStatus !== 'confirmed') return; // 未收款取消不需退；已退費(refunded)自然排除
        tasks.push({
          id: `compRefund_${d.id}`, type: 'competition_refund', targetId: d.id,
          title: '比賽退費待處理',
          desc: `${r.memberName} — ${r.competitionName || ''}（已收 NT$${r.paidAmount || r.registrationFee || ''}；${r.refundViaOnline ? '線上付款，處理時原路退回' : `退費帳號 ${r.refundBankCode || ''}-${r.refundAccount || ''}`}）`,
          date: r.cancelledAt?._seconds ? new Date(r.cancelledAt._seconds*1000).toISOString().slice(0,10) : today,
          createdAt: r.cancelledAt?._seconds || 0,
          gymId: null, memberName: r.memberName,
          link: '/staff/competitions',
          record: { id: d.id, ...r },
        });
      });
    } catch(e) {}

    // 5. 攀岩隊申請待確認
    try {
      const snap = await teamPendingPromise;
      snap.forEach(d => {
        const r = d.data();
        if (transferRefIds.has(d.id)) return; // 已有轉帳待確認 → 走轉帳確認段
        tasks.push({
          id: `team_${d.id}`, type: 'team_member', targetId: d.id,
          title: '攀岩隊入隊申請',
          desc: `${r.memberName} — NT$${r.paymentAmount || ''} 待確認付款`,
          date: r.appliedAt?._seconds ? new Date(r.appliedAt._seconds*1000).toISOString().slice(0,10) : today,
          createdAt: r.appliedAt?._seconds || 0,
          gymId: null, memberName: r.memberName,
          link: '/staff/vip',
        });
      });
    } catch(e) {}

    // 6. 器材租借今日取件/今日歸還
    try {
      const snap2 = await rentalPickupPromise;
      snap2.forEach(d => {
        const r = d.data();
        // 從訂單確認起一直顯示到取件日（含當日）
        if (r.pickupDate && r.pickupDate >= today) {
          tasks.push({
            id: `rental_pickup_${d.id}`, type: 'rental_pickup', targetId: d.id,
            title: r.pickupDate === today ? '器材今日取件' : '器材待取件',
            desc: `${r.memberName} — ${r.items?.map(i=>`${i.name}×${i.quantity}`).join('、')} · ${rentalPeriodText(r)}${r.crashPadOverStock ? ' ⚠ 抱石墊需調度' : ''}`,
            date: r.pickupDate, createdAt: Date.now()/1000,
            gymId: r.gymId, memberName: r.memberName,
            link: '/staff/rentals',
          });
        }
      });
    } catch(e) {}

    try {
      const snap3 = await rentalReturnPromise;
      snap3.forEach(d => {
        const r = d.data();
        // 從取件後一直顯示到歸還日（含當日）；歸還日已過仍未歸還（status 仍為 active）＝逾期，持續顯示直到確認歸還（2026-11-17 起）
        if (r.returnDate) {
          const overdue = r.returnDate < today;
          const overdueDays = overdue ? Math.max(1, Math.round((new Date(today) - new Date(r.returnDate)) / 86400000)) : 0;
          tasks.push({
            id: `rental_return_${d.id}`, type: 'rental_return', targetId: d.id,
            overdue, overdueDays,
            title: overdue ? `器材逾期未歸還（逾期 ${overdueDays} 天）` : (r.returnDate === today ? '器材今日歸還' : '器材待歸還'),
            desc: `${r.memberName} — ${r.items?.map(i=>`${i.name}×${i.quantity}`).join('、')} · ${rentalPeriodText(r)}`,
            date: r.returnDate, createdAt: Date.now()/1000,
            gymId: r.gymId, memberName: r.memberName,
            link: '/staff/rentals',
            record: { id: d.id, ...r },
          });
        }
      });
    } catch(e) {}

    // 7. 體驗課程預約：待確認 + 已確認，從預約起一直顯示到體驗日（含當日）
    // ⚠️ .select()——試上分支的體驗預約內嵌 consentSignatureUrl/guardianSignatureUrl；此查詢無狀態
    // 篩選、僅選填 gymId，是待辦頁「體驗課程」分段最寬的一條查詢。欄位清單對照
    // components/review/ExperienceDetailModal.jsx 實際讀取的 record.* 逐一枚舉（courseTypeName 為
    // 伺服器端算好另外附加，非原始欄位，不用投影；EXP_TASK_FIELDS 常數見檔案頂部）。
    try {
      const snap = await expTaskPromise;
      snap.forEach(d => {
        const r = d.data();
        if (transferRefIds.has(d.id)) return; // 已有轉帳待確認 → 走轉帳確認段，避免雙列
        if (!['pending', 'confirmed'].includes(r.status)) return; // 只顯示待確認/已確認
        if (r.bookingDate && r.bookingDate < today) return;        // 過了體驗日不再顯示
        const confirmed = r.status === 'confirmed';
        const ticketsIssued = r.ticketsIssued || 0;
        const isTrial = r.kind === 'trial';
        // 單一參加者且與聯絡人不同（家長代子女/他人報名）→ 顯示真正參加者名，避免只看到代訂的聯絡人名字
        const singleParticipant = (r.participants || []).length === 1 ? r.participants[0]?.name : null;
        const displayName = singleParticipant && singleParticipant !== r.contactName
          ? `${singleParticipant}（${r.contactName}代訂）` : r.contactName;
        // 課程試上（kind:'trial'）走既有課程/場次報名，非新建體驗課程——標題/內文/課程類型都要能跟一般體驗課程區分開，
        // 否則待辦頁只看得到「NT$1183」這種跟一般體驗定價（975起）對不上的金額，看不出這是哪一堂課的試上。
        const title = isTrial
          ? (confirmed ? (ticketsIssued > 0 ? '課程試上（已確認）（已發放入場券）' : '課程試上（已確認）') : '課程試上申請')
          : (confirmed ? (ticketsIssued > 0 ? '體驗預約（已確認）（已發放入場券）' : '體驗預約（已確認）') : '體驗課程預約申請');
        tasks.push({
          id: `exp_${d.id}`, type: 'experience', targetId: d.id,
          title,
          desc: `${displayName} — ${isTrial && r.courseName ? `${r.courseName}・` : ''}${dateWithWeekday(r.bookingDate)} ${r.bookingTime || ''} · ${r.numParticipants}人 NT$${r.totalFee}`,
          date: r.bookingDate || (r.createdAt?._seconds ? new Date(r.createdAt._seconds*1000).toISOString().slice(0,10) : today),
          bookingTime: r.bookingTime || '', // 供前端「今日提醒／預約」依時間排序用
          createdAt: r.createdAt?._seconds || 0,
          gymId: r.gymId, memberName: displayName,
          confirmed, ticketsIssued,
          link: '/staff/experience',
          record: { id: d.id, ...r, courseTypeName: isTrial ? '課程試上' : (ctLabelMap[r.courseType] || '體驗課程') },
        });
      });
    } catch(e) {}

    // 排序：同一天內最新在前
    tasks.sort((a, b) => b.createdAt - a.createdAt);

    // 8+9. 轉帳待確認統一改由 transferRecords 處理（見下方 9b）；
    //      舊的 courseEnrollments(transfer_payment) / experienceBookings(experience_transfer) 區塊已移除。

    // 9b. 轉帳待確認（transferRecords：截圖或填末五碼皆可，單一來源）
    //     連動訂單已取消（駁回/取消/退費）者不列入待收款——避免作廢報名的轉帳單殘留在待辦。
    try {
      const snap = await transferConfirmPromise;
      // 原本這裡是 for...of 迴圈內逐筆 await 查訂單文件（N+1：pending 轉帳單有幾筆就發幾次
      // 序列查詢），是待辦頁偏慢的另一主因。改兩階段：先蒐集需要查的訂單文件參照，用
      // db.getAll() 一次批次取回，再照原本邏輯逐筆處理（處理邏輯本身完全不動）。
      const orderRefs = [];
      const orderRefIndexByTrId = new Map();
      snap.docs.forEach(d => {
        const t = d.data();
        if (t.orderType && t.refId && ORDER_COLL[t.orderType]) {
          orderRefIndexByTrId.set(d.id, orderRefs.length);
          orderRefs.push(db.collection(ORDER_COLL[t.orderType]).doc(t.refId));
        }
      });
      let orderDocsResult = [];
      if (orderRefs.length) {
        try { orderDocsResult = await db.getAll(...orderRefs); } catch (e) { orderDocsResult = []; }
      }
      for (const d of snap.docs) {
        const t = d.data();
        let orderDoc = null;
        const idx = orderRefIndexByTrId.get(d.id);
        if (idx != null) {
          const docSnap = orderDocsResult[idx];
          orderDoc = (docSnap && docSnap.exists) ? docSnap.data() : null;
          if (orderDoc && (orderDoc.status === 'cancelled' || orderDoc.paymentStatus === 'refunded')) continue; // 訂單已取消/退費 → 跳過
        }
        const isCash = t.paymentMethod === 'cash';
        // transferRecords.memberName 因防偽造安全機制固定是登入會員本人（付款人／家長）——
        // 家長代子女報名時實際報名對象是子女，顯示應以訂單文件（orderDoc）自己的 memberName 為準
        // （courseEnrollments/competitionRegistrations/equipmentRentals/teamApplications 皆已改為優先存報名對象本人姓名）。
        const displayMemberName = orderDoc?.memberName || t.memberName;
        // 比賽報名有申請友館優惠 → 直接帶出選了哪個友館，待辦列表/確認彈窗都能一眼看到，不用另外點進報名詳情
        const partnerGym = (t.orderType === 'competition' && orderDoc?.isPartnerGymDiscount) ? (orderDoc.partnerGym || '友館') : null;
        const partnerGymPending = partnerGym ? !!orderDoc.partnerGymPending : false;
        // 會員自己填寫的備註——各訂單型別欄位名不同，非 transferRecords 本身的欄位，須從 orderDoc 取：
        // course→enrollNote/healthNote/referralSource（合併顯示）、experience→notes、competition→memberNote、
        // rental/team_member 目前無會員自填備註欄位。
        let memberWrittenNote = null;
        // 課程費用計算過程（原價／續報或隊員折扣擇優結果）——供確認收款彈窗顯示，讓管理員看得到
        // 「8,400 × 90%（續報優惠）＝ 7,560」這類算式，不用自己回頭核對規則（2026-09-06）。
        let courseFeeCalc = null;
        if (orderDoc) {
          if (t.orderType === 'course') {
            memberWrittenNote = [
              orderDoc.enrollNote ? `備註：${orderDoc.enrollNote}` : null,
              orderDoc.healthNote ? `健康備註：${orderDoc.healthNote}` : null,
              orderDoc.referralSource ? `如何得知：${orderDoc.referralSource}` : null,
            ].filter(Boolean).join('｜') || null;
            if (orderDoc.feeCalcNote || orderDoc.originalFee != null) {
              courseFeeCalc = {
                baseFee: orderDoc.originalFee ?? null,
                fee: orderDoc.enrollmentFee ?? null,
                note: orderDoc.feeCalcNote || null,
              };
            }
          } else if (t.orderType === 'experience') {
            memberWrittenNote = orderDoc.notes || null;
          } else if (t.orderType === 'competition') {
            memberWrittenNote = orderDoc.memberNote || null;
          }
        }
        tasks.push({
          id: `transfer_${d.id}`, type: 'transfer_confirm', targetId: d.id,
          title: isCash ? '現金待收款' : '轉帳待確認收款',
          method: t.paymentMethod || 'transfer',   // cash→值班確認；transfer→管理員確認
          desc: `${displayMemberName || ''} — ${t.orderName || t.courseName || ''}${t.bankLastFive ? `（末五碼 ${t.bankLastFive}）` : ''}`,
          date: t.paymentDate || (t.createdAt?._seconds ? new Date(t.createdAt._seconds*1000).toISOString().slice(0,10) : today),
          createdAt: t.createdAt?._seconds || 0,
          gymId: t.gymId, memberName: displayMemberName, amount: t.amount,
          partnerGym, partnerGymPending,
          link: '/staff/pending-tasks',
          record: { id: d.id, ...t, memberName: displayMemberName, payerName: t.memberName, partnerGym, partnerGymPending, notes: memberWrittenNote, courseFeeCalc },
        });
      }
    } catch(e) { console.error('transfer_confirm tasks error:', e.message); }

    // 10. 單次入場券待審核（票券審核）——同一批次（batchId，一次發放多張）合併成一筆待辦，
    // 避免一次發 12 張灌爆待辦清單；批次以 batchId 當 targetId，前端據此走批次審核/拒絕端點。
    try {
      const snap = await ticketApprovalPromise;
      const singles = [];
      const batches = new Map();
      snap.forEach(d => {
        const t = { id: d.id, ...d.data() };
        if (t.batchId) {
          if (!batches.has(t.batchId)) batches.set(t.batchId, []);
          batches.get(t.batchId).push(t);
        } else {
          singles.push(t);
        }
      });
      singles.forEach(t => {
        tasks.push({
          id: `ticket_${t.id}`, type: 'ticket_approval', targetId: t.id,
          title: '單次入場券待審核',
          desc: `${t.memberName || ''}${t.soldByStaffName ? `（${t.soldByStaffName} 發放）` : ''}`,
          date: t.issuedAt?._seconds ? new Date(t.issuedAt._seconds*1000).toISOString().slice(0,10) : today,
          createdAt: t.createdAt?._seconds || t.issuedAt?._seconds || 0,
          gymId: t.gymId, memberName: t.memberName,
          link: '/staff/passes?tab=tickets',
          record: { ...t, id: t.id },
        });
      });
      batches.forEach((list, batchId) => {
        const first = list[0];
        tasks.push({
          id: `ticket_batch_${batchId}`, type: 'ticket_approval', targetId: batchId,
          title: `單次入場券待審核（×${list.length}）`,
          desc: `${first.memberName || ''} — 共 ${list.length} 張${first.soldByStaffName ? `（${first.soldByStaffName} 發放）` : ''}`,
          date: first.issuedAt?._seconds ? new Date(first.issuedAt._seconds*1000).toISOString().slice(0,10) : today,
          createdAt: first.createdAt?._seconds || first.issuedAt?._seconds || 0,
          gymId: first.gymId, memberName: first.memberName,
          link: '/staff/passes?tab=tickets',
          record: { ...first, id: first.id, isBatch: true, batchId, quantity: list.length, ticketIds: list.map(x => x.id) },
        });
      });
    } catch(e) {}

    // 11. 墜落測驗排測 - 待安排（會員自助排測 → 站台現場測驗）
    try {
      const snap = await fallTestPromise;
      snap.forEach(d => {
        const b = d.data();
        tasks.push({
          id: `falltest_${d.id}`, type: 'fall_test_pending', targetId: d.id,
          title: '墜落測驗待安排',
          desc: `${b.memberName || ''}`,
          date: b.createdAt?._seconds ? new Date(b.createdAt._seconds*1000).toISOString().slice(0,10) : today,
          createdAt: b.createdAt?._seconds || 0,
          gymId: b.gymId, memberName: b.memberName, memberId: b.memberId,
          link: '/staff/pending-tasks',
          record: { id: d.id, ...b },
        });
      });
    } catch(e) {}

    // 12. 分期付款待收款（會員自助分期首期原本無人接手、也接不到既有 transferRecords 待收款佇列；
    //     一併涵蓋各計畫「已到期還沒繳的最早一期」，不限首期，讓分期收款也有一個持續的待辦入口）
    //     2026-09-18：優先挑「會員已回報」的那一期（見 installmentService.reportMemberPayment），
    //     即使尚未到期也要立即出現在待辦（不然要等到期日才會被下面的日期條件抓到，會員提早繳款
    //     反而看不到）；查無回報才退回原本「已到期最早一期」邏輯。desc 附上會員回報的付款方式/
    //     備註，供管理員核對金額/期數是否對得上再確認收款。
    try {
      const { PAYMENT_METHOD_LABEL } = require('../services/installmentService');
      const snap = await installmentPromise;
      snap.forEach(d => {
        const p = d.data();
        if (gymId && p.gymId && p.gymId !== gymId) return;
        const unpaid = (p.installments || []).filter(i => i.status !== 'paid');
        const due = unpaid.find(i => i.memberReported) || unpaid.find(i => i.dueDate <= today);
        if (!due) return;
        const reportedNote = due.memberReported
          ? `｜學員回報：${PAYMENT_METHOD_LABEL[due.memberReported.paymentMethod] || due.memberReported.paymentMethod}${due.memberReported.note ? '・' + due.memberReported.note : ''}`
          : '';
        tasks.push({
          id: `installment_${d.id}`, type: 'installment', targetId: d.id,
          title: '分期付款待收款',
          desc: `${p.memberName} — ${p.itemName}（第${due.seq}/${(p.installments||[]).length}期 NT$${(due.amount||0).toLocaleString()}，到期${due.dueDate}）${reportedNote}`,
          date: due.dueDate,
          createdAt: p.createdAt?._seconds || 0,
          gymId: p.gymId, memberName: p.memberName,
          link: `/staff/installments?plan=${d.id}&seq=${due.seq}`,
          dueSeq: due.seq, dueAmount: due.amount,   // 供前端直接呼叫 markInstallmentPaid，不用重新從 record.installments 找一次
          record: { id: d.id, ...p },
        });
      });
    } catch(e) {}

    // 13. 會員問題諮詢（自訂提問，常見問題瀏覽不進待辦——只有自由輸入的問題才需要人工回覆）
    try {
      const snap = await inquiryPromise;
      snap.forEach(d => {
        const r = d.data();
        tasks.push({
          id: `inquiry_${d.id}`, type: 'member_inquiry', targetId: d.id,
          title: '會員問題諮詢',
          desc: `${r.memberName} — ${r.subject}`,
          date: r.createdAt?._seconds ? new Date(r.createdAt._seconds*1000).toISOString().slice(0,10) : today,
          createdAt: r.createdAt?._seconds || 0,
          gymId: r.gymId || null, memberName: r.memberName,
          link: '/staff/pending-tasks',
          record: { id: d.id, ...r, messages: Array.isArray(r.messages) && r.messages.length ? r.messages : [{ from:'member', text:r.content||'', at:r.createdAt||null }, ...(r.reply ? [{ from:'staff', text:r.reply, at:r.repliedAt||null, byName:r.repliedByName||'' }] : [])] },
        });
      });
    } catch(e) {}

    // 最終排序（最新在前）
    tasks.sort((a, b) => b.createdAt - a.createdAt);

    // ── 新報名通知（近 7 天，分項：課程 / 比賽 / 體驗 / 入隊；資訊性，不計入待辦 badge）──
    const registrations = [];
    const secOf = ts => ts?._seconds || (ts?.toDate ? Math.floor(ts.toDate().getTime()/1000) : 0);
    const dayOf = ts => { const s = secOf(ts); return s ? new Date(s*1000 + 8*3600000).toISOString().slice(0,10) : today; };
    // 課程（Phase 3：改讀 courseRegistrations header，一次報名天生一筆，不用再依查詢順序猜哪筆代表整組——
    // 原本直接查 courseEnrollments 用「查到的第一筆」判斷 _needsCollect，Firestore 未下 orderBy、
    // 順序不保證是扛費用的那筆，理論上可能誤判成「不用收款」而漏進待辦。header 一筆一組，無此疑慮。）
    if (!countOnly) {
    try {
      // ⚠️ .select() 排除內嵌簽名圖（portraitSignature/guardianSignature，見 courseRegistrationService）——
      // 待辦頁「近7天報名」是全站最常開的儀表板頁面之一，2026-08-19 帳單流量排查一併找到的同型缺口。
      const snap = await courseRegPromise;
      snap.docs.forEach(d => {
        const h = d.data();
        if (!['confirmed','waitlist'].includes(h.status)) return;
        if (gymId && h.gymId && h.gymId !== gymId) return;
        // 查看導向：一律看課程上課名單（點「XXX 報名 YYY」自然是想看名單，不論是否已收款）；
        // 待收款動作本就在同一個待辦頁的「💰 待收款」分段常駐顯示，不需要靠這裡導過去。
        registrations.push({ id:`reg_course_${d.id}`, regType:'course', memberName:h.memberName||'', name:h.courseName||'', detail: h.sessionCount ? `共${h.sessionCount}堂` : '', createdAt: secOf(h.createdAt), dateStr: dayOf(h.createdAt), gymId:h.gymId, link: h.courseId ? `/staff/courses?course=${h.courseId}` : '/staff/courses' });
      });
    } catch(e) {}
    // 比賽
    try {
      // ⚠️ .select() 排除內嵌簽名圖（memberSignatureUrl/guardianSignatureUrl，見 competitionService），
      // 同上——此查詢橫跨全部賽事、7天內任一次比賽報名都會進來，未範圍限制。
      const snap = await compRegPromise;
      snap.docs.forEach(d => {
        const r = d.data();
        if (!['confirmed','waitlist'].includes(r.status)) return;
        registrations.push({ id:`reg_comp_${d.id}`, regType:'competition', memberName:r.memberName||'', name:r.competitionName||'', detail:r.divisionName||'', createdAt: secOf(r.registeredAt), dateStr: dayOf(r.registeredAt), gymId:null, link: r.competitionId ? `/staff/competitions?comp=${r.competitionId}` : '/staff/competitions' });
      });
    } catch(e) {}
    // 體驗
    try {
      // ⚠️ .select()——試上分支的 experienceBookings 也內嵌 consentSignatureUrl/guardianSignatureUrl，同上原因補上。
      const snap = await expRegPromise;
      snap.docs.forEach(d => {
        const b = d.data();
        if (gymId && b.gymId && b.gymId !== gymId) return;
        const singleParticipant = (b.participants || []).length === 1 ? b.participants[0]?.name : null;
        const displayName = singleParticipant && singleParticipant !== b.contactName
          ? `${singleParticipant}（${b.contactName}代訂）` : (b.contactName || '');
        registrations.push({ id:`reg_exp_${d.id}`, regType:'experience', memberName:displayName, name:b.courseName || ctLabelMap[b.courseType] || '體驗課程', detail:`${dateWithWeekday(b.bookingDate)}${b.numParticipants?` · ${b.numParticipants}人`:''}`.trim(), createdAt: secOf(b.createdAt), dateStr: dayOf(b.createdAt), gymId:b.gymId, link:`/staff/experience?booking=${d.id}` });
      });
    } catch(e) {}
    // 入隊申請（2026-08-29 補：原本近7天動態只有上面三類，入隊只出現在待辦任務/待收款）
    try {
      const snap = await teamRegPromise;
      snap.docs.forEach(d => {
        const t = d.data();
        if (['cancelled', 'rejected'].includes(t.status)) return;
        registrations.push({ id:`reg_team_${d.id}`, regType:'team', memberName:t.memberName||'', name:`${t.year||''} 年度攀岩隊`.trim(), detail:t.primaryGym||'', createdAt: secOf(t.createdAt), dateStr: dayOf(t.createdAt), gymId:null, link:'/staff/vip' });
      });
    } catch(e) {}
    registrations.sort((a, b) => b.createdAt - a.createdAt);
    } // end if (!countOnly) —— 近7天報名動態四條查詢，badge 輪詢不需要

    const restricted = isRestrictedPersonalStaff(req.staff);
    const outTasks = restricted ? tasks.filter(t => REMIND_TYPES.includes(t.type)) : tasks;
    const outRegs = restricted ? [] : registrations;
    res.json({ tasks: outTasks, total: outTasks.length, registrations: outRegs, registrationCount: outRegs.length });
  } catch (err) { res.status(500).json({ error: 'SERVER_ERROR', message: err.message }); }
});

// ── GET /pending-tasks/returned - 退回追蹤：管理者/值班退回的申請或繳費，追蹤到結案 ──
// 結案＝已確認收款(paymentStatus=confirmed) 或 已取消(status=cancelled) → 不再列出。
// 子狀態：待會員補正(仍 transfer_rejected 或 formReturned) / 已補正待確認(補正後回 pending/pending_confirm)。
router.get('/returned', authenticate, async (req, res) => {
  try {
    if (isRestrictedPersonalStaff(req.staff)) return res.json({ items: [], total: 0 });
    const db = getDb();
    const gymId = req.staff.role === 'super_admin' ? req.query.gymId : req.staff.gymId;
    // 體驗課程類型標籤對照（同 GET / 用法，避免 o.courseType 直接顯示原始 id）
    let ctLabelMap = {};
    try {
      const ctDoc = await db.collection('systemSettings').doc('experienceCourses').get();
      const ctList = (ctDoc.exists ? ctDoc.data().courseTypes : null) || require('../services/experienceService').defaultSettings().courseTypes;
      ctLabelMap = Object.fromEntries((ctList || []).map(c => [c.id, c.label]));
    } catch (e) {}
    const SRC = [
      { coll: 'courseEnrollments',        type: 'course',      label: '課程報名',   name: o => o.courseName },
      { coll: 'experienceBookings',       type: 'experience',  label: '體驗預約',   name: o => o.courseName || ctLabelMap[o.courseType] || '體驗課程' },
      { coll: 'competitionRegistrations', type: 'competition', label: '比賽報名',   name: o => o.competitionName },
      { coll: 'equipmentRentals',         type: 'rental',      label: '裝備租借',   name: o => o.itemName || o.equipmentName },
      { coll: 'teamApplications',         type: 'team_member', label: '入隊申請',   name: o => `${o.year || ''} 年度攀岩隊` },
    ];
    const secOf = ts => ts?._seconds || (ts?.toDate ? Math.floor(ts.toDate().getTime() / 1000) : 0);
    const items = [];
    for (const s of SRC) {
      // 聯集：目前 transfer_rejected（繳費退回·含改版前無旗標者）＋ wasReturned（補正後仍追蹤）＋ formReturned（報名表退回）
      const docMap = new Map();
      const qs = [
        db.collection(s.coll).where('paymentStatus', '==', 'transfer_rejected'),
        db.collection(s.coll).where('wasReturned', '==', true),
      ];
      if (s.type === 'competition') qs.push(db.collection(s.coll).where('formReturned', '==', true));
      for (const q of qs) {
        try { const snap = await q.get(); snap.docs.forEach(d => docMap.set(d.id, d)); } catch (e) {}
      }
      docMap.forEach(d => {
        const o = d.data();
        if (gymId && o.gymId && o.gymId !== gymId) return;
        const rt = o.lastReturnType || (o.formReturned ? 'form' : 'payment');
        // 結案（不列）：取消一律結案；報名表退回→formReturned 清除即結案；繳費退回→已確認收款即結案
        const closed = o.status === 'cancelled'
          || (rt === 'form' ? !o.formReturned : o.paymentStatus === 'confirmed');
        if (closed) return;
        // 子狀態：報名表退回只有「待會員補正」；繳費退回 transfer_rejected=待補正、否則已補正待確認
        const stillReturned = rt === 'form' ? o.formReturned === true : o.paymentStatus === 'transfer_rejected';
        items.push({
          orderType: s.type, orderId: d.id, label: s.label,
          orderName: s.name(o) || s.label,
          memberId: o.memberId || null,
          memberName: o.memberName || o.contactName || '',
          returnType: rt, // payment=繳費退回 / form=報名表退回
          reason: o.lastReturnReason || o.paymentRejectReason || o.formReturnReason || '',
          returnByName: o.lastReturnByName || '',
          returnAtSec: secOf(o.lastReturnAt) || secOf(o.paymentRejectedAt) || secOf(o.formReturnedAt) || 0,
          subStatus: stillReturned ? 'awaiting_member' : 'resubmitted',   // 待會員補正 / 已補正待確認
          gymId: o.gymId || null,
          // 會員填寫資料（供核對）
          memberData: {
            bankLastFive: o.bankLastFive || null, bankName: o.bankName || null, paymentDate: o.paymentDate || null,
            paymentMethod: o.paymentMethod || null, amount: o.registrationFee || o.amount || o.enrollmentFee || null,
            divisionName: o.divisionName || null, gender: o.gender || null, phone: o.phone || null, email: o.email || null,
            idNumber: o.idNumber || null, emergencyContact: o.emergencyContact || null, emergencyPhone: o.emergencyPhone || null,
          },
        });
      });
    }
    items.sort((a, b) => (b.returnAtSec || 0) - (a.returnAtSec || 0));
    res.json({ items, total: items.length });
  } catch (err) { res.status(500).json({ error: 'SERVER_ERROR', message: err.message }); }
});

module.exports = router;
