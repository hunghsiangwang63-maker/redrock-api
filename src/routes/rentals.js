const express = require('express');
const { blockOtherGym } = require('../utils/gymScope');
const router = express.Router();
const { authenticate, authenticateAny, requireManagerOrStation, requireManager, auditLog, checkPermission } = require('../middleware/auth');
const { checkMemberOwnership } = require('../utils/memberOwnership');
const { getDb } = require('../config/firebase');
const dayjs = require('dayjs');

// ── GET /rentals/settings - 取得器材設定（費率、庫存） ──
router.get('/settings', authenticateAny, async (req, res) => {
  try {
    const db = getDb();
    const doc = await db.collection('systemSettings').doc('rentalItems').get();
    const data = doc.exists ? doc.data() : defaultSettings();
    res.json({ ...data, depositPaymentMethods: depositMethodsOf(data) });
  } catch (err) { res.status(500).json({ error: 'SERVER_ERROR', message: err.message }); }
});

// ── GET /rentals/availability - 抱石墊剩餘數量（會員申請畫面用；只讀）──
router.get('/availability', authenticateAny, async (req, res) => {
  try {
    const { gymId, pickupDate, returnDate } = req.query;
    if (!gymId || !pickupDate) return res.status(400).json({ code: 'MISSING_PARAMS', message: '缺少館別或借出日期' });
    const qty = Math.max(0, parseInt(req.query.quantity, 10) || 0);
    const a = qty > 0 ? await computeCrashPadAvailability(getDb(), { gymId, pickupDate, returnDate: returnDate || null, qty }) : { controlled: false };
    // 日期規則檢查（有帶 rentalType 才檢查；供會員端即時提示）
    const dateError = req.query.rentalType ? await validateRentalPeriod(gymId, req.query.rentalType, pickupDate, returnDate || null) : null;
    res.json({ crashPad: a, dateOk: !dateError, dateError });
  } catch (err) { res.status(500).json({ error: 'SERVER_ERROR', message: err.message }); }
});

// ── 抱石墊數量管制設定（員工端「器材租借→費率設定」內；管理員／館長）──
// 資料：systemSettings/rentalStock.crashPad = { stockByGym:{gym-hsinchu,gym-shilin}, advanceDays, maxTotal }；
// 沒有這份文件＝用程式預設（DEFAULT_RENTAL_STOCK）。getRentalStockConfig 每次直接讀文件，儲存後立刻生效。
router.get('/stock-settings', authenticate, async (req, res) => {
  try {
    const db = getDb();
    const doc = await db.collection('systemSettings').doc('rentalStock').get();
    const cfg = (await getRentalStockConfig(db)).crashPad;
    const d = doc.exists ? doc.data() : {};
    res.json({
      crashPad: { stockByGym: cfg.stockByGym, advanceDays: cfg.advanceDays, maxTotal: cfg.maxTotal },
      defaults: DEFAULT_RENTAL_STOCK.crashPad,
      isCustom: doc.exists && !!d.crashPad,
      tempNote: d.tempNote || null,
      updatedAt: d.updatedAt && d.updatedAt.toDate ? d.updatedAt.toDate() : null,
      updatedByName: d.updatedByName || null,
    });
  } catch (err) { res.status(500).json({ error: 'SERVER_ERROR', message: err.message }); }
});

router.put('/stock-settings', authenticate, requireManager, auditLog('rental.stock_settings'), async (req, res) => {
  try {
    const b = req.body || {};
    const intIn = (v, min, max) => (Number.isInteger(v) && v >= min && v <= max) ? v : null;
    const hc = intIn(Number(b.stockByGym && b.stockByGym['gym-hsinchu']), 0, 50);
    const sl = intIn(Number(b.stockByGym && b.stockByGym['gym-shilin']), 0, 50);
    const adv = intIn(Number(b.advanceDays), 0, 90);
    const max = intIn(Number(b.maxTotal), 0, 100);
    if (hc == null || sl == null) return res.status(400).json({ error: 'INVALID_STOCK', message: '各館常態數量須為 0～50 的整數' });
    if (adv == null) return res.status(400).json({ error: 'INVALID_ADVANCE_DAYS', message: '提前預約天數須為 0～90 的整數' });
    if (max == null) return res.status(400).json({ error: 'INVALID_MAX_TOTAL', message: '兩館合計上限須為 0～100 的整數' });
    const db = getDb();
    await db.collection('systemSettings').doc('rentalStock').set({
      crashPad: { stockByGym: { 'gym-hsinchu': hc, 'gym-shilin': sl }, advanceDays: adv, maxTotal: max },
      tempNote: require('firebase-admin').firestore.FieldValue.delete(),   // 舊的臨時備註（如 11/25 士林多開一張）一併清掉
      updatedAt: new Date(), updatedBy: req.staff.id, updatedByName: req.staff.name || '',
    }, { merge: true });
    res.json({ success: true, crashPad: { stockByGym: { 'gym-hsinchu': hc, 'gym-shilin': sl }, advanceDays: adv, maxTotal: max } });
  } catch (err) { res.status(500).json({ error: 'SERVER_ERROR', message: err.message }); }
});

// 恢復程式預設（刪除自訂文件）
router.delete('/stock-settings', authenticate, requireManager, auditLog('rental.stock_settings_reset'), async (req, res) => {
  try {
    await getDb().collection('systemSettings').doc('rentalStock').delete();
    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: 'SERVER_ERROR', message: err.message }); }
});

// ── PUT /rentals/settings - 更新器材設定 ──
router.put('/settings', authenticate, requireManagerOrStation, async (req, res) => {
  try {
    const db = getDb();
    // 押金付款方式至少要有現金或轉帳其中之一，且只接受系統支援的方式
    if (req.body.depositPaymentMethods !== undefined) {
      const valid = ['cash', 'transfer', 'linepay', 'jkopay', 'taiwanpay'];
      const m = Array.isArray(req.body.depositPaymentMethods) ? req.body.depositPaymentMethods.filter(x => valid.includes(x)) : [];
      if (!m.includes('cash') && !m.includes('transfer')) return res.status(400).json({ error: 'INVALID_DEPOSIT_METHODS', message: '押金付款方式至少要保留現金或轉帳' });
      req.body.depositPaymentMethods = [...new Set(m)];
    }
    await db.collection('systemSettings').doc('rentalItems').set({
      ...req.body, updatedAt: new Date(),
    });
    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: 'SERVER_ERROR', message: err.message }); }
});

