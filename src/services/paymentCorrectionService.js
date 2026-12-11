/**
 * 非入場收款事後更正（2026-12-11）：比賽報名／課程報名／體驗預約／器材租借「已確認收款」後，
 * 管理員可更正「付款方式」與「實收金額」，並同步更正帳務——
 *   ① 訂單本身（付款方式、實收金額欄位；課程另含報名總表 header）
 *   ② 轉帳單（transferRecords 的付款方式、確認金額）
 *   ③ 營收交易（transactions 的付款方式；實收金額變動時單筆交易同步調整）
 *   ④ 已開立發票的付款方式（結帳的付款方式統計以發票為準）
 *   ⑤ 當日結帳的「現金補入」類自動加減項（現金↔非現金：移除／補記；金額變動：改金額）
 *   ⑥ 該加減項所在日的結帳快照（已結帳者一併更正預期現金與差異，舊值進 revisions）
 *
 * 為什麼不需要連動後續日期的前日餘額：每日結帳的 closingCashBalance＝店員當天實際點鈔的現金，是實體事實；
 * 加減項更正只改變「預期現金」與「差異」，不改變實際點鈔，所以隔天的前日餘額不受影響。
 *
 * 已知限制（寫在 context.warnings／amountNote 讓畫面顯示）：
 *  - 實收金額只支援「比賽」與「課程（單筆付款）」；課程分期／多筆交易、體驗預約、器材租借只能更正付款方式。
 *  - 現金補入加減項靠「refId（新資料）」或「類型＋金額＋備註（舊資料）」比對，找不到不會硬改（回報 warning）。
 *  - 已開立的發票金額不會自動更正（發票是法定單據），金額變動時會提示另行作廢重開。
 */
const { v4: uuidv4 } = require('uuid');
const dayjs = require('dayjs');
const { getDb } = require('../config/firebase');
const { dateInTaiwan } = require('../utils/taiwanDate');

const PAYMENT_METHODS = ['cash', 'transfer', 'linepay', 'jkopay', 'taiwanpay'];
const PM_LABEL = { cash: '現金', transfer: '轉帳', linepay: 'LinePay', jkopay: '街口', taiwanpay: '台灣Pay' };
const KINDS = ['competition', 'course', 'experience', 'rental'];
const KIND_LABEL = { competition: '比賽報名', course: '課程報名', experience: '體驗預約', rental: '器材租借' };
const SEARCH_WINDOW_DAYS = 31; // 現金補入若當時結帳日已結帳會順延，最多往後找這麼多天

const tsToDate = (v) => {
  if (!v) return null;
  if (v.toDate) return v.toDate();
  if (v._seconds) return new Date(v._seconds * 1000);
  const d = new Date(v);
  return isNaN(d.getTime()) ? null : d;
};
const dayOf = (v) => { const d = tsToDate(v); return d ? dateInTaiwan(d) : null; };
const num = (v) => (v === null || v === undefined || v === '' ? null : Number(v));
const err = (code, message, status = 400) => { const e = new Error(message); e.code = code; e.status = status; return e; };

// ── 各類訂單的載入與欄位對應 ───────────────────────────────────────────────

