const express = require('express');
const router = express.Router();
const { authenticate, authenticateAny, checkPermission, requireManagerOrStation, requireManager } = require('../middleware/auth');
const { getDb, COLLECTIONS } = require('../config/firebase');
const dayjs = require('dayjs');
const XLSX = require('xlsx');
const teamMemberService = require('../services/teamMemberService');

// ── 隊伍介紹文字（會員端「隊伍介紹」頁；員工端「設定 → 攀岩隊介紹」編輯；2026-11-25）──
// systemSettings/teamIntro：{ intro:{zh,en,ja}（一段文字）, benefits:{zh,en,ja}（字串陣列，一條一項）}
// 欄位空白＝會員端使用程式內建預設文字；只填中文時，英日文版也顯示中文（避免英日版仍是舊翻譯）
const TEAM_INTRO_LANGS = ['zh', 'en', 'ja'];
const normalizeTeamIntro = (body = {}) => {
  const out = { intro: {}, benefits: {} };
  for (const l of TEAM_INTRO_LANGS) {
    const t = String((body.intro || {})[l] || '').trim();
    if (t.length > 2000) { const e = new Error('介紹文字最多 2000 字'); e.status = 400; throw e; }
    out.intro[l] = t;
    const raw = (body.benefits || {})[l];
    const list = (Array.isArray(raw) ? raw : []).map(x => String(x || '').trim()).filter(Boolean);
    if (list.length > 30) { const e = new Error('隊員福利最多 30 條'); e.status = 400; throw e; }
    if (list.some(x => x.length > 200)) { const e = new Error('每條福利最多 200 字'); e.status = 400; throw e; }
    out.benefits[l] = list;
  }
  return out;
};
router.get('/intro', authenticateAny, async (req, res) => {
  try {
    const doc = await getDb().collection('systemSettings').doc('teamIntro').get();
    const d = doc.exists ? doc.data() : {};
    res.json({ intro: d.intro || { zh: '', en: '', ja: '' }, benefits: d.benefits || { zh: [], en: [], ja: [] }, updatedAt: d.updatedAt || null });
  } catch (err) { res.status(500).json({ error: 'SERVER_ERROR', message: err.message }); }
});
router.put('/intro', authenticate, requireManager, async (req, res) => {
  try {
    let data;
    try { data = normalizeTeamIntro(req.body); } catch (e) { return res.status(e.status || 400).json({ error: 'INVALID_INTRO', message: e.message }); }
    await getDb().collection('systemSettings').doc('teamIntro').set({ ...data, updatedAt: new Date().toISOString(), updatedBy: req.staff.id, updatedByName: req.staff.name || '' });
    res.json({ message: '隊伍介紹已儲存', ...data });
  } catch (err) { res.status(500).json({ error: 'SERVER_ERROR', message: err.message }); }
});

// ── 申請年度（2026-11-27）：teamFees.applyYear＝目前開放申請的年度（例：年底前先開放下一年度）──
// 只接受「今年」或「明年」；設定已過期（早於今年）或亂填就回今年。申請明年度＝全年隊費（不套中途／晚加入折扣）。
const resolveApplyYear = (fees) => {
  const cy = dayjs().year();
  const y = parseInt(fees && fees.applyYear);
  return (y === cy || y === cy + 1) ? y : cy;
};
const feeForYear = (fees, applyYear) => {
  const cy = dayjs().year();
  const todayMMDD = dayjs().format('MM-DD');
  if (applyYear > cy) return { currentFee: fees.fullYearFee, feeLabel: `全年隊費（NT$${fees.fullYearFee}）` };
  if (todayMMDD >= fees.lateYearCutoff) return { currentFee: fees.lateYearFee, feeLabel: `${fees.lateYearCutoff.replace('-','/')} 後加入（NT$${fees.lateYearFee}）` };
  if (todayMMDD >= fees.midYearCutoff) return { currentFee: fees.midYearFee, feeLabel: `${fees.midYearCutoff.replace('-','/')} 後加入（NT$${fees.midYearFee}）` };
  return { currentFee: fees.fullYearFee, feeLabel: `全年隊費（NT$${fees.fullYearFee}）` };
};

