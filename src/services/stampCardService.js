/**
 * 小蜘蛛人集點卡（新竹，program=spider）
 *
 * 資料
 *  - stampLedger：點數流水帳，只增不改。給點 points>0、兌換 points<0；誤登用 voided 作廢（不刪除）。餘額＝未作廢流水帳加總。
 *  - stampRewards：獎品（名稱、所需點數、庫存〔null＝不控管〕、是否上架）。管理員維護，不刪除只下架。
 *
 * 規則（2026-12-23 拍板前的預設，可再調整）
 *  - 給點：任何員工帳號（教練／櫃檯／管理員）；每次 1~10 點；對象須是目前小蜘蛛人班的正式學員；原因＝表現良好／完成功課／其他（其他需備註）
 *  - 兌換：櫃檯當場兌換並交付獎品；點數須足夠；有庫存控管者同時扣庫存；以交易寫入，避免同時兌換超額
 *  - 作廢：僅管理員／館長，需填原因；作廢「給點」不可讓餘額變負；作廢「兌換」會退點並補回庫存
 *  - 點數目前不會過期
 */
const { v4: uuidv4 } = require('uuid');
const { getDb } = require('../config/firebase');
const { taiwanToday } = require('../utils/taiwanDate');
const { getProgram } = require('../config/spiderProgram');

const LEDGER = 'stampLedger';
const REWARDS = 'stampRewards';
const PROGRAM = 'spider';
const REASONS = { good: '表現良好', homework: '完成功課', other: '其他' };
const MAX_GRANT = 10;
const MAX_REDEEM_QTY = 5;
const err = (code, message, status = 400) => ({ code, message, status });

const balanceOf = (entries) => entries.filter((e) => !e.voided).reduce((s, e) => s + (e.points || 0), 0);

async function ledgerOf(db, memberId) {
  const snap = await db.collection(LEDGER).where('memberId', '==', memberId).get();
  return snap.docs.map((d) => d.data())
    .filter((e) => e.program === PROGRAM)
    .sort((a, b) => (b.createdAt?.toMillis?.() || 0) - (a.createdAt?.toMillis?.() || 0));
}

/** 一批會員的餘額（班級名單用）。 */
async function balancesFor(db, memberIds) {
  const out = {};
  memberIds.forEach((id) => { out[id] = 0; });
  for (let i = 0; i < memberIds.length; i += 10) {
    const snap = await db.collection(LEDGER).where('memberId', 'in', memberIds.slice(i, i + 10)).get();
    snap.docs.forEach((d) => { const e = d.data(); if (e.program === PROGRAM && !e.voided) out[e.memberId] = (out[e.memberId] || 0) + (e.points || 0); });
  }
  return out;
}

async function listRewards(db, { includeInactive } = {}) {
  const snap = await db.collection(REWARDS).where('program', '==', PROGRAM).get();
  return snap.docs.map((d) => d.data()).filter((r) => includeInactive || r.active)
    .sort((a, b) => (a.cost - b.cost) || String(a.name).localeCompare(String(b.name), 'zh-Hant'));
}

function validateReward(body, partial) {
  const out = {};
  if (!partial || body.name !== undefined) {
    const name = String(body.name || '').trim();
    if (!name || name.length > 40) throw err('INVALID_NAME', '獎品名稱必填（40 字內）');
    out.name = name;
  }
  if (!partial || body.cost !== undefined) {
    const cost = Number(body.cost);
    if (!Number.isInteger(cost) || cost < 1 || cost > 999) throw err('INVALID_COST', '所需點數需為 1～999 的整數');
    out.cost = cost;
  }
  if (body.stock !== undefined) {
    if (body.stock === null || body.stock === '') out.stock = null;
    else {
      const st = Number(body.stock);
      if (!Number.isInteger(st) || st < 0 || st > 9999) throw err('INVALID_STOCK', '庫存需為 0～9999 的整數，不控管請留空');
      out.stock = st;
    }
  }
  if (body.description !== undefined) out.description = String(body.description || '').slice(0, 120);
  if (body.active !== undefined) out.active = !!body.active;
  return out;
}

