/**
 * 線上付款每日彙整通知（每日 09:00 排程呼叫）
 *
 * 把「昨天」會員線上付款成功的課程費、比賽報名費、體驗預約（含課程分期各期）彙整成一則站內通知：
 *   ‧ 各館館長：只看到自己館的明細
 *   ‧ 超級管理員：一則涵蓋兩館
 * 沒有任何線上付款就不發。同一天只發一次（記在 onlinePaymentDigests/{日期}）。
 * 付款成功本身是系統自動完成、不需要人工確認，所以這則只是「知道有這些收款」的彙整，不是待辦。
 */
const dayjs = require('dayjs');
const { getDb } = require('../config/firebase');

const GYM_NAME = { 'gym-hsinchu': '新竹館', 'gym-shilin': '士林館' };
const TYPE_LABEL = { course: '課程費', competition: '比賽報名費', installment: '課程分期', experience: '體驗預約' };
const MAX_LINES = 8;

async function collectDigest(dateStr, { includeMock = false } = {}) {
  const db = getDb();
  const start = dayjs(dateStr).startOf('day').toDate();
  const end = dayjs(dateStr).endOf('day').toDate();
  const snap = await db.collection('payments').where('paidAt', '>=', start).where('paidAt', '<=', end).get();
  const rows = [];
  for (const d of snap.docs) {
    const p = d.data();
    if (p.status !== 'paid' && p.status !== 'refunded') continue;
    if (!includeMock && p.provider === 'mock') continue;
    if (!TYPE_LABEL[p.orderType]) continue;
    if (p.orderType === 'installment') { // 只彙整課程分期（定期票分期不在此列）
      const plan = p.orderRef?.planId ? await db.collection('installmentPlans').doc(p.orderRef.planId).get() : null;
      if (!plan?.exists || plan.data().relatedType !== 'course') continue;
    }
    rows.push({ gymId: p.gymId || null, type: p.orderType, amount: Number(p.amount) || 0, member: p.memberName || '', provider: p.provider, refunded: p.status === 'refunded' });
  }
  return rows;
}

function summarize(rows) {
  const live = rows.filter(r => !r.refunded);
  const byType = {};
  live.forEach(r => { const k = TYPE_LABEL[r.type]; byType[k] = byType[k] || { n: 0, sum: 0 }; byType[k].n++; byType[k].sum += r.amount; });
  const total = live.reduce((s, r) => s + r.amount, 0);
  const head = Object.entries(byType).map(([k, v]) => `${k} ${v.n} 筆 NT$${v.sum.toLocaleString()}`).join('、');
  const lines = live.slice(0, MAX_LINES).map(r => `${r.member || '會員'}・${TYPE_LABEL[r.type]}・NT$${r.amount.toLocaleString()}`);
  const more = live.length > MAX_LINES ? `…另 ${live.length - MAX_LINES} 筆` : '';
  return { count: live.length, total, text: `${head}（合計 NT$${total.toLocaleString()}）\n${lines.join('\n')}${more ? '\n' + more : ''}` };
}

async function sendOnlinePaymentDigest({ date = dayjs().subtract(1, 'day').format('YYYY-MM-DD'), notify = null, includeMock = false } = {}) {
  const db = getDb();
  const ref = db.collection('onlinePaymentDigests').doc(date);
  if ((await ref.get()).exists) return { skipped: 'already-sent', date };
  const rows = await collectDigest(date, { includeMock });
  const live = rows.filter(r => !r.refunded);
  if (!live.length) { await ref.set({ date, count: 0, sentAt: new Date() }); return { date, count: 0 }; }
  const send = notify || (async (p) => require('./notificationService').notifyRoleInGym(p));
  const label = dayjs(date).format('M/D');
  // 各館館長
  const gyms = [...new Set(live.map(r => r.gymId).filter(Boolean))];
  for (const gymId of gyms) {
    const s = summarize(rows.filter(r => r.gymId === gymId));
    await send({ gymId, role: 'gym_manager', type: 'online_payment_digest',
      title: `💳 ${GYM_NAME[gymId] || gymId} ${label} 線上付款彙整（${s.count} 筆）`, body: s.text, referenceId: `${gymId}_${date}`, referenceType: 'online_payment_digest' });
  }
  // 超級管理員：兩館合併一則（分館列出）
  const parts = gyms.map(g => `【${GYM_NAME[g] || g}】\n${summarize(rows.filter(r => r.gymId === g)).text}`);
  const all = summarize(rows);
  await send({ gymId: null, role: 'super_admin', type: 'online_payment_digest',
    title: `💳 ${label} 線上付款彙整（共 ${all.count} 筆・NT$${all.total.toLocaleString()}）`, body: parts.join('\n\n'), referenceId: date, referenceType: 'online_payment_digest' });
  await ref.set({ date, count: all.count, total: all.total, sentAt: new Date() });
  return { date, count: all.count, total: all.total };
}

module.exports = { sendOnlinePaymentDigest, collectDigest, summarize };