async function loadCompetition(db, id) {
  const ref = db.collection('competitionRegistrations').doc(id);
  const snap = await ref.get();
  if (!snap.exists) throw err('NOT_FOUND', '找不到這筆比賽報名', 404);
  const o = snap.data();
  const compSnap = await db.collection('competitions').doc(o.competitionId).get();
  const gymId = (compSnap.exists && compSnap.data().gymId) || o.gymId || null;
  const trSnap = await db.collection('transferRecords').where('refId', '==', id).get();
  const trs = trSnap.docs.filter(d => d.data().orderType === 'competition' && d.data().status === 'confirmed');
  const tr = trs.length ? trs[0].data() : null;
  const gross = Number(o.paidAmount ?? o.memberPaidAmount ?? o.registrationFee ?? 0);
  const txSnap = await db.collection('transactions').where('relatedId', '==', id).get();
  const txs = txSnap.docs.filter(d => d.data().type === 'competition' && Number(d.data().totalAmount) > 0);
  const payDate = dayOf(o.paidAt) || dayOf(tr && tr.confirmedAt) || dateInTaiwan(new Date());
  return {
    kind: 'competition', id, db, ref, order: o, gymId,
    memberName: o.memberName || '', itemName: o.competitionName || '',
    confirmed: o.paymentStatus === 'confirmed',
    method: o.paymentMethod || null, amount: gross,
    amountEditable: true, amountNote: '實收金額含保費；營收交易記淨額（扣保費）',
    payDate, transferDocs: trs, txDocs: txs,
    txAmountFor: (newGross) => Math.max(0, Number(newGross) - Number(o.insuranceFee || 0)),
    invoiceSourceType: 'competition',
    orderUpdates: (method, amount) => ({
      ...(method ? { paymentMethod: method } : {}),
      ...(amount !== null ? { paidAmount: amount, receivedAmountOverride: null } : {}),
    }),
    adjSpecs: [{
      key: 'main', type: '現金補入', flag: null,
      amount: amount => amount,
      matchAmounts: [o.paidAmount, tr && tr.amount, tr && tr.confirmedAmount, o.registrationFee, gross],
      tokens: [o.memberName || '', o.competitionName || ''],
      note: `${o.memberName || ''} ${o.competitionName || ''}`.trim(),
    }],
    afterOrder: async () => {},
  };
}