// ── POST /rentals/apply - 會員送出租借申請 ──
router.post('/apply', authenticateAny, async (req, res) => {
  try {
    const db = getDb();
    const memberId = req.member?.id || req.body.memberId;
    if (!memberId) return res.status(401).json({ error: 'UNAUTHORIZED' });

    const {
      gymId, pickupDate, returnDate, rentalType,
      items, // [{ type, quantity }]
      paymentMethod, paymentDate, bankLastFive,
    } = req.body;

    if (!gymId) return res.status(400).json({ code: 'MISSING_GYM', message: '請選擇取貨館別' });
    if (!pickupDate) return res.status(400).json({ code: 'MISSING_DATE', message: '請選擇借出日期' });
    if (!items?.length) return res.status(400).json({ code: 'MISSING_ITEMS', message: '請選擇租借項目' });

    // 取費率設定
    const settingsDoc = await db.collection('systemSettings').doc('rentalItems').get();
    const settings = settingsDoc.exists ? settingsDoc.data() : defaultSettings();

    // 月租品項（置物櫃）：驗證館別/月數 → 到期日＝借出日＋月數（後端權威）；一般器材需自帶歸還日
    const monthlyItem = (items || []).map(it => ({ it, cfg: settings[it.type] })).find(x => x.cfg && x.cfg.mode === 'monthly');
    let effReturnDate = returnDate, effRentalType = rentalType;
    if (monthlyItem) {
      const months = Number(monthlyItem.it.months) || 0;
      if (!(monthlyItem.cfg.monthlyTiers || {})[months]) return res.status(400).json({ code: 'INVALID_MONTHS', message: '請選擇有效的租借月數' });
      const gyms = monthlyItem.cfg.gyms;
      if (Array.isArray(gyms) && gyms.length && !gyms.includes(gymId)) {
        return res.status(400).json({ code: 'GYM_NOT_ALLOWED', message: `${monthlyItem.cfg.name}目前僅 ${gyms.map(g => g === 'gym-shilin' ? '士林館' : g === 'gym-hsinchu' ? '新竹館' : g).join('、')} 提供` });
      }
      effRentalType = 'monthly';
      effReturnDate = dayjs(pickupDate).add(months, 'month').format('YYYY-MM-DD');
    } else if (!returnDate) {
      return res.status(400).json({ code: 'MISSING_DATE', message: '請選擇歸還日期' });
    }

    // 計算費用（共用 helper，與修改端點同一份）
    const { isActiveTeamMember } = require('../services/teamMemberService');
    const _mDoc = await db.collection('members').doc(memberId).get();
    // 有效攀岩隊員：租金九折（單項 ≥ 100），押金不打折；**員工代申請不計折扣**（2026-12-03 使用者指示，只有會員自己申請才算）
    const isTeam = !req.staff && _mDoc.exists && isActiveTeamMember(_mDoc.data());
    const { itemsWithFee, totalRentalFee, totalDeposit } = computeRentalItems(settings, items, effRentalType, isTeam);

    // 日期規則（員工代申請可帶 overrideDates 略過）
    if (!(req.staff && req.body.overrideDates === true)) {
      const dateErr = await validateRentalPeriod(gymId, effRentalType, pickupDate, effReturnDate);
      if (dateErr) throw { code: 'RENTAL_DATE_INVALID', message: dateErr };
    }

    // 抱石墊數量管制（館員代申請可帶 overrideStock 略過）
    const padQty = itemsWithFee.filter(i => i.type === 'crashPad').reduce((sum, i) => sum + (Number(i.quantity) || 0), 0);
    let stockInfo = null;
    if (padQty > 0) {
      stockInfo = await computeCrashPadAvailability(db, { gymId, pickupDate, returnDate: effReturnDate, qty: padQty });
      if (stockInfo.controlled && stockInfo.hardBlocked) throw stockMaxError(stockInfo);   // 兩館合計硬上限：員工也不可略過
      if (stockInfo.controlled && stockInfo.blocked && !(req.staff && req.body.overrideStock === true)) throw stockBlockedError(gymId, stockInfo);
    }

    const id = `rental_${Date.now()}_${Math.random().toString(36).slice(2,6)}`;
    await db.collection('equipmentRentals').doc(id).set({
      id, memberId,
      // 家長代子女租借時，req.body.xxx 才是租借對象（子女）本人資料，優先信任明確送出的欄位
      memberName: req.body.memberName || req.member?.name || '',
      memberPhone: req.body.memberPhone || req.member?.phone || '',
      gymId, pickupDate, returnDate: effReturnDate, rentalType: effRentalType,
      items: itemsWithFee,
      totalRentalFee, totalDeposit,
      crashPadOverStock: !!(stockInfo && stockInfo.controlled && stockInfo.over),   // 超過常態數量（兩週前預約）→ 櫃檯需調度
      paymentMethod: paymentMethod || 'transfer',
      paymentDate: paymentDate || null,
      bankLastFive: bankLastFive || null,
      memberPaidAmount: req.body.paidAmount ? Number(req.body.paidAmount) : null, // 會員自填實際匯款金額
      status: 'pending',        // pending | confirmed | active | returned | cancelled
      paymentStatus: 'pending', // pending | confirmed
      depositReturned: false,
      confirmedBy: null, confirmedAt: null,
      returnedAt: null, returnedBy: null,
      createdAt: new Date(), updatedAt: new Date(),
    });

    res.status(201).json({ success: true, id, totalRentalFee, totalDeposit,
      message: monthlyItem
        ? `申請成功！月租 NT$${totalRentalFee}（到期日 ${effReturnDate}），請完成付款`
        : `申請成功！租金 NT$${totalRentalFee} + 押金 NT$${totalDeposit}，請完成付款` });
  } catch (err) {
    if (err.code) return res.status(400).json(err);
    res.status(500).json({ error: 'SERVER_ERROR', message: err.message });
  }
});

// ── GET /rentals - 員工查詢租借列表 ──
// 2026-08-08 補：原本 authenticate 即可、無權限檢查；正職個人不可（僅開放庫存管理），值班/管理員不受影響
router.get('/', authenticate, checkPermission('rentals.manage'), async (req, res) => {
  try {
    const db = getDb();
    const { status, from, to } = req.query;
    // 非 super_admin 強制只看自己館別，避免省略 gymId 就看到全館租借（含會員個資）
    const gymId = req.staff?.role === 'super_admin' ? req.query.gymId : req.staff?.gymId;
    let ref = db.collection('equipmentRentals');
    if (gymId) ref = ref.where('gymId', '==', gymId);
    if (status) ref = ref.where('status', '==', status);
    const snap = await ref.get();
    let rentals = snap.docs.map(d => ({ id: d.id, ...d.data() }));
    if (from) rentals = rentals.filter(r => r.pickupDate >= from);
    if (to) rentals = rentals.filter(r => r.pickupDate <= to);
    rentals.sort((a, b) => a.pickupDate.localeCompare(b.pickupDate));
    res.json({ rentals });
  } catch (err) { res.status(500).json({ error: 'SERVER_ERROR', message: err.message }); }
});

// ── GET /rentals/my - 會員查自己的申請 ──
router.get('/my', authenticateAny, async (req, res) => {
  try {
    const db = getDb();
    const memberId = req.member?.id;
    if (!memberId) return res.status(401).json({ error: 'UNAUTHORIZED' });
    const snap = await db.collection('equipmentRentals').where('memberId', '==', memberId).get();
    const rentals = snap.docs.map(d => {
      const { staffNote, ...rest } = d.data(); // 員工備註不回傳會員端
      return { id: d.id, ...rest };
    }).sort((a, b) => b.createdAt?._seconds - a.createdAt?._seconds);
    res.json({ rentals });
  } catch (err) { res.status(500).json({ error: 'SERVER_ERROR', message: err.message }); }
});