async function createReward(body, staff) {
  const db = getDb();
  const v = validateReward(body, false);
  const id = uuidv4();
  const doc = { id, program: PROGRAM, name: v.name, cost: v.cost, stock: v.stock === undefined ? null : v.stock, description: v.description || '', active: v.active !== false,
    createdAt: new Date(), createdBy: staff?.id || null, createdByName: staff?.name || '', updatedAt: new Date() };
  await db.collection(REWARDS).doc(id).set(doc);
  return doc;
}
async function updateReward(id, body, staff) {
  const db = getDb();
  const ref = db.collection(REWARDS).doc(id);
  const d = await ref.get();
  if (!d.exists) throw err('NOT_FOUND', '查無此獎品', 404);
  const v = validateReward(body, true);
  await ref.update({ ...v, updatedAt: new Date(), updatedBy: staff?.id || null });
  return (await ref.get()).data();
}

/** 給點：對象須是目前小蜘蛛人班的正式學員。 */
async function grant({ memberId, points, reason, note }, staff) {
  const db = getDb();
  const p = Number(points);
  if (!Number.isInteger(p) || p < 1 || p > MAX_GRANT) throw err('INVALID_POINTS', `每次給點需為 1～${MAX_GRANT} 的整數`);
  if (!REASONS[reason]) throw err('INVALID_REASON', '請選擇給點原因');
  const n = String(note || '').trim().slice(0, 100);
  if (reason === 'other' && !n) throw err('NOTE_REQUIRED', '原因選「其他」時請填備註');
  const m = await db.collection('members').doc(memberId).get();
  if (!m.exists) throw err('MEMBER_NOT_FOUND', '查無此會員', 404);
  const { hasActiveSpiderEnrollment } = require('./spiderImportService');
  if (!(await hasActiveSpiderEnrollment(db, memberId, PROGRAM))) throw err('NOT_ENROLLED', '只有目前小蜘蛛人班的正式學員可以給點');
  const prog = await getProgram(db, PROGRAM);
  const id = uuidv4();
  const e = { id, memberId, memberName: m.data().name || '', program: PROGRAM, gymId: (prog.gymIds || [])[0] || null, type: 'grant', points: p,
    reasonKey: reason, reasonLabel: REASONS[reason], note: n, date: taiwanToday(), createdAt: new Date(), createdBy: staff?.id || null, createdByName: staff?.name || '', voided: false };
  await db.collection(LEDGER).doc(id).set(e);
  return { entry: e, balance: balanceOf(await ledgerOf(db, memberId)) };
}

/** 兌換獎品：交易內再確認餘額與庫存。 */
async function redeem({ memberId, rewardId, quantity }, staff) {
  const db = getDb();
  const q = quantity === undefined ? 1 : Number(quantity);
  if (!Number.isInteger(q) || q < 1 || q > MAX_REDEEM_QTY) throw err('INVALID_QTY', `數量需為 1～${MAX_REDEEM_QTY}`);
  const mDoc = await db.collection('members').doc(memberId).get();
  if (!mDoc.exists) throw err('MEMBER_NOT_FOUND', '查無此會員', 404);
  const rRef = db.collection(REWARDS).doc(rewardId);
  const id = uuidv4();
  const result = await db.runTransaction(async (tx) => {
    const [rDoc, snap] = await Promise.all([tx.get(rRef), tx.get(db.collection(LEDGER).where('memberId', '==', memberId))]);
    if (!rDoc.exists || rDoc.data().program !== PROGRAM) throw err('REWARD_NOT_FOUND', '查無此獎品', 404);
    const r = rDoc.data();
    if (!r.active) throw err('REWARD_INACTIVE', '此獎品已下架');
    if (r.stock !== null && r.stock !== undefined && r.stock < q) throw err('OUT_OF_STOCK', `庫存不足（剩 ${r.stock}）`);
    const bal = balanceOf(snap.docs.map((d) => d.data()).filter((e) => e.program === PROGRAM));
    const need = r.cost * q;
    if (bal < need) throw err('INSUFFICIENT_POINTS', `點數不足（目前 ${bal} 點，需要 ${need} 點）`);
    const e = { id, memberId, memberName: mDoc.data().name || '', program: PROGRAM, gymId: null, type: 'redeem', points: -need,
      rewardId, rewardName: r.name, rewardCost: r.cost, quantity: q, reasonKey: 'redeem', reasonLabel: '兌換獎品', note: '', date: taiwanToday(),
      createdAt: new Date(), createdBy: staff?.id || null, createdByName: staff?.name || '', voided: false };
    tx.set(db.collection(LEDGER).doc(id), e);
    if (r.stock !== null && r.stock !== undefined) tx.update(rRef, { stock: r.stock - q, updatedAt: new Date() });
    return { entry: e, balance: bal - need };
  });
  return result;
}