async function loadCourse(db, id) {
  const ref = db.collection('courseEnrollments').doc(id);
  const snap = await ref.get();
  if (!snap.exists) throw err('NOT_FOUND', '找不到這筆課程報名', 404);
  const o = snap.data();
  const courseSnap = o.courseId ? await db.collection('courses').doc(o.courseId).get() : null;
  const gymId = o.gymId || (courseSnap && courseSnap.exists ? courseSnap.data().gymId : null) || null;
  const trSnap = await db.collection('transferRecords').where('refId', '==', id).get();
  const trs = trSnap.docs.filter(d => d.data().orderType === 'course' && d.data().status === 'confirmed')
    .sort((a, b) => (tsToDate(b.data().confirmedAt)?.getTime() || 0) - (tsToDate(a.data().confirmedAt)?.getTime() || 0));
  const tr = trs.length ? trs[0].data() : null;
  let header = null;
  if (o.memberId && o.courseId) {
    const h = await db.collection('courseRegistrations').where('memberId', '==', o.memberId).where('courseId', '==', o.courseId).get();
    const live = h.docs.filter(d => ['confirmed', 'waitlist'].includes(d.data().status));
    header = live.length ? live[0].data() : null;
  }
  const { resolveReceivedAmount } = require('./courseRegistrationService');
  const amount = Number(resolveReceivedAmount({
    receivedAmountOverride: o.receivedAmountOverride ?? (header && header.receivedAmountOverride) ?? null,
    confirmedAmount: tr ? tr.confirmedAmount : null,
    memberPaidAmount: o.memberPaidAmount ?? (header && header.memberPaidAmount),
    fee: o.enrollmentFee ?? (header && header.fee),
  }));
  // 營收交易以「courseId＋memberId」定位（relatedId 存課程 id）；分期或多筆交易無法對應單一付款 → 不開放金額更正
  let txs = [];
  if (o.courseId && o.memberId) {
    const t = await db.collection('transactions').where('relatedId', '==', o.courseId).get();
    txs = t.docs.filter(d => d.data().type === 'course' && d.data().memberId === o.memberId && Number(d.data().totalAmount) > 0);
  }
  const hasInstallment = txs.some(d => /分期/.test(d.data().notes || ''));
  const singleTx = txs.length === 1 && !hasInstallment;
  const deposit = Number(o.depositAmount) || 0;
  const orderName = (tr && (tr.orderName || tr.courseName)) || o.courseName || '';
  const payDate = dayOf(tr && tr.confirmedAt) || dayOf(o.paidAt) || dayOf(o.updatedAt) || dateInTaiwan(new Date());
  return {
    kind: 'course', id, db, ref, order: o, header, gymId,
    memberId: o.memberId, courseId: o.courseId,
    memberName: o.memberName || '', itemName: o.courseName || orderName,
    confirmed: o.paymentStatus === 'confirmed',
    method: o.paymentMethod || (header && header.paymentMethod) || null, amount,
    amountEditable: singleTx,
    amountNote: singleTx ? '實收金額＝單筆付款' : '此報名含分期或多筆交易，實收金額請到分期頁／報名名單逐筆處理，這裡只能更正付款方式',
    payDate, transferDocs: trs, txDocs: singleTx ? txs : [], txSkipped: !singleTx && txs.length > 0,
    txAmountFor: (newAmount) => Number(newAmount),
    invoiceSourceType: 'course',
    orderUpdates: (method, amt) => ({
      ...(method ? { paymentMethod: method } : {}),
      ...(amt !== null ? { receivedAmountOverride: amt } : {}),
    }),
    adjSpecs: [
      {
        key: 'main', type: '現金補入', flag: null,
        amount: a => Math.max(0, Number(a) - deposit),
        matchAmounts: [tr && tr.amount != null ? Math.max(0, Number(tr.amount) - deposit) : null, Math.max(0, amount - deposit), tr && tr.confirmedAmount != null ? Math.max(0, Number(tr.confirmedAmount) - deposit) : null],
        tokens: [o.memberName || ''],
        note: `${o.memberName || ''} ${orderName}`.trim(),
      },
      ...(deposit > 0 ? [{
        key: 'deposit', type: '保證金收取', flag: 'depositCollectedAdjDone', fixedAmount: deposit,
        amount: () => deposit, matchAmounts: [deposit], tokens: [o.memberName || ''],
        note: `${o.memberName || ''}（${o.courseName || ''}）`,
      }] : []),
    ],
    afterOrder: async (method, amt) => {
      if (o.memberId && o.courseId) {
        const { updateRegistrationStatusByCourseMember } = require('./courseRegistrationService');
        const u = {};
        if (method) u.paymentMethod = method;
        if (amt !== null) u.receivedAmountOverride = amt;
        if (Object.keys(u).length) await updateRegistrationStatusByCourseMember(db, o.memberId, o.courseId, u);
      }
    },
  };
}

async function loadExperience(db, id) {
  const ref = db.collection('experienceBookings').doc(id);
  const snap = await ref.get();
  if (!snap.exists) throw err('NOT_FOUND', '找不到這筆體驗預約', 404);
  const o = snap.data();
  const trSnap = await db.collection('transferRecords').where('refId', '==', id).get();
  const trs = trSnap.docs.filter(d => d.data().orderType === 'experience' && d.data().status === 'confirmed');
  const txSnap = await db.collection('transactions').where('relatedId', '==', id).get();
  const txs = txSnap.docs.filter(d => d.data().type === 'course' && Number(d.data().totalAmount) > 0); // 體驗收入交易 type 為 course
  const tr = trs.length ? trs[0].data() : null;
  return {
    kind: 'experience', id, db, ref, order: o, gymId: o.gymId || null,
    memberName: o.contactName || '', itemName: `體驗課程${o.bookingDate ? '（' + o.bookingDate + '）' : ''}`,
    confirmed: o.paymentStatus === 'confirmed' || o.status === 'confirmed',
    method: o.paymentMethod || null, amount: Number((tr && tr.confirmedAmount) ?? o.totalFee ?? 0),
    amountEditable: false, amountNote: '體驗預約的營收含保險拆分，這裡只能更正付款方式',
    payDate: dayOf(o.confirmedAt) || dayOf(tr && tr.confirmedAt) || dateInTaiwan(new Date()),
    transferDocs: trs, txDocs: txs,
    txAmountFor: (a) => Number(a), invoiceSourceType: 'experience',
    orderUpdates: (method) => ({ ...(method ? { paymentMethod: method } : {}) }),
    adjSpecs: [], afterOrder: async () => {},
  };
}