// ── GET /team/fees - 取得目前年費設定（會員可讀） ──
router.get('/fees', authenticateAny, async (req, res) => {
  try {
    const db = getDb();
    const doc = await db.collection('systemSettings').doc('teamFees').get();
    const fees = doc.exists ? doc.data() : {
      fullYearFee: 3000, midYearFee: 2000, lateYearFee: 1000,
      midYearCutoff: '03-15', lateYearCutoff: '09-15', jerseyDiscount: 300,
    };
    const applyYear = resolveApplyYear(fees);
    const { currentFee, feeLabel } = feeForYear(fees, applyYear);
    res.json({ ...fees, applyYear, currentFee, feeLabel });
  } catch (err) { res.status(500).json({ error: 'SERVER_ERROR', message: err.message }); }
});

// ── POST /team/apply - 會員申請加入攀岩隊 ──
router.post('/apply', authenticateAny, async (req, res) => {
  try {
    const db = getDb();
    const memberId = req.member?.id || req.body.memberId;
    if (!memberId) return res.status(401).json({ error: 'UNAUTHORIZED' });

    // 從設定取費用規則（含開放申請年度）
    const feesDoc = await db.collection('systemSettings').doc('teamFees').get();
    const fees = feesDoc.exists ? feesDoc.data() : {
      fullYearFee: 3000, midYearFee: 2000, lateYearFee: 1000,
      midYearCutoff: '03-15', lateYearCutoff: '09-15', jerseyDiscount: 300,
    };
    const year = resolveApplyYear(fees);

    // 檢查同年度是否已申請
    const existing = await db.collection('teamApplications')
      .where('memberId', '==', memberId).where('year', '==', year).limit(1).get();
    if (!existing.empty) return res.status(400).json({ code: 'ALREADY_APPLIED', message: `${year} 年度已申請過` });

    let expectedFee = feeForYear(fees, year).currentFee;
    if (req.body.noJersey) expectedFee -= fees.jerseyDiscount;

    const {
      idNumber, address, primaryGym, lineId,
      joinReasons, trainingContent, wishActivities,
      currentGrade, weeklyFrequency,
      paymentAmount, paymentDate, bankLastFive,
      jerseySize, noJersey, otherSuggestions, agreedPrivacy,
    } = req.body;

    if (!agreedPrivacy) return res.status(400).json({ code: 'PRIVACY_NOT_AGREED', message: '請同意個資使用聲明' });
    if (!idNumber) return res.status(400).json({ code: 'MISSING_ID', message: '請填寫身分證字號' });
    if (!String(bankLastFive || '').trim()) return res.status(400).json({ code: 'MISSING_BANK_LAST_FIVE', message: '請填寫匯款帳號末五碼' });
    if (!String(paymentDate || '').trim()) return res.status(400).json({ code: 'MISSING_PAYMENT_DATE', message: '請填寫轉帳日期' });
    // 與會員端申請頁的必填一致（2026-11-27 補後端，避免舊版畫面／直接呼叫 API 存進空白欄位）
    // 匯款銀行名稱、實際匯款金額不在這支 API（會員端另外送轉帳紀錄 /transfers/upload），所以這裡不檢查
    if (!String(address || '').trim()) return res.status(400).json({ code: 'MISSING_ADDRESS', message: '請填寫地址' });
    if (!String(lineId || '').trim()) return res.status(400).json({ code: 'MISSING_LINE_ID', message: '請填寫 Line ID' });
    if (!Array.isArray(joinReasons) || !joinReasons.length) return res.status(400).json({ code: 'MISSING_JOIN_REASONS', message: '請選擇至少一項加入原因' });
    if (!String(currentGrade || '').trim()) return res.status(400).json({ code: 'MISSING_GRADE', message: '請選擇目前抱石最高級數' });
    if (!String(weeklyFrequency || '').trim()) return res.status(400).json({ code: 'MISSING_FREQUENCY', message: '請選擇每週抱石頻率' });

    // 個人資料需會員本人再次確認（性別、生日、手機、Email 用來辦理山協會員，有誤會拿不到山協會員優惠）；性別與生日必須有值
    const applicantGender = req.body.memberGender || req.member?.gender || '';
    const applicantBirthday = req.body.memberBirthday || req.member?.birthday || '';
    if (!applicantGender || !applicantBirthday) return res.status(400).json({ code: 'MISSING_PROFILE', message: '請先到「個人資料」補填性別與生日（辦理山協會員用）' });
    if (req.body.profileConfirmed !== true) return res.status(400).json({ code: 'PROFILE_NOT_CONFIRMED', message: '請確認個人資料（性別、生日、手機、Email）無誤後再送出；若頁面是舊的，請重新整理' });

    const id = `team_${memberId}_${year}`;
    await db.collection('teamApplications').doc(id).set({
      id, memberId, year,
      // 家長代子女申請入隊時，req.body.xxx 才是申請對象（子女）本人資料；req.member 是登入者（家長）——
      // 優先信任明確送出的欄位，避免生日/性別/聯絡資訊全部誤存成家長的（影響年齡資格判斷等）。
      memberName: req.body.memberName || req.member?.name || '',
      memberPhone: req.body.memberPhone || req.member?.phone || '',
      memberEmail: req.body.memberEmail || req.member?.email || '',
      memberGender: req.body.memberGender || req.member?.gender || '',
      memberBirthday: req.body.memberBirthday || req.member?.birthday || '',
      profileConfirmedAt: new Date(),   // 會員於申請時確認過個人資料
      // 山協必填
      idNumber: idNumber || '',
      address: address || '',
      primaryGym: primaryGym || '',
      lineId: lineId || '',
      // 攀岩資訊
      joinReasons: joinReasons || [],
      trainingContent: trainingContent || '',
      wishActivities: wishActivities || '',
      currentGrade: currentGrade || '',
      weeklyFrequency: weeklyFrequency || '',
      // 付款
      paymentAmount: Number(paymentAmount) || 0,
      paymentDate: paymentDate || '',
      bankLastFive: bankLastFive || '',
      jerseySize: jerseySize || '',
      noJersey: !!noJersey,
      expectedFee,
      otherSuggestions: otherSuggestions || '',
      agreedPrivacy: true,
      // 狀態
      status: 'pending',      // pending | active | cancelled
      paymentStatus: 'pending', // pending | confirmed
      paidConfirmedBy: null,
      paidAt: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    res.status(201).json({ success: true, id, expectedFee, message: '申請已送出，請等待工作人員確認付款' });
  } catch (err) { res.status(500).json({ error: 'SERVER_ERROR', message: err.message }); }
});

// ── GET /team/members - 員工查看隊員名單（依年份） ──
router.get('/members', authenticate, requireManagerOrStation, async (req, res) => {
  try {
    const db = getDb();
    const year = parseInt(req.query.year) || dayjs().year();
    const snap = await db.collection('teamApplications').where('year', '==', year).get();
    const members = snap.docs.map(d => ({ id: d.id, ...d.data() }))
      .sort((a, b) => (a.createdAt?._seconds||0) - (b.createdAt?._seconds||0));
    res.json({ members, year, total: members.length });
  } catch (err) { res.status(500).json({ error: 'SERVER_ERROR', message: err.message }); }
});

// ── GET /team/my - 會員查自己的申請 ──
router.get('/my', authenticateAny, async (req, res) => {
  try {
    const db = getDb();
    const memberId = req.member?.id;
    if (!memberId) return res.status(401).json({ error: 'UNAUTHORIZED' });
    const snap = await db.collection('teamApplications').where('memberId', '==', memberId).get();
    // 員工備註（staffNote 系列）是內部用，不回傳給會員
    const records = snap.docs.map(d => { const { staffNote, staffNoteBy, staffNoteAt, ...rest } = d.data(); return { id: d.id, ...rest }; })
      .sort((a, b) => b.year - a.year);
    res.json({ records });
  } catch (err) { res.status(500).json({ error: 'SERVER_ERROR', message: err.message }); }
});

// ── POST /team/applications/:id/confirm-payment - 確認收款 ──
router.post('/applications/:id/confirm-payment', authenticate, requireManagerOrStation, async (req, res) => {
  try {
    const db = getDb();
    const ref = db.collection('teamApplications').doc(req.params.id);
    const snap = await ref.get();
    if (!snap.exists) return res.status(404).json({ error: 'NOT_FOUND', message: '查無此攀岩隊入隊申請（可能已刪除）' });
    if (snap.data().paymentStatus === 'confirmed') return res.json({ success: true, message: '已確認收款' }); // 冪等
    // 管理員可編輯備註（選填；留空不動既有值）
    const noteUpdate = req.body.staffNote != null ? { staffNote: String(req.body.staffNote).trim() } : {};
    await ref.update({
      paymentStatus: 'confirmed',
      status: 'active',
      paidAt: new Date(),
      paidConfirmedBy: req.staff.id,
      paidConfirmedByName: req.staff.name,
      updatedAt: new Date(),
      ...noteUpdate,
    });
    // 開通會員實際折扣資格（依年度）
    const app = (await ref.get()).data();
    if (app?.memberId) {
      const _m = (await db.collection(COLLECTIONS.MEMBERS).doc(app.memberId).get()).data();
      const _p = teamMemberService.teamPeriodFor(_m, app.year);
      await teamMemberService.setTeamMember({
        memberId: app.memberId,
        since: _p.since,
        until: _p.until,
        staffId: req.staff.id,
      });
    }
    res.json({ success: true, message: '已確認收款，隊員資格已開通' });
  } catch (err) { res.status(500).json({ error: 'SERVER_ERROR', message: err.message }); }
});

// ── POST /team/members - 管理員手動新增隊員 ──
router.post('/members', authenticate, requireManagerOrStation, async (req, res) => {
  try {
    const db = getDb();
    const { memberId, paymentAmount, jerseySize, noJersey, status, primaryGym } = req.body;
    if (!memberId) return res.status(400).json({ code: 'MISSING_MEMBER', message: '請選擇會員' });
    const memberDoc = await db.collection(COLLECTIONS.MEMBERS).doc(memberId).get();
    if (!memberDoc.exists) return res.status(404).json({ code: 'MEMBER_NOT_FOUND', message: '查無此會員' });
    const m = memberDoc.data();
    const year = parseInt(req.body.year) || dayjs().year();
    const id = `team_${memberId}_${year}`;
    const existing = await db.collection('teamApplications').doc(id).get();
    if (existing.exists) return res.status(400).json({ code: 'ALREADY_EXISTS', message: `${m.name} ${year} 年度已在名單中` });

    const finalStatus = status === 'pending' ? 'pending' : 'active';
    const paid = finalStatus === 'active';
    await db.collection('teamApplications').doc(id).set({
      id, memberId, year,
      memberName: m.name || '', memberPhone: m.phone || '', memberEmail: m.email || '',
      memberGender: m.gender || '', memberBirthday: m.birthday || '',
      primaryGym: primaryGym || '',
      paymentAmount: Number(paymentAmount) || 0,
      expectedFee: Number(paymentAmount) || 0,
      jerseySize: jerseySize || '', noJersey: !!noJersey,
      status: finalStatus,
      paymentStatus: paid ? 'confirmed' : 'pending',
      paidConfirmedBy: paid ? req.staff.id : null,
      paidConfirmedByName: paid ? req.staff.name : null,
      paidAt: paid ? new Date() : null,
      addedManuallyBy: req.staff.id,
      createdAt: new Date(), updatedAt: new Date(),
    });
    if (paid) {
      const _p = teamMemberService.teamPeriodFor((await db.collection(COLLECTIONS.MEMBERS).doc(memberId).get()).data(), year);
      await teamMemberService.setTeamMember({ memberId, since: _p.since, until: _p.until, staffId: req.staff.id });
    }
    res.status(201).json({ success: true, message: `${m.name} 已加入 ${year} 年度隊員名單` });
  } catch (err) { res.status(500).json({ error: 'SERVER_ERROR', message: err.message }); }
});

// ── PUT /team/applications/:id - 管理員編輯隊員資料 ──
router.put('/applications/:id', authenticate, requireManagerOrStation, async (req, res) => {
  try {
    const db = getDb();
    const ref = db.collection('teamApplications').doc(req.params.id);
    const snap = await ref.get();
    if (!snap.exists) return res.status(404).json({ error: 'NOT_FOUND' });
    const cur = snap.data();

    const allowed = ['memberName', 'memberPhone', 'primaryGym', 'paymentAmount', 'expectedFee', 'paymentDate', 'bankLastFive', 'jerseySize', 'noJersey', 'jerseyReceived', 'paymentStatus', 'status', 'staffNote'];
    const updates = { updatedAt: new Date() };
    allowed.forEach(f => { if (req.body[f] !== undefined) updates[f] = req.body[f]; });
    if (updates.staffNote !== undefined) {
      // 員工備註（會員看不到）：最多 1000 字；記錄最後編輯者與時間
      updates.staffNote = String(updates.staffNote || '').slice(0, 1000);
      if (updates.staffNote !== String(cur.staffNote || '')) { updates.staffNoteBy = req.staff.name || req.staff.id; updates.staffNoteAt = new Date(); }
    }
    if (updates.paymentAmount !== undefined) updates.paymentAmount = Number(updates.paymentAmount) || 0;
    if (updates.expectedFee !== undefined) updates.expectedFee = Number(updates.expectedFee) || 0;
    await ref.update(updates);

    // 同步折扣資格
    const finalStatus = updates.status || cur.status;
    if (cur.memberId) {
      if (finalStatus === 'active') {
        const _p = teamMemberService.teamPeriodFor((await db.collection(COLLECTIONS.MEMBERS).doc(cur.memberId).get()).data(), cur.year);
        await teamMemberService.setTeamMember({ memberId: cur.memberId, since: _p.since, until: _p.until, staffId: req.staff.id });
      } else if (finalStatus === 'cancelled') {
        await teamMemberService.removeTeamMember({ memberId: cur.memberId, staffId: req.staff.id });
      }
    }
    res.json({ success: true, message: '已更新' });
  } catch (err) { res.status(500).json({ error: 'SERVER_ERROR', message: err.message }); }
});

// ── DELETE /team/applications/:id - 管理員刪除隊員 ──
router.delete('/applications/:id', authenticate, requireManagerOrStation, async (req, res) => {
  try {
    const db = getDb();
    const ref = db.collection('teamApplications').doc(req.params.id);
    const snap = await ref.get();
    if (snap.exists && snap.data().memberId) {
      await teamMemberService.removeTeamMember({ memberId: snap.data().memberId, staffId: req.staff.id });
    }
    await ref.delete();
    res.json({ success: true, message: '已刪除' });
  } catch (err) { res.status(500).json({ error: 'SERVER_ERROR', message: err.message }); }
});

// ── GET /team/members/download - 下載名單 Excel(.xlsx) ──
router.get('/members/download', authenticate, requireManager, async (req, res) => {
  try {
    const db = getDb();
    const year = parseInt(req.query.year) || dayjs().year();
    const snap = await db.collection('teamApplications').where('year', '==', year).get();
    const rows = snap.docs.map(d => d.data())
      .sort((a, b) => (a.createdAt?._seconds||0) - (b.createdAt?._seconds||0));

    // 第一張表＝基本名冊（2026-08-29 指定格式：8 欄、此順序、依申請日期排序）
    const roster = rows.map((r, i) => ({
      '序號': i + 1,
      '姓名': r.memberName || '',
      '性別': r.memberGender || '',
      '生日': r.memberBirthday || '',
      '身分證字號': r.idNumber || '',
      '手機': r.memberPhone || '',
      'Email': r.memberEmail || '',
      '地址': r.address || '',
    }));

    // 第二張表＝完整資料（原有全部欄位保留，供繳費/隊服/狀態等營運查核）
    const data = rows.map((r, i) => ({
      '序號': i + 1,
      '姓名': r.memberName || '',
      '性別': r.memberGender || '',
      '生日': r.memberBirthday || '',
      '手機': r.memberPhone || '',
      'Email': r.memberEmail || '',
      '身分證字號': r.idNumber || '',
      '地址': r.address || '',
      'LineID': r.lineId || '',
      '主要岩館': r.primaryGym || '',
      '抱石最高級數': r.currentGrade || '',
      '每週頻率': r.weeklyFrequency || '',
      '加入原因': (r.joinReasons || []).join('、'),
      '應繳金額': r.expectedFee || '',
      '繳費金額': r.paymentAmount || '',
      '匯款日期': r.paymentDate || '',
      '匯款末五碼': r.bankLastFive || '',
      '隊服尺寸': r.noJersey ? '不拿隊服' : (r.jerseySize || ''),
      '付款狀態': r.paymentStatus === 'confirmed' ? '已確認' : '待確認',
      '員工備註': r.staffNote || '',
      '隊員狀態': r.status === 'active' ? '正式隊員' : r.status === 'cancelled' ? '已退隊' : '待審核',
      '建議團練': r.trainingContent || '',
      '許願活動': r.wishActivities || '',
      '其他建議': r.otherSuggestions || '',
      '申請時間': r.createdAt?._seconds ? new Date(r.createdAt._seconds * 1000).toLocaleString('zh-TW') : '',
    }));

    const { sanitizeSheet } = require('../utils/xlsxSafe');
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, sanitizeSheet(XLSX.utils.json_to_sheet(roster)), `${year}年度名冊`);
    XLSX.utils.book_append_sheet(wb, sanitizeSheet(XLSX.utils.json_to_sheet(data)), '完整資料');
    const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });

    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="team_members_${year}.xlsx"`);
    res.send(buf);
  } catch (err) { res.status(500).json({ error: 'SERVER_ERROR', message: err.message }); }
});

module.exports = router;
