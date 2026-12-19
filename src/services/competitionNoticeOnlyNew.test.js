// 比賽賽前通知「只寄新報名」：以假資料庫驗證名單篩選與寄送行為
const test = require('node:test'); const assert = require('node:assert/strict');
const fb = require.resolve('../config/firebase');
const ts = (ms) => ({ toMillis: () => ms });
const regs = [
  { id: 'r1', competitionId: 'c', memberName: '舊1', email: 'a@x.com', status: 'confirmed', registeredAt: ts(1000) },
  { id: 'r2', competitionId: 'c', memberName: '舊2', email: 'b@x.com', status: 'confirmed', registeredAt: ts(2000) },
  { id: 'r3', competitionId: 'c', memberName: '新1', email: 'c@x.com', status: 'confirmed', registeredAt: ts(5000) },
  { id: 'r4', competitionId: 'c', memberName: '新取消', email: 'd@x.com', status: 'cancelled', registeredAt: ts(6000) },
  { id: 'r5', competitionId: 'c', memberName: '新2', email: 'C@X.com', status: 'waitlist', registeredAt: ts(7000) },   // 與 r3 同信箱（大小寫不同）去重
  { id: 'r6', competitionId: 'c', memberName: '無時間', email: 'e@x.com', status: 'confirmed' },                     // 舊資料沒有報名時間
];
let compDoc = { gymId: 'g', lastNoticeSentAt: ts(3000) }; const updates = []; const sent = [];
const fakeDb = { collection: (n) => ({
  where: () => ({ select: () => ({ get: async () => ({ docs: regs.map((r) => ({ id: r.id, data: () => { const { id, ...d } = r; return d; } })) }) }) }),
  doc: (id) => ({ get: async () => ({ exists: true, data: () => (n === 'gyms' ? { email: 'gym@x.com' } : compDoc) }), update: async (u) => { updates.push(u); } }),
}), getAll: async () => [] };
require.cache[fb] = { id: fb, filename: fb, loaded: true, exports: { getDb: () => fakeDb, COLLECTIONS: { COMPETITIONS: 'competitions', COMPETITION_REGISTRATIONS: 'competitionRegistrations' } } };
const es = require.resolve('./emailService'); const real = require(es); real.sendEmail = async (m) => { sent.push(m); return {}; };
const S = require('./competitionService');

test('只寄新報名：排除上次通知（含）以前、已取消、無報名時間者；同信箱去重', async () => {
  const all = await S.getParticipantEmails('c'); assert.deepEqual(all.map((x) => x.email).sort(), ['a@x.com', 'b@x.com', 'c@x.com', 'e@x.com']);
  const only = await S.getParticipantEmails('c', { sinceDate: ts(3000) }); assert.deepEqual(only.map((x) => x.email), ['c@x.com']);
});
test('發送 onlyNew：只寄新報名、記錄更新時間；沒有新報名時回明確錯誤；未曾發送過視同全寄', async () => {
  const r = await S.sendCompetitionNotice({ competitionId: 'c', subject: 's', html: 'h', onlyNew: true }); assert.equal(r.recipientCount, 1);
  assert.deepEqual(sent[0].bcc, ['c@x.com']); assert.ok(updates.at(-1).lastNoticeSentAt);
  compDoc = { gymId: 'g', lastNoticeSentAt: ts(99999) };
  await assert.rejects(S.sendCompetitionNotice({ competitionId: 'c', subject: 's', html: 'h', onlyNew: true }), (e) => e.code === 'NO_RECIPIENTS' && /新報名/.test(e.message));
  compDoc = { gymId: 'g' };
  const r2 = await S.sendCompetitionNotice({ competitionId: 'c', subject: 's', html: 'h', onlyNew: true }); assert.equal(r2.recipientCount, 4, '從未發送過＝全寄');
  const r3 = await S.sendCompetitionNotice({ competitionId: 'c', subject: 's', html: 'h' }); assert.equal(r3.recipientCount, 4, '不勾選＝照舊全寄');
});