async function loadRental(db, id) {
  const ref = db.collection('equipmentRentals').doc(id);
  const snap = await ref.get();
  if (!snap.exists) throw err('NOT_FOUND', '找不到這筆器材租借', 404);
  const o = snap.data();
  const trSnap = await db.collection('transferRecords').where('refId', '==', id).get();
  const trs = trSnap.docs.filter(d => d.data().orderType === 'rental' && d.data().status === 'confirmed');
  const txSnap = await db.collection('transactions').where('relatedId', '==', id).get();
  const txs = txSnap.docs.filter(d => d.data().type === 'rental' && Number(d.data().totalAmount) > 0);
  const gymSnap = o.gymId ? await db.collection('gyms').doc(o.gymId).get() : null;
  const printing = !!(gymSnap && gymSnap.exists && gymSnap.data().invoicePrintingEnabled === true);
  const items = (o.items || []).map(it => `${it.name || it.type}${it.quantity > 1 ? `×${it.quantity}` : ''}`).join('、') || '器材租借';
  return {
    kind: 'rental', id, db, ref, order: o, gymId: o.gymId || null,
    memberName: o.memberName || '', itemName: items,
    confirmed: o.paymentStatus === 'confirmed',
    method: o.paymentMethod || null, amount: Number(o.totalRentalFee || 0),
    amountEditable: false, amountNote: '器材租金由品項計算，這裡只能更正付款方式（租金與押金的現金加減項會跟著調整）',
    payDate: dayOf(o.confirmedAt) || dateInTaiwan(new Date()),
    transferDocs: trs, txDocs: txs,
    txAmountFor: (a) => Number(a), invoiceSourceType: 'rental',
    orderUpdates: (method) => ({ ...(method ? { paymentMethod: method } : {}) }),
    adjSpecs: [
      ...(Number(o.totalRentalFee) > 0 && (printing || o.rentalFeeCashAdjDone) ? [{
        key: 'rent', type: '租金收取', flag: 'rentalFeeCashAdjDone', amount: () => Number(o.totalRentalFee),
        matchAmounts: [Number(o.totalRentalFee)], tokens: [o.memberName || ''], note: `${o.memberName || ''} ${items} 租金`.trim(),
      }] : []),
      ...(Number(o.totalDeposit) > 0 ? [{
        key: 'deposit', type: '押金收取', flag: 'depositCashAdjDone', amount: () => Number(o.totalDeposit),
        matchAmounts: [Number(o.totalDeposit)], tokens: [o.memberName || ''], note: `${o.memberName || ''} 器材押金`.trim(),
      }] : []),
    ],
    afterOrder: async () => {},
  };
}

const LOADERS = { competition: loadCompetition, course: loadCourse, experience: loadExperience, rental: loadRental };

// ── 結帳加減項搜尋與修改 ─────────────────────────────────────────────────────

