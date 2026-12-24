/**
 * 漏結帳提醒（每日 09:00 排程呼叫）
 *
 * 規則：檢查各館「昨天往前 7 天」，某天若沒有「已結帳」(settled) 文件、但有營業跡象
 * （有未取消入場、或有非自動建立的結帳草稿、或當天有營收交易）→ 通知所有超級管理員去補結帳。
 * 沒有任何跡象（如士林週一休館）不提醒，不依賴休館設定。
 * 同一館同一天只通知一次（記在 settlementMissedNotified/{gymId}_{date}）。
 * 為什麼要提醒：漏結帳那天的現金會讓隔天結帳「前日餘額」停在更早一天，隔天現金差異剛好等於漏結那天的結餘變化。
 */
const dayjs = require('dayjs');
const { getDb } = require('../config/firebase');

const LOOKBACK_DAYS = 7;
const tw = (d) => new Date(new Date(d).getTime()); // 排程在 TZ=Asia/Taipei 執行，沿用本機日界

async function hasActivity(db, gymId, dateStr, draft) {
  if (draft && !draft.autoDraft) return 'draft';
  const start = dayjs(dateStr).startOf('day').toDate();
  const end = dayjs(dateStr).endOf('day').toDate();
  const ci = await db.collection('checkIns').where('checkedInAt', '>=', start).where('checkedInAt', '<=', end).get();
  if (ci.docs.some(d => d.data().gymId === gymId && !d.data().isCancelled)) return 'checkin';
  const tx = await db.collection('transactions').where('createdAt', '>=', start).where('createdAt', '<=', end).get();
  if (tx.docs.some(d => d.data().gymId === gymId && (d.data().totalAmount || 0) > 0)) return 'transaction';
  return null;
}

async function findMissedSettlements({ today = dayjs().format('YYYY-MM-DD'), gymIds = null } = {}) {
  const db = getDb();
  const gyms = gymIds || (await db.collection('gyms').get()).docs.map(d => d.id);
  const result = [];
  for (const gymId of gyms) {
    const snap = await db.collection('dailySettlements').where('gymId', '==', gymId).get();
    const byDate = {}; snap.docs.forEach(d => { byDate[d.data().date] = d.data(); });
    for (let i = 1; i <= LOOKBACK_DAYS; i++) {
      const date = dayjs(today).subtract(i, 'day').format('YYYY-MM-DD');
      const doc = byDate[date];
      if (doc && doc.status === 'settled') continue;
      const why = await hasActivity(db, gymId, date, doc);
      if (why) result.push({ gymId, date, why, hasDraft: !!doc });
    }
  }
  return result;
}

async function remindMissedSettlements() {
  const db = getDb();
  const missed = await findMissedSettlements();
  let notified = 0;
  const GYM_NAME = { 'gym-hsinchu': '新竹館', 'gym-shilin': '士林館' };
  for (const m of missed) {
    const ref = db.collection('settlementMissedNotified').doc(`${m.gymId}_${m.date}`);
    if ((await ref.get()).exists) continue;
    try {
      await require('./notificationService').notifyRoleInGym({
        gymId: null, role: 'super_admin', type: 'settlement_missed',
        title: `⚠️ ${GYM_NAME[m.gymId] || m.gymId} ${m.date} 尚未結帳`,
        body: `${m.date} 有營業紀錄但沒有完成結帳。請到結帳頁補結帳，否則隔天結帳的「前日餘額」會算錯、出現現金差異。`,
        referenceId: `${m.gymId}_${m.date}`, referenceType: 'settlement',
      });
      await ref.set({ gymId: m.gymId, date: m.date, why: m.why, notifiedAt: new Date() });
      notified++;
    } catch (e) { console.error('[漏結帳提醒] 通知失敗', e.message); }
  }
  return { missed: missed.length, notified };
}

module.exports = { findMissedSettlements, remindMissedSettlements };