// ── GET /rentals/stats - 備貨統計（指定日期段） ──
// ── GET /rentals/crashpad-calendar?month=YYYY-MM - 抱石墊租借月曆（員工端「抱石墊月曆」分頁用）──
// 回傳該月與抱石墊有重疊的所有預約（含已歸還；不含已取消／拒絕）：每筆一個抱石墊數量。
// 以 pickupDate 單一欄位範圍查詢（借出到歸還最長約兩週，往前多撈 45 天）＋記憶體過濾，不需複合索引。
router.get('/crashpad-calendar', authenticate, async (req, res) => {
  try {
    const month = String(req.query.month || dayjs().format('YYYY-MM'));
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) return res.status(400).json({ error: 'INVALID_MONTH', message: '月份格式不正確（YYYY-MM）' });
    const monthStart = `${month}-01`;
    const monthEnd = dayjs(monthStart).endOf('month').format('YYYY-MM-DD');
    const lo = dayjs(monthStart).subtract(45, 'day').format('YYYY-MM-DD');
    const snap = await getDb().collection('equipmentRentals').where('pickupDate', '>=', lo).where('pickupDate', '<=', monthEnd).get();
    const rows = [];
    for (const d of snap.docs) {
      const r = d.data();
      if (!['pending', 'confirmed', 'active', 'returned'].includes(r.status)) continue;
      if (!r.pickupDate || !r.returnDate) continue;
      // 已登記歸還的以「系統登記的歸還日」（returnedAt 的台灣日期）為準，不用原定歸還日（2026-11-28 使用者要求；
      // 例：邱敬㨗原定 11/30、11/28 已歸還 → 月曆只到 11/28）。不早於借出日。
      const returnDate = effectiveReturnDate(r);
      if (returnDate < monthStart) continue;
      const pad = (r.items || []).find(i => i.type === 'crashPad');
      const qty = pad ? Number(pad.quantity) || 0 : 0;
      if (!qty) continue;
      rows.push({ id: d.id, gymId: r.gymId, memberName: r.memberName || '', quantity: qty, pickupDate: r.pickupDate, returnDate, plannedReturnDate: r.returnDate, status: r.status, overStock: !!r.crashPadOverStock });
    }
    rows.sort((a, b) => a.pickupDate.localeCompare(b.pickupDate));
    res.json({ month, rentals: rows });
  } catch (err) { res.status(500).json({ error: 'SERVER_ERROR', message: err.message }); }
});

router.get('/stats', authenticate, async (req, res) => {
  try {
    const db = getDb();
    const { gymId, from, to } = req.query;
    const fromDate = from || dayjs().format('YYYY-MM-DD');
    const toDate = to || dayjs().add(14, 'day').format('YYYY-MM-DD');

    let ref = db.collection('equipmentRentals')
      .where('status', 'in', ['pending', 'confirmed', 'active', 'returned']);   // 含已歸還：逐日占用要把已歸還的（借出日～系統登記歸還日）算進去
    if (gymId) ref = ref.where('gymId', '==', gymId);
    const snap = await ref.get();

    // 找出在查詢日期段內有重疊的租借
    const overlapping = snap.docs.map(d => d.data()).filter(r =>
      r.pickupDate <= toDate && effectiveReturnDate(r) >= fromDate
    );

    // 統計每種器材「期間內逐日最高同時占用張數」（2026-11-20 修正：原本是把重疊預約的張數直接加總，
    // 不是同時出借數）。占用區間同數量管制：[借出日當天, 歸還日當天]（含歸還當天，當天無法再借出）；逾期未還的至少占到今天。
    const todayStr = dayjs().format('YYYY-MM-DD');
    const winEnd = dayjs(toDate).add(1, 'day').format('YYYY-MM-DD');   // 查詢區間 [fromDate, toDate] 的結束（不含）
    const stats = {};
    overlapping.forEach(r => {
      const { start, end } = occupiedRange(r, todayStr);
      const lo = start > fromDate ? start : fromDate, hi = end < winEnd ? end : winEnd;
      r.items?.forEach(item => {
        if (!stats[item.type]) stats[item.type] = { name: item.name, type: item.type, total: 0, sumQuantity: 0, records: [], _all: {}, _gym: {} };
        const st = stats[item.type];
        const n = Number(item.quantity) || 0;
        st.sumQuantity += n;
        st.records.push({ memberName: r.memberName, quantity: n, pickupDate: r.pickupDate, returnDate: effectiveReturnDate(r), plannedReturnDate: r.returnDate, status: r.status, gymId: r.gymId, crashPadOverStock: !!r.crashPadOverStock });
        for (let d = dayjs(lo); d.format('YYYY-MM-DD') < hi; d = d.add(1, 'day')) {
          const k = d.format('YYYY-MM-DD');
          st._all[k] = (st._all[k] || 0) + n;
          (st._gym[r.gymId] = st._gym[r.gymId] || {})[k] = ((st._gym[r.gymId] || {})[k] || 0) + n;
        }
      });
    });
    const stockCfg = (await getRentalStockConfig(db)).crashPad;
    Object.values(stats).forEach(st => {
      st.total = Math.max(0, ...Object.values(st._all));                 // 兩館（或所選館別）逐日最高同時占用
      st.peakByGym = Object.fromEntries(Object.entries(st._gym).map(([g, m]) => [g, Math.max(0, ...Object.values(m))]));
      if (st.type === 'crashPad') st.stock = { byGym: stockCfg.stockByGym, maxTotal: stockCfg.maxTotal };
      delete st._all; delete st._gym;
    });

    // 待取件（今天要取的）
    const today = dayjs().format('YYYY-MM-DD');
    const pickupToday = overlapping.filter(r => r.status !== 'returned' && r.pickupDate === today);
    const returnToday = overlapping.filter(r => r.status !== 'returned' && r.returnDate === today);

    res.json({ stats: Object.values(stats), pickupToday, returnToday, from: fromDate, to: toDate, total: overlapping.length });
  } catch (err) { res.status(500).json({ error: 'SERVER_ERROR', message: err.message }); }
});