/** 在該館 payDate 起算的結帳文件中，找出屬於這筆收款的「＋」自動加減項（refId 優先，其次類型＋金額＋備註） */
async function findAdjustments(db, ctx, spec) {
  if (!ctx.gymId) return [];
  const from = dayjs(ctx.payDate).subtract(1, 'day').format('YYYY-MM-DD');
  const to = dayjs(ctx.payDate).add(SEARCH_WINDOW_DAYS, 'day').format('YYYY-MM-DD');
  const snap = await db.collection('dailySettlements').where('gymId', '==', ctx.gymId).get();
  const found = [];
  const amounts = (spec.matchAmounts || []).filter(a => a !== null && a !== undefined && !isNaN(Number(a))).map(Number);
  for (const d of snap.docs) {
    const data = d.data();
    if (!data.date || data.date < from || data.date > to) continue;
    (data.deductions || []).forEach((it, idx) => {
      if (!it || it.sign !== '+' || it.type !== spec.type) return;
      const byRef = it.refId && it.refId === ctx.id;
      const byNote = !it.refId && it.auto === true
        && amounts.includes(Number(it.amount))
        && (spec.tokens || []).every(t => !t || String(it.note || '').includes(t));
      if (byRef || byNote) found.push({ docRef: d.ref, date: data.date, status: data.status, index: idx, item: it, docId: d.id });
    });
  }
  return found.sort((a, b) => a.date.localeCompare(b.date));
}

/** 對一份結帳文件套用加減項變更；已結帳者同步調整預期現金與差異（以差額法，保留原快照其他欄位），舊值進 revisions */
function applyDeductionChange(data, mutate, meta) {
  const before = Array.isArray(data.deductions) ? data.deductions : [];
  const after = mutate(before.map(x => ({ ...x })));
  const net = (list) => list.reduce((s, x) => s + ((x.sign === '+' ? 1 : -1) * (Number(x.amount) || 0)), 0);
  const delta = net(after) - net(before);
  const upd = { deductions: after, updatedAt: new Date() };
  const summary = { delta };
  if (data.status === 'settled') {
    const expOld = Number(data.expectedCashBalance) || 0;
    const expNew = expOld + delta;
    const actual = Number(data.actualCashBalance) || 0;
    const rev = Array.isArray(data.revisions) ? [...data.revisions] : [];
    rev.push({
      settledAt: data.settledAt || null, staffId: data.staffId || null, staffName: data.staffName || null,
      income: data.income || null, payment: data.payment || null, deductions: before, denominations: data.denominations || null,
      actualCashBalance: data.actualCashBalance ?? null, expectedCashBalance: data.expectedCashBalance ?? null, difference: data.difference ?? null,
      note: meta.note,
    });
    upd.expectedCashBalance = expNew;
    upd.difference = actual - expNew;
    upd.differenceAlert = Math.abs(actual - expNew) > 200;
    upd.revisions = rev;
    upd.correctionNote = `${meta.note}（預期現金 ${expOld}→${expNew}、差異 ${data.difference ?? 0}→${actual - expNew}）`;
    Object.assign(summary, { settled: true, expectedBefore: expOld, expectedAfter: expNew, differenceBefore: data.difference ?? 0, differenceAfter: actual - expNew });
  }
  return { upd, summary };
}

async function mutateSettlementDoc(db, docRef, mutate, meta, dryRun) {
  return db.runTransaction(async (tx) => {
    const cur = await tx.get(docRef);
    if (!cur.exists) return null;
    const { upd, summary } = applyDeductionChange(cur.data(), mutate, meta);
    if (!dryRun) tx.update(docRef, upd);
    return { date: cur.data().date, status: cur.data().status, ...summary };
  });
}

/** 在指定日期補記一筆加減項：該日有結帳文件（含已結帳）就併入，沒有就建立暫存 */
async function addAdjustmentOnDate(db, gymId, date, item, meta, dryRun) {
  const q = db.collection('dailySettlements').where('gymId', '==', gymId).where('date', '==', date).limit(1);
  const snap = await q.get();
  if (snap.empty) {
    // 該日沒有任何結帳文件：暫存檔只保留最近 3 天（sweepStaleSettlementDrafts），更舊的日期補一份暫存會被清掉，
    // 所以改記在今天的暫存（結帳頁會看到，並註明原收款日）；近 3 天內才直接記在原日期。
    const today = dateInTaiwan(new Date());
    const tooOld = date < dayjs(today).subtract(2, 'day').format('YYYY-MM-DD');
    const targetDate = tooOld ? today : date;
    const tItem = tooOld ? { ...item, note: `${item.note}（${date} 收款，補記）` } : item;
    if (!dryRun) {
      const sc = require('./settlementService');
      await sc.addCashAdjustment({ gymId, amount: tItem.amount, sign: tItem.sign, type: tItem.type, note: tItem.note, targetDate, refId: tItem.refId });
    }
    return { date: targetDate, status: 'none', created: true, delta: Number(item.amount), deferredFrom: tooOld ? date : null };
  }
  const r = await mutateSettlementDoc(db, snap.docs[0].ref, (list) => [...list, item], meta, dryRun);
  return r;
}