/** 作廢流水帳（僅管理員）。 */
async function voidEntry(entryId, reason, staff) {
  const db = getDb();
  const why = String(reason || '').trim();
  if (!why) throw err('REASON_REQUIRED', '請填寫作廢原因');
  const ref = db.collection(LEDGER).doc(entryId);
  await db.runTransaction(async (tx) => {
    const d = await tx.get(ref);
    if (!d.exists) throw err('NOT_FOUND', '查無此紀錄', 404);
    const e = d.data();
    if (e.voided) throw err('ALREADY_VOIDED', '此紀錄已作廢');
    const snap = await tx.get(db.collection(LEDGER).where('memberId', '==', e.memberId));
    const bal = balanceOf(snap.docs.map((x) => x.data()).filter((x) => x.program === PROGRAM));
    if (e.type === 'grant' && bal - e.points < 0) throw err('WOULD_GO_NEGATIVE', '作廢後餘額會變負（這些點數已被兌換掉），請先作廢相關的兌換紀錄');
    let rDoc = null;
    if (e.type === 'redeem' && e.rewardId) rDoc = await tx.get(db.collection(REWARDS).doc(e.rewardId));
    tx.update(ref, { voided: true, voidedAt: new Date(), voidedBy: staff?.id || null, voidedByName: staff?.name || '', voidReason: why });
    if (rDoc && rDoc.exists && rDoc.data().stock !== null && rDoc.data().stock !== undefined) tx.update(rDoc.ref, { stock: rDoc.data().stock + (e.quantity || 1), updatedAt: new Date() });
  });
  return { success: true };
}

/** 單一會員：餘額、流水帳、可兌換獎品。forStaff＝含作廢與下架獎品。 */
async function memberView(db, memberId, { forStaff } = {}) {
  const all = await ledgerOf(db, memberId);
  const rewards = await listRewards(db, { includeInactive: !!forStaff });
  const { hasActiveSpiderEnrollment } = require('./spiderImportService');
  const enrolled = await hasActiveSpiderEnrollment(db, memberId, PROGRAM);
  const visible = (forStaff ? all : all.filter((e) => !e.voided)).slice(0, 60).map((e) => ({
    id: e.id, type: e.type, points: e.points, reasonLabel: e.reasonLabel, note: e.note || '', rewardName: e.rewardName || null,
    quantity: e.quantity || null, date: e.date, createdByName: forStaff ? e.createdByName : undefined,
    voided: !!e.voided, voidReason: forStaff ? (e.voidReason || null) : undefined, voidedByName: forStaff ? (e.voidedByName || null) : undefined }));
  return { program: PROGRAM, enabled: enrolled || all.length > 0, enrolled, balance: balanceOf(all), ledger: visible,
    rewards: rewards.map((r) => ({ id: r.id, name: r.name, cost: r.cost, stock: forStaff ? r.stock : undefined, active: r.active, description: r.description || '', soldOut: r.stock === 0 })) };
}

module.exports = { REASONS, MAX_GRANT, balanceOf, balancesFor, listRewards, createReward, updateReward, grant, redeem, voidEntry, memberView };