// ── POST /rentals/:id/confirm - 確認收款/取件 ──
router.post('/:id/confirm', authenticate, checkPermission('rentals.manage'), async (req, res) => {
  try {
    const db = getDb();
    const ref = db.collection('equipmentRentals').doc(req.params.id);
    const snap = await ref.get();
    const r = snap.exists ? snap.data() : {};
    if (blockOtherGym(req, res, r.gymId)) return;  // 跨館檢查：只能確認自己館的租借
    // 管理員可編輯備註（選填；留空不動既有值）
    const noteUpdate = req.body.staffNote != null ? { staffNote: String(req.body.staffNote).trim() } : {};
    await ref.update({
      paymentStatus: 'confirmed', status: 'active', ...noteUpdate,
      confirmedBy: req.staff.id, confirmedByName: req.staff.name, confirmedAt: new Date(), updatedAt: new Date(),
    });
    try { await recordRentalRevenue(db, req.params.id, { staffId: req.staff.id, staffName: req.staff.name }); }
    catch (e) { console.error('器材租借記帳失敗', e.message); }
    // 押金收取（現金持有）→ 當日結帳加減項（＋押金收取，可於結帳頁編輯/移除；冪等）；非現金付款不進現金加減項
    // （2026 整併第二階段：改呼叫共用 recordDepositMovement，「非現金不記」的判斷收斂在該函式內；
    // 外層 paymentMethod==='cash' 判斷保留，避免非現金租借也被標記 depositCashAdjDone:true——
    // 萬一日後付款方式被更正為現金，仍能正確補記這筆押金收取。）
    if (Number(r.totalDeposit) > 0 && !r.depositCashAdjDone && r.paymentMethod === 'cash') {
      try {
        await require('../services/paymentRecording').recordDepositMovement({
          gymId: r.gymId, sign: '+', type: '押金收取', amount: r.totalDeposit,
          paymentMethod: r.paymentMethod,
          note: `${r.memberName || ''} 器材押金`.trim(),
        });
        await ref.update({ depositCashAdjDone: true });
      } catch (e) { console.error('押金收取寫入結帳加減項失敗', e.message); }
    }
    // 租金收取（現金持有）→ 當日結帳加減項（＋租金收取，可於結帳頁編輯/移除；冪等）；非現金付款不進現金加減項。
    // 器材租借常跨日（取件日收款、歸還日才開發票——見 §8/§9），若不在取件當下就把租金計入現金，取件
    // 當天的現金會少算這一筆，等歸還開發票那天又會透過發票統計（invAuth.byMethod）多算一次，兩天都會
    // 出現假的現金差異（2026-09-19 真實案例：士林抱石墊租借，取件今天、歸還隔幾天）。這裡寫入的
    // 「+租金收取」與 invoices.js print-record 開立這筆租金發票當下寫入的「－租金收取沖銷」互相對稱，
    // 讓取件當天與開票當天的現金各自都準確反映實際現金流入/流出，兩天結帳現金能直接拉平。
    // ⚠️ 只在「已開真列印」的館別才需要——那類館別的付款方式統計已改成「以今日開立的發票」為準（見
    // dailySettlements.js computeTodayInvoiceAuthority），租金要等歸還開票才會被算進現金、才有這個
    // 跨日落差需要補。未開真列印的館別，租金本就是用「今日 type:'rental' 交易」直接算現金（見
    // dailySettlements.js 的 `if (!invAuth.printingEnabled) addPay(...)`），取件當下就已經正確算進去，
    // 若在這裡再多寫一筆「+」會變成重複計算，讓那些館別的現金憑空多出一筆。
    if (Number(r.totalRentalFee) > 0 && !r.rentalFeeCashAdjDone && !r.feePaidOnline && r.paymentMethod === 'cash') {
      try {
        const gymDoc = await db.collection('gyms').doc(r.gymId).get();
        const printingEnabled = !!(gymDoc.exists && gymDoc.data().invoicePrintingEnabled === true);
        if (printingEnabled) {
          const itemSummary = (r.items || []).map(it => `${it.name || it.type}${it.quantity > 1 ? `×${it.quantity}` : ''}`).join('、') || '器材租借';
          await require('../services/paymentRecording').recordDepositMovement({
            gymId: r.gymId, sign: '+', type: '租金收取', amount: r.totalRentalFee,
            paymentMethod: r.paymentMethod,
            note: `${r.memberName || ''} ${itemSummary} 租金`.trim(),
          });
          await ref.update({ rentalFeeCashAdjDone: true });
        }
      } catch (e) { console.error('租金收取寫入結帳加減項失敗', e.message); }
    }
    res.json({ success: true, message: '已確認收款，器材已取件' });
  } catch (err) { res.status(500).json({ error: 'SERVER_ERROR', message: err.message }); }
});

// 退押金「現金還是轉帳退回」（2026-11-28 使用者要求每次退押金都要問）：員工在歸還／補退視窗選 body.refundMethod：
// 'cash'＝現金從抽屜退出 → 自動寫結帳加減項「－押金退還」；'transfer'＝轉帳退回 → 不寫（抽屜沒有現金流出）。
// 沒帶 refundMethod（舊版畫面）＝沿用原行為（原付款方式是現金才寫）。
const depositRefundIsCash = (r, refundMethod) => refundMethod === 'cash' ? true : (refundMethod === 'transfer' ? false : r.paymentMethod === 'cash');

// ── POST /rentals/:id/return - 歸還確認（退押金） ──
router.post('/:id/return', authenticate, checkPermission('rentals.manage'), async (req, res) => {
  try {
    const db = getDb();
    const ref = db.collection('equipmentRentals').doc(req.params.id);
    const snap = await ref.get();
    const r = snap.exists ? snap.data() : {};
    const willReturn = req.body.depositReturned !== false;
    const refundCash = depositRefundIsCash(r, req.body.refundMethod);
    await ref.update({
      status: 'returned',
      depositReturned: willReturn,
      ...(willReturn && Number(r.totalDeposit) > 0 ? { depositRefundMethod: refundCash ? 'cash' : 'transfer' } : {}),
      depositDeductNote: req.body.deductNote || null,
      returnedBy: req.staff.id, returnedByName: req.staff.name, returnedAt: new Date(), updatedAt: new Date(),
    });
    // 當場退押金（現金取出）→ 當日結帳加減項（−押金退還，部分退可於結帳頁改金額；冪等）；非現金付款不進現金加減項
    if (willReturn && Number(r.totalDeposit) > 0 && !r.depositReturnAdjDone && refundCash) {
      try {
        await require('../services/paymentRecording').recordDepositMovement({
          gymId: r.gymId, sign: '-', type: '押金退還', amount: r.totalDeposit,
          paymentMethod: 'cash',
          note: `${r.memberName || ''} 器材押金退還${req.body.deductNote ? '（' + req.body.deductNote + '）' : ''}`.trim(),
        });
        await ref.update({ depositReturnAdjDone: true });
      } catch (e) { console.error('押金退還寫入結帳加減項失敗', e.message); }
    }
    res.json({ success: true, message: '歸還已確認' });
  } catch (err) { res.status(500).json({ error: 'SERVER_ERROR', message: err.message }); }
});

// ── 器材租借開立發票（預先建立，待日後發票機串接；手動記帳版，比照課程/比賽/入場同一套）──
// 底層共用 invoiceService（sourceType:'rental'，refId=rentalId）。金額只算租金、不含押金（見 §8）。
router.get('/:id/invoices', authenticate, requireManagerOrStation, async (req, res) => {
  try {
    const db = getDb();
    const snap = await db.collection('invoiceRecords')
      .where('sourceType', '==', 'rental').where('refId', '==', req.params.id).get();
    const invoices = snap.docs.map(d => ({ id: d.id, ...d.data() }))
      .sort((a, b) => (b.issuedAt?._seconds || 0) - (a.issuedAt?._seconds || 0));
    res.json({ invoices });
  } catch (err) { res.status(500).json({ error: 'SERVER_ERROR', message: err.message }); }
});