// ── 對外：讀取目前狀態 ───────────────────────────────────────────────────────

async function getContext(kind, id) {
  if (!KINDS.includes(kind)) throw err('INVALID_KIND', '不支援的收款類型');
  const db = getDb();
  const ctx = await LOADERS[kind](db, id);
  const adj = [];
  for (const spec of ctx.adjSpecs) {
    const f = await findAdjustments(db, ctx, spec);
    f.forEach(x => adj.push({ key: spec.key, type: spec.type, date: x.date, status: x.status, amount: Number(x.item.amount), byRef: !!x.item.refId }));
  }
  const invSnap = await db.collection('invoices').where('sourceType', '==', ctx.invoiceSourceType).where('refId', '==', id).where('status', '==', 'issued').get();
  const warnings = [];
  if (!ctx.confirmed) warnings.push('這筆尚未確認收款：只能更正付款方式（不動帳務），實收金額請在確認收款時填寫');
  if (ctx.txSkipped) warnings.push('此報名含分期或多筆營收交易，營收交易不會被更動');
  if (!invSnap.empty) warnings.push(`已開立 ${invSnap.size} 張發票（付款方式會同步更正；金額不會，需要的話請另行作廢重開）`);
  if (ctx.method === 'cash' && ctx.adjSpecs.length && !adj.length) warnings.push('找不到對應的現金補入加減項（可能被刪除或寫在更後面的日期）');
  return {
    kind, id, kindLabel: KIND_LABEL[kind], gymId: ctx.gymId, memberName: ctx.memberName, itemName: ctx.itemName,
    confirmed: ctx.confirmed, method: ctx.method, methodLabel: PM_LABEL[ctx.method] || ctx.method || '',
    amount: ctx.amount, amountEditable: ctx.confirmed && ctx.amountEditable, amountNote: ctx.confirmed ? ctx.amountNote : '尚未確認收款，實收金額請在確認收款時填寫', payDate: ctx.payDate,
    transactions: ctx.txDocs.map(d => ({ id: d.id, method: d.data().paymentMethod, amount: Number(d.data().totalAmount) })),
    adjustments: adj, invoices: invSnap.size, warnings,
  };
}

// ── 對外：預覽／套用更正 ─────────────────────────────────────────────────────