router.post('/:id/invoices', authenticate, requireManagerOrStation, async (req, res) => {
  try {
    const db = getDb();
    const rentalDoc = await db.collection('equipmentRentals').doc(req.params.id).get();
    if (!rentalDoc.exists) return res.status(404).json({ error: 'NOT_FOUND', message: '找不到租借紀錄' });
    const r = rentalDoc.data();
    const { itemName, amount, taxId, note, issuedAt, track, number } = req.body;
    const invoiceService = require('../services/invoiceService');
    const record = await invoiceService.createInvoice(db, {
      sourceType: 'rental', refId: req.params.id,
      memberId: r.memberId, memberName: r.memberName || '',
      itemName: itemName || '器材租借費', amount: amount ?? r.totalRentalFee, taxId, note, gymId: r.gymId, issuedAt, track, number,
      staffId: req.staff.id, staffName: req.staff.name || '',
      meta: { rentalId: req.params.id },
      paymentMethod: r.paymentMethod,
    });
    res.json({ success: true, invoice: record });
  } catch (err) {
    const map = { INVALID_AMOUNT: 400, MISSING_FIELDS: 400, ALREADY_INVOICED: 400, INVALID_TRACK: 400, INVALID_NUMBER: 400, INVALID_TAX_ID: 400 };
    if (err.code && map[err.code]) return res.status(map[err.code]).json({ error: err.code, message: err.message });
    res.status(500).json({ error: 'SERVER_ERROR', message: err.message });
  }
});