async function applyCorrection(kind, id, { paymentMethod, amount, reason, staff, dryRun = false }) {
  if (!KINDS.includes(kind)) throw err('INVALID_KIND', '不支援的收款類型');
  const db = getDb();
  const ctx = await LOADERS[kind](db, id);
  const unconfirmed = !ctx.confirmed; // 待收款：只改付款方式，不動帳務
  const newMethod = paymentMethod && paymentMethod !== ctx.method ? paymentMethod : null;
  if (paymentMethod && !PAYMENT_METHODS.includes(paymentMethod)) throw err('INVALID_METHOD', '付款方式不正確');
  let newAmount = null;
  if (amount !== undefined && amount !== null && amount !== '') {
    newAmount = Number(amount);
    if (isNaN(newAmount) || newAmount < 0) throw err('INVALID_AMOUNT', '實收金額需為 0 或正數');
    if (newAmount === Number(ctx.amount)) newAmount = null;
    else if (unconfirmed) throw err('AMOUNT_NOT_EDITABLE', '尚未確認收款，實收金額請在確認收款時填寫');
    else if (!ctx.amountEditable) throw err('AMOUNT_NOT_EDITABLE', ctx.amountNote);
  }
  if (!newMethod && newAmount === null) throw err('NOTHING_TO_CORRECT', '付款方式與實收金額都沒有變動');
  const reasonText = String(reason || '').trim();
  if (!dryRun && !reasonText) throw err('REASON_REQUIRED', '請填寫更正原因');

  const effMethod = newMethod || ctx.method;
  const effAmount = newAmount !== null ? newAmount : Number(ctx.amount);
  const wasCash = ctx.method === 'cash';
  const willCash = effMethod === 'cash';
  const now = new Date();
  const staffId = staff && staff.id, staffName = staff && staff.name;
  const noteBase = `${KIND_LABEL[kind]}收款更正：${[
    newMethod ? `付款方式 ${PM_LABEL[ctx.method] || ctx.method}→${PM_LABEL[newMethod]}` : null,
    newAmount !== null ? `實收 ${ctx.amount}→${newAmount}` : null,
  ].filter(Boolean).join('、')}（${staffName || ''} ${dayjs(now).format('YYYY-MM-DD')}：${reasonText}）`;
  const plan = { steps: [], warnings: [], settlements: [] };

  // ③④ 先決定帳務加減項怎麼動
  for (const spec of (unconfirmed ? [] : ctx.adjSpecs)) {
    const found = await findAdjustments(db, ctx, spec);
    const oldAmt = found.length ? Number(found[0].item.amount) : null;
    const wantAmt = spec.amount(effAmount);
    if (wasCash && !willCash) {
      if (!found.length) { plan.warnings.push(`找不到對應的「${spec.type}」加減項，未移除任何結帳項目（請確認該日結帳是否已被手動處理過）`); continue; }
      for (const f of found) {
        plan.steps.push(`移除結帳加減項「${spec.type}」${f.item.amount}（${f.date}，${f.status === 'settled' ? '已結帳' : '未結帳'}）`);
        const r = await mutateSettlementDoc(db, f.docRef, (list) => list.filter((x, i) => (f.item.id ? x.id !== f.item.id : i !== f.index)), { note: noteBase }, dryRun);
        if (r) plan.settlements.push(r);
      }
    } else if (!wasCash && willCash) {
      if (!(wantAmt > 0)) continue;
      if (found.length) { plan.warnings.push(`「${spec.type}」已有對應加減項（${found[0].date}），不重複補記`); continue; }
      const item = { id: uuidv4(), sign: '+', type: spec.type, amount: wantAmt, note: spec.note, auto: true, refId: id, correctedBy: staffId || null };
      plan.steps.push(`補記結帳加減項「${spec.type}」${wantAmt}（${ctx.payDate}）`);
      const r = await addAdjustmentOnDate(db, ctx.gymId, ctx.payDate, item, { note: noteBase }, dryRun);
      if (r) plan.settlements.push(r);
    } else if (wasCash && willCash && newAmount !== null && spec.key === 'main' && found.length && oldAmt !== wantAmt) {
      const f = found[0];
      plan.steps.push(`修改結帳加減項「${spec.type}」${oldAmt}→${wantAmt}（${f.date}，${f.status === 'settled' ? '已結帳' : '未結帳'}）`);
      const r = await mutateSettlementDoc(db, f.docRef, (list) => list.map(x => (f.item.id ? x.id === f.item.id : false) ? { ...x, amount: wantAmt, refId: x.refId || id } : x), { note: noteBase }, dryRun);
      if (r) plan.settlements.push(r);
    } else if (wasCash && willCash && newAmount !== null && spec.key === 'main' && !found.length && wantAmt > 0) {
      plan.warnings.push(`找不到對應的「${spec.type}」加減項，實收金額更正未調整結帳現金（請在結帳頁手動處理）`);
    }
    if (!dryRun && spec.flag && (wasCash !== willCash)) {
      await ctx.ref.update({ [spec.flag]: willCash, updatedAt: now });
    }
  }

  // ①② 訂單、轉帳單
  plan.steps.push('更新訂單付款方式／實收金額');
  if (!dryRun) {
    await ctx.ref.update({
      ...ctx.orderUpdates(newMethod, newAmount),
      paymentCorrectionNote: noteBase, paymentCorrectedBy: staffId || null, paymentCorrectedAt: now, updatedAt: now,
    });
    await ctx.afterOrder(newMethod, newAmount);
    for (const t of ctx.transferDocs) {
      await t.ref.update({
        ...(newMethod ? { paymentMethod: newMethod } : {}),
        ...(newAmount !== null ? { confirmedAmount: newAmount } : {}),
        correctionNote: noteBase, updatedAt: now,
      });
    }
  }
  // 待收款：同步尚未確認的轉帳單付款方式
  if (unconfirmed && newMethod) {
    const pt = await db.collection('transferRecords').where('refId', '==', id).get();
    const pend = pt.docs.filter(d => d.data().status !== 'confirmed' && d.data().status !== 'cancelled');
    if (pend.length) {
      plan.steps.push(`同步 ${pend.length} 張待確認轉帳單的付款方式`);
      if (!dryRun) for (const t of pend) await t.ref.update({ paymentMethod: newMethod, correctionNote: noteBase, updatedAt: now });
    }
  }
  // 營收交易
  if (!unconfirmed && ctx.txDocs.length) {
    plan.steps.push(`更新 ${ctx.txDocs.length} 筆營收交易`);
    if (!dryRun) {
      for (const t of ctx.txDocs) {
        const u = { correctionNote: noteBase, updatedAt: now };
        if (newMethod) u.paymentMethod = newMethod;
        if (newAmount !== null && ctx.txDocs.length === 1) u.totalAmount = ctx.txAmountFor(effAmount);
        await t.ref.update(u);
      }
    }
  }
  if (newAmount !== null && ctx.txDocs.length > 1) plan.warnings.push('有多筆營收交易，實收金額更正未調整營收交易');
  if (newAmount !== null && ctx.txSkipped) plan.warnings.push('營收交易未調整（分期或多筆）');
  // 發票付款方式
  const invSnap = unconfirmed ? { empty: true, size: 0, docs: [] } : await db.collection('invoices').where('sourceType', '==', ctx.invoiceSourceType).where('refId', '==', id).where('status', '==', 'issued').get();
  if (!invSnap.empty) {
    if (newMethod) {
      plan.steps.push(`同步 ${invSnap.size} 張發票的付款方式`);
      if (!dryRun) { const b = db.batch(); invSnap.docs.forEach(d => b.update(d.ref, { paymentMethod: newMethod, paymentMethodCorrectionNote: noteBase, updatedAt: now })); await b.commit(); }
    }
    if (newAmount !== null) plan.warnings.push('已開立的發票金額不會自動更正，需要的話請另行作廢重開');
  }

  // 稽核
  if (!dryRun) {
    const logId = uuidv4();
    await db.collection('paymentCorrections').doc(logId).set({
      id: logId, kind, orderId: id, gymId: ctx.gymId, memberName: ctx.memberName, itemName: ctx.itemName,
      before: { method: ctx.method, amount: ctx.amount }, after: { method: effMethod, amount: effAmount },
      reason: reasonText, steps: plan.steps, warnings: plan.warnings, settlements: plan.settlements,
      staffId: staffId || null, staffName: staffName || '', createdAt: now,
    });
  }
  return { dryRun, kind, id, before: { method: ctx.method, amount: ctx.amount }, after: { method: effMethod, amount: effAmount }, ...plan };
}

module.exports = { getContext, applyCorrection, PAYMENT_METHODS, KINDS, PM_LABEL };