router.post('/invoices/:id/void', authenticate, requireManagerOrStation, async (req, res) => {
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

// ── 抱石墊數量管制（2026-11-20）──
// 只管制抱石墊（岩盔、吊帶不管制）。各館常態數量（新竹 3、士林 4）；預約（待付款／已確認／已借出）就算占用數量，
// 已歸還、已取消不算；歸還當天**仍算占用、無法再借出**（2026-11-28 使用者更正：原本歸還當天可再借；占用區間為「借出日當天起、到歸還日當天」）。
// 同一期間占用張數（逐日取最高）加上本次要借的若超過常態數量：借出日須距今天至少 advanceDays（預設 14）天，
// 否則 400 RENTAL_STOCK_EXCEEDED；兩週以上預約者允許，但標記 crashPadOverStock 供櫃檯調度。
// 設定放獨立文件 systemSettings/rentalStock（器材設定頁儲存時整份覆蓋 rentalItems，放那裡會被洗掉）；讀不到用預設值。
const STOCK_CONTROLLED_TYPES = ['crashPad'];
// maxTotal：兩館抱石墊實體總數（硬上限 7 張）；任何一天兩館預約合計不可超過，員工也不可略過
const DEFAULT_RENTAL_STOCK = { crashPad: { stockByGym: { 'gym-hsinchu': 3, 'gym-shilin': 4 }, advanceDays: 14, maxTotal: 7 } };
const GYM_NAME = { 'gym-hsinchu': '新竹館', 'gym-shilin': '士林館' };
async function getRentalStockConfig(db) {
  try {
    const d = await db.collection('systemSettings').doc('rentalStock').get();
    const c = d.exists ? d.data() : {};
    return { crashPad: { ...DEFAULT_RENTAL_STOCK.crashPad, ...(c.crashPad || {}), stockByGym: { ...DEFAULT_RENTAL_STOCK.crashPad.stockByGym, ...((c.crashPad || {}).stockByGym || {}) } } };
  } catch (e) { return DEFAULT_RENTAL_STOCK; }
}
// 有效歸還日：已登記歸還（status:'returned'）的以「系統登記歸還日」（returnedAt 的台灣日期）為準，不用原定歸還日
// （2026-11-28 使用者要求：數量管制、備貨統計、月曆都以系統登記的已歸還日為準）；其餘用原定歸還日。不早於借出日。
function effectiveReturnDate(r) {
  if (r.status === 'returned' && r.returnedAt) {
    const t = r.returnedAt.toDate ? r.returnedAt.toDate() : new Date(r.returnedAt);
    if (!isNaN(t)) {
      const actual = new Date(t.getTime() + 8 * 3600e3).toISOString().slice(0, 10);
      return actual < r.pickupDate ? r.pickupDate : actual;
    }
  }
  return r.returnDate;
}
// 占用區間 [借出日, 結束日)＝借出日～歸還日（含歸還當天，結束日為歸還日隔天）；同日借還佔當天；已借出但逾期未還者至少佔到今天
// 已歸還的預約也算占用「借出日～系統登記歸還日」（過去的日子，備貨統計要算進去；歸還日之後的日子已釋出給別人預約）
function occupiedRange(r, today) {
  const start = r.pickupDate;
  const rd = effectiveReturnDate(r);
  let end = (rd && rd >= start) ? dayjs(rd).add(1, 'day').format('YYYY-MM-DD') : dayjs(start).add(1, 'day').format('YYYY-MM-DD');
  if (r.status === 'active' && end <= today) end = dayjs(today).add(1, 'day').format('YYYY-MM-DD');
  return { start, end };
}
async function computeCrashPadAvailability(db, { gymId, pickupDate, returnDate, qty = 0, excludeId = null }) {
  const cfg = (await getRentalStockConfig(db)).crashPad;
  const stock = Number(cfg.stockByGym[gymId]);
  const advanceDays = Number(cfg.advanceDays) || 14;
  const maxTotal = Number(cfg.maxTotal) || 7;
  const today = dayjs().format('YYYY-MM-DD');
  if (!Number.isFinite(stock) || !pickupDate) return { controlled: false };
  const reqRange = occupiedRange({ pickupDate, returnDate, status: 'pending' }, today);
  const snap = await db.collection('equipmentRentals').where('status', 'in', ['pending', 'confirmed', 'active', 'returned']).get();
  const booked = {}, bookedAll = {};   // booked：本館每日占用；bookedAll：兩館合計每日占用（硬上限用）
  snap.forEach(d => {
    if (d.id === excludeId) return;
    const r = d.data();
    if (!r.pickupDate) return;
    const n = (r.items || []).filter(i => i.type === 'crashPad').reduce((sum, i) => sum + (Number(i.quantity) || 0), 0);
    if (!n) return;
    const { start, end } = occupiedRange(r, today);
    for (let d2 = dayjs(start > reqRange.start ? start : reqRange.start); d2.format('YYYY-MM-DD') < (end < reqRange.end ? end : reqRange.end); d2 = d2.add(1, 'day')) {
      const k = d2.format('YYYY-MM-DD'); bookedAll[k] = (bookedAll[k] || 0) + n;
      if (r.gymId === gymId) booked[k] = (booked[k] || 0) + n;
    }
  });
  const peak = Math.max(0, ...Object.values(booked));
  const peakAll = Math.max(0, ...Object.values(bookedAll));
  const remaining = Math.max(0, stock - peak);
  const daysAhead = dayjs(pickupDate).diff(dayjs(today), 'day');
  const over = peak + qty > stock;
  const hardBlocked = peakAll + qty > maxTotal;
  return { controlled: true, stock, peak, remaining, qty, over, advanceDays, daysAhead, blocked: over && daysAhead < advanceDays,
    maxTotal, peakAll, remainingTotal: Math.max(0, maxTotal - peakAll), hardBlocked,
    earliestOverDate: dayjs(today).add(advanceDays, 'day').format('YYYY-MM-DD') };
}
function stockMaxError(a) {
  return { code: 'RENTAL_STOCK_MAX', availability: a,
    message: `兩館抱石墊合計僅 ${a.maxTotal} 張，該期間已被預約 ${a.peakAll} 張，最多還能再借 ${a.remainingTotal} 張（本次需 ${a.qty} 張），請減少數量或改選其他日期。` };
}
function stockBlockedError(gymId, a) {
  return { code: 'RENTAL_STOCK_EXCEEDED', availability: a,
    message: `${GYM_NAME[gymId] || gymId}抱石墊常態 ${a.stock} 張，該期間已預約 ${a.peak} 張（剩 ${a.remaining} 張），本次需 ${a.qty} 張已超過可立即借用的數量。需更多請於 ${a.advanceDays} 天前預約（借出日最早 ${a.earliestOverDate}），或減少數量／改選其他日期。` };
}

// ── 租借日期規則（2026-11-20，使用者定）──
// 週末方案：借出、歸還都須是「營業日」，且落在同一個週末區間內——借出日為週五／週六／週日，歸還日不晚於該週末後的
//   第一個週一（士林館週一不營業，順延到週二）；區間內可中途取件、中途歸還（例：週六借、週日還）。
// 七天方案：借出、歸還都須是營業日，借出到歸還最多 9 天。
// 營業日＝場館當天有營業（含每週固定休息日、臨時休館公告；與會員端「今日狀態」同一個 getGymStatusForDate）。
// 置物櫃（月租）不套用。員工代申請／修改可帶 overrideDates:true 略過（特殊情況）。
const WD_ZH = ['日', '一', '二', '三', '四', '五', '六'];
async function validateRentalPeriod(gymId, rentalType, pickupDate, returnDate) {
  if (rentalType === 'monthly') return null;
  const fmt = (d) => `${d}（週${WD_ZH[dayjs(d).day()]}）`;
  if (!pickupDate || !returnDate) return '請選擇借出日期與歸還日期';
  const pu = dayjs(pickupDate), re = dayjs(returnDate);
  if (!pu.isValid() || !re.isValid()) return '日期格式不正確';
  if (re.isBefore(pu, 'day')) return '歸還日不可早於借出日';
  let limitErr = null;
  if (rentalType === 'weekend') {
    const wd = pu.day();
    if (![5, 6, 0].includes(wd)) return `週末方案的借出日須為週五、週六或週日（您選的是 ${fmt(pickupDate)}），平日借用請改選七天方案`;
    const returnWd = gymId === 'gym-shilin' ? 2 : 1;                  // 士林週一不營業→週二
    let end = pu; while (end.day() !== returnWd || !end.isAfter(pu, 'day')) end = end.add(1, 'day');
    if (re.isAfter(end, 'day')) limitErr = `週末方案最晚須於 ${fmt(end.format('YYYY-MM-DD'))} 歸還（您選的是 ${fmt(returnDate)}），超過請改選七天方案`;
  } else {
    if (re.diff(pu, 'day') > 9) limitErr = `七天方案借出到歸還最多 9 天（您選的是 ${re.diff(pu, 'day')} 天）`;
  }
  if (limitErr) return limitErr;
  const { getGymStatusForDate } = require('./gyms');
  for (const [label, d] of [['借出日', pickupDate], ['歸還日', returnDate]]) {
    let st = null;
    try { st = await getGymStatusForDate(gymId, d); } catch (e) { st = null; }
    if (st && st.isOpen === false) return `${label} ${fmt(d)} ${GYM_NAME[gymId] || '該館'}不營業，無法取件／歸還，請改選營業日`;
  }
  return null;
}

// ── 共用：依設定重算品項費用（金額後端權威，供 apply/修改共用） ──
// 攀岩隊員折扣（2026-12-03 使用者指示：租金遵守隊員折扣標準——單項租金 ≥ 100 元打九折，押金不打折）：
// 與全站同一份標準（teamMemberService.applyTeamDiscount：九折、單項 ≥ 100），逐「品項小計」判斷；有折扣的品項記 listFee（原價）與 teamDiscount（折抵金額）。
function computeRentalItems(settings, items, rentalType, isTeam = false) {
  const { applyTeamDiscount } = require('../services/teamMemberService');
  const disc = (amount) => { const d = applyTeamDiscount(amount, isTeam); return d.applied ? { fee: d.discounted, listFee: amount, teamDiscount: d.discount } : { fee: amount }; };
  let totalRentalFee = 0, totalDeposit = 0;
  const itemsWithFee = items.map(item => {
    const cfg = settings[item.type];
    if (!cfg) throw { code: 'INVALID_ITEM', message: `無效的器材類型: ${item.type}` };
    // 月租品項（置物櫃）：費用查 monthlyTiers[月數]、無押金
    if (cfg.mode === 'monthly') {
      const months = Number(item.months) || 0;
      const tier = (cfg.monthlyTiers || {})[months];
      if (!tier) throw { code: 'INVALID_MONTHS', message: `無效的租借月數（${cfg.name}）` };
      const qty = item.quantity || 1;
      const dd = disc(tier * qty);
      const rentalFee = dd.fee;
      totalRentalFee += rentalFee;
      return { type: item.type, name: cfg.name, quantity: qty, months, rentalFee, ...(dd.listFee ? { listFee: dd.listFee, teamDiscount: dd.teamDiscount } : {}), deposit: 0, unitFee: tier, unitDeposit: 0, mode: 'monthly' };
    }
    const dd = disc((rentalType === 'weekend' ? cfg.weekendFee : cfg.sevenDayFee) * item.quantity);
    const rentalFee = dd.fee;
    const deposit = cfg.deposit * item.quantity;
    totalRentalFee += rentalFee;
    totalDeposit += deposit;
    return { type: item.type, name: cfg.name, quantity: item.quantity, rentalFee, ...(dd.listFee ? { listFee: dd.listFee, teamDiscount: dd.teamDiscount } : {}), deposit, unitFee: rentalType === 'weekend' ? cfg.weekendFee : cfg.sevenDayFee, unitDeposit: cfg.deposit };
  });
  return { itemsWithFee, totalRentalFee, totalDeposit };
}

// ── 共用：器材租借確認收款記帳（type:'rental'，租金不含押金；冪等 revenueRecorded）──
async function recordRentalRevenue(db, id, { staffId, staffName }) {
  const ref = db.collection('equipmentRentals').doc(id);
  const doc = await ref.get();
  if (!doc.exists) return;
  const r = doc.data();
  if (r.revenueRecorded) return;              // 冪等：已記過不重複
  const fee = Number(r.totalRentalFee) || 0;
  if (fee > 0) {
    await db.collection('transactions').add({
      type: 'rental',
      totalAmount: fee,                        // 租金（押金為保證金、不記收入）
      gymId: r.gymId,
      memberId: r.memberId || null,
      memberName: r.memberName || '',
      paymentMethod: r.feePaymentMethod || r.paymentMethod || 'cash', // 租金若已線上付款，以線上付款方式記帳（押金的付款方式另存在 paymentMethod）
      relatedType: 'equipmentRental', relatedId: id,
      notes: `器材租借：${(r.items || []).map(i => i.name).join('、')}`,
      paymentStatus: 'completed',
      recognitionDate: new Date(),             // 認列在確認收款（取件）當日
      staffId: staffId || null, staffName: staffName || null,
      createdAt: new Date(),
    });
  }
  await ref.update({ revenueRecorded: true, updatedAt: new Date() });
}

// ── POST /rentals/:id/cancel - 取消申請（會員本人限 pending/confirmed；員工亦可） ──
router.post('/:id/cancel', authenticateAny, async (req, res) => {
  try {
    const db = getDb();
    const doc = await db.collection('equipmentRentals').doc(req.params.id).get();
    if (!doc.exists) return res.status(404).json({ error: 'NOT_FOUND' });
    const r = doc.data();
    const isStaff = !!req.staff;
    if (!isStaff) {
      const deny = await checkMemberOwnership(req.member, r.memberId, { onMissing: 403 });
      if (deny) return res.status(deny.status).json(deny.body);
    }
    if (!['pending', 'confirmed'].includes(r.status)) {
      return res.status(400).json({ error: 'INVALID_STATUS', message: '器材已取件或已結案，無法取消（請洽櫃檯辦理歸還）' });
    }
    await doc.ref.update({
      status: 'cancelled', cancelledAt: new Date(),
      cancelledBy: isStaff ? (req.staff.name || req.staff.id) : 'member',
      updatedAt: new Date(),
    });
    // 租金已線上付款 → 標記該筆付款「需退款」，員工端待辦會列出（可自動／手動退款）；退款時才沖回營收
    if (r.feePaidOnline && r.paymentId) {
      try {
        await db.collection('payments').doc(r.paymentId).update({ needsRefund: true, businessError: 'rental_cancelled', updatedAt: new Date() });
      } catch (e) { console.error('[租借取消] 標記線上付款需退款失敗:', r.paymentId, e.message); }
    }
    // 作廢連動的 pending 轉帳單（避免殘留在待收款）
    try {
      const ts = await db.collection('transferRecords').where('refId', '==', req.params.id).get();
      const batch = db.batch();
      ts.docs.filter(d => d.data().status === 'pending')
        .forEach(d => batch.update(d.ref, { status: 'void', voidReason: 'rental_cancelled', updatedAt: new Date() }));
      await batch.commit();
    } catch (e) {}

    // 取消自動連動作廢發票（§4.1.3，承商品銷售/入場擴及租借；比照同一套模式）：租借發票在「確認歸還」
    // 才開立（此時器材尚未取件，時間順序上絕不可能已有發票），此處查詢天生 no-op，接上純為完整性/未來
    // 業務規則若調整時的保險；同樣依 invoicePrintingEnabled 把關、與其餘流程一致。
    let invoiceVoided = false;
    const { isInvoicePrintingEnabled, voidRealInvoiceIfIssued } = require('./invoices');
    if (await isInvoicePrintingEnabled(db, r.gymId)) {
      const actorId = isStaff ? req.staff.id : null;
      const actorName = isStaff ? req.staff.name : (r.memberName || '會員自助取消');
      try {
        const invoiceService = require('../services/invoiceService');
        const legacyInv = await invoiceService.getActiveInvoice(db, 'rental', req.params.id);
        if (legacyInv) { await invoiceService.voidInvoice(db, legacyInv.id, actorId, actorName, '租借取消自動作廢'); invoiceVoided = true; }
      } catch (e) { console.error('[租借取消連動作廢-手動記帳發票]', e.message); }
      try {
        const realInv = await voidRealInvoiceIfIssued(db, { sourceType: 'rental', refId: req.params.id }, actorId, actorName, '租借取消自動作廢');
        if (realInv) invoiceVoided = true;
      } catch (e) { console.error('[租借取消連動作廢-真實發票]', e.message); }
    }

    res.json({ success: true, message: `租借申請已取消${invoiceVoided ? '（發票已自動作廢）' : ''}`, invoiceVoided });
  } catch (err) {
    if (err.code) return res.status(400).json(err);
    res.status(500).json({ error: 'SERVER_ERROR', message: err.message });
  }
});

// ── PUT /rentals/:id - 修改申請（會員限 pending；員工限 pending/confirmed）費用後端重算 ──
router.put('/:id', authenticateAny, async (req, res) => {
  try {
    const db = getDb();
    const doc = await db.collection('equipmentRentals').doc(req.params.id).get();
    if (!doc.exists) return res.status(404).json({ error: 'NOT_FOUND' });
    const r = doc.data();
    const isStaff = !!req.staff;
    if (!isStaff) {
      const deny = await checkMemberOwnership(req.member, r.memberId, { onMissing: 403 });
      if (deny) return res.status(deny.status).json(deny.body);
      if (r.status !== 'pending') return res.status(400).json({ error: 'INVALID_STATUS', message: '館方已確認收款，如需修改請洽櫃檯' });
    } else if (!['pending', 'confirmed'].includes(r.status)) {
      return res.status(400).json({ error: 'INVALID_STATUS', message: '器材已取件或已結案，無法修改' });
    }
    const pickupDate = req.body.pickupDate || r.pickupDate;
    let returnDate = req.body.returnDate || r.returnDate;
    let rentalType = req.body.rentalType || r.rentalType;
    const items = Array.isArray(req.body.items) && req.body.items.length ? req.body.items : r.items.map(i => ({ type: i.type, quantity: i.quantity, months: i.months }));
    if (!pickupDate) return res.status(400).json({ code: 'MISSING_DATE', message: '請選擇借出日期' });
    const settingsDoc = await db.collection('systemSettings').doc('rentalItems').get();
    const settings = settingsDoc.exists ? settingsDoc.data() : defaultSettings();
    // 月租品項（置物櫃）：到期日＝借出日＋月數（後端權威）；一般器材需自帶歸還日
    const monthlyItem = (items || []).map(it => ({ it, cfg: settings[it.type] })).find(x => x.cfg && x.cfg.mode === 'monthly');
    if (monthlyItem) {
      rentalType = 'monthly';
      returnDate = dayjs(pickupDate).add(Number(monthlyItem.it.months) || 0, 'month').format('YYYY-MM-DD');
    } else if (!returnDate) {
      return res.status(400).json({ code: 'MISSING_DATE', message: '請選擇歸還日期' });
    }
    const { isActiveTeamMember } = require('../services/teamMemberService');
    const _mDoc = await db.collection('members').doc(r.memberId).get();
    // 會員自己修改：依目前隊員身分；員工修改：不新給折扣，但會員自己申請時已有的折扣沿用（原單任一品項有 teamDiscount 就保留），避免員工改單時折扣被悄悄拿掉
    const isTeam = req.staff
      ? (r.items || []).some(i => i.teamDiscount > 0)
      : (_mDoc.exists && isActiveTeamMember(_mDoc.data()));
    const { itemsWithFee, totalRentalFee, totalDeposit } = computeRentalItems(settings, items, rentalType, isTeam);
    if (!(isStaff && req.body.overrideDates === true)) {
      const dateErr = await validateRentalPeriod(r.gymId, rentalType, pickupDate, returnDate);
      if (dateErr) throw { code: 'RENTAL_DATE_INVALID', message: dateErr };
    }
    const padQty = itemsWithFee.filter(i => i.type === 'crashPad').reduce((sum, i) => sum + (Number(i.quantity) || 0), 0);
    let stockInfo = null;
    if (padQty > 0) {
      stockInfo = await computeCrashPadAvailability(db, { gymId: r.gymId, pickupDate, returnDate, qty: padQty, excludeId: doc.id });
      if (stockInfo.controlled && stockInfo.hardBlocked) throw stockMaxError(stockInfo);
      if (stockInfo.controlled && stockInfo.blocked && !(isStaff && req.body.overrideStock === true)) throw stockBlockedError(r.gymId, stockInfo);
    }
    await doc.ref.update({
      pickupDate, returnDate, rentalType,
      items: itemsWithFee, totalRentalFee, totalDeposit,
      crashPadOverStock: !!(stockInfo && stockInfo.controlled && stockInfo.over),
      editedAt: new Date(), editedBy: isStaff ? (req.staff.name || req.staff.id) : 'member',
      updatedAt: new Date(),
    });
    res.json({ success: true, totalRentalFee, totalDeposit, message: `已更新申請（租金 NT$${totalRentalFee} + 押金 NT$${totalDeposit}）` });
  } catch (err) {
    if (err.code) return res.status(400).json(err);
    res.status(500).json({ error: 'SERVER_ERROR', message: err.message });
  }
});

// ── POST /rentals/:id/return-deposit - 退回押金（歸還後補退；退畢租借結案進歷史） ──
router.post('/:id/return-deposit', authenticate, checkPermission('rentals.manage'), async (req, res) => {
  try {
    const db = getDb();
    const doc = await db.collection('equipmentRentals').doc(req.params.id).get();
    if (!doc.exists) return res.status(404).json({ error: 'NOT_FOUND' });
    const r = doc.data();
    if (r.status !== 'returned') return res.status(400).json({ error: 'INVALID_STATUS', message: '器材尚未歸還，請先確認歸還' });
    if (r.depositReturned) return res.status(400).json({ error: 'ALREADY_RETURNED', message: '押金已退回' });
    const refundCash = depositRefundIsCash(r, req.body && req.body.refundMethod);
    await doc.ref.update({
      depositReturned: true,
      ...(Number(r.totalDeposit) > 0 ? { depositRefundMethod: refundCash ? 'cash' : 'transfer' } : {}),
      depositReturnedBy: req.staff.name || req.staff.id, depositReturnedAt: new Date(), updatedAt: new Date(),
    });
    // 補退押金（現金取出）→ 當日結帳加減項（−押金退還，部分退可於結帳頁改金額；冪等）；非現金付款不進現金加減項
    if (Number(r.totalDeposit) > 0 && !r.depositReturnAdjDone && refundCash) {
      try {
        await require('../services/paymentRecording').recordDepositMovement({
          gymId: r.gymId, sign: '-', type: '押金退還', amount: r.totalDeposit,
          paymentMethod: 'cash',
          note: `${r.memberName || ''} 器材押金退還${r.depositDeductNote ? '（' + r.depositDeductNote + '）' : ''}`.trim(),
        });
        await doc.ref.update({ depositReturnAdjDone: true });
      } catch (e) { console.error('押金退還寫入結帳加減項失敗', e.message); }
    }
    res.json({ success: true, message: `押金 NT$${r.totalDeposit} 已退回，租借結案` });
  } catch (err) { res.status(500).json({ error: 'SERVER_ERROR', message: err.message }); }
});

// ── PUT /rentals/:id/staff-note - 員工備註（會員看不到；/my 已剔除） ──
router.put('/:id/staff-note', authenticate, checkPermission('rentals.manage'), async (req, res) => {
  try {
    const db = getDb();
    await db.collection('equipmentRentals').doc(req.params.id).update({
      staffNote: String(req.body.staffNote || ''),
      staffNoteBy: req.staff.name || req.staff.id, staffNoteAt: new Date(), updatedAt: new Date(),
    });
    res.json({ success: true, message: '備註已儲存' });
  } catch (err) { res.status(500).json({ error: 'SERVER_ERROR', message: err.message }); }
});

// 押金可用付款方式（管理員可在「器材費率設定」調整；預設只能現金或轉帳，不收線上付款，退押金也只退現金／轉帳）
const DEFAULT_DEPOSIT_METHODS = ['cash', 'transfer'];
const ONLINE_METHODS = ['linepay', 'jkopay', 'taiwanpay'];
function depositMethodsOf(settings) {
  const m = settings?.depositPaymentMethods;
  return Array.isArray(m) && m.length ? m : DEFAULT_DEPOSIT_METHODS;
}
function defaultSettings() {
  return {
    depositPaymentMethods: DEFAULT_DEPOSIT_METHODS,
    crashPad: { name: '抱石墊', weekendFee: 400, sevenDayFee: 800, deposit: 1000, description: 'MadRock 兩折式 120×90×12.5cm', active: true },
    helmet:   { name: '岩盔',   weekendFee: 100, sevenDayFee: 200, deposit: 500,  description: '攀岩安全帽', active: true },
    harness:  { name: '攀岩吊帶', weekendFee: 100, sevenDayFee: 200, deposit: 500, description: '攀岩吊帶', active: true },
    // 置物櫃：月租制（1/3/6 月）、無押金、限士林館；到期日＝借出日＋月數
    locker:   { name: '置物櫃', mode: 'monthly', monthlyTiers: { 1: 120, 3: 350, 6: 600 }, deposit: 0, gyms: ['gym-shilin'], description: '月租置物櫃', active: true },
  };
}

module.exports = router;
module.exports.recordRentalRevenue = recordRentalRevenue;
module.exports.depositMethodsOf = depositMethodsOf;
module.exports.ONLINE_METHODS = ONLINE_METHODS;
