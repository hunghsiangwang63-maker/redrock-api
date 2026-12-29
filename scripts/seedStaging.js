#!/usr/bin/env node
/**
 * 測試環境（staging）資料建立腳本。
 *
 * 用途：在「獨立的 staging Firebase 專案」建立可測試的最小資料——
 *   ①從正式環境【唯讀】複製「非個資的設定」（場館、系統設定、票種、班別、補課類型、等級定義、商品），並去除機密與對外通知欄位
 *   ②手建少量測試帳號與資料（員工、館別電腦、會員、課程、卡號清冊），絕不複製任何真實會員／交易／發票
 *
 * 安全防護：
 *   - 寫入目標必須是專案 ID 含 "staging" 的專案，否則直接中止（不可能誤寫正式環境）。
 *   - 正式環境只用來讀取設定集合，且金流金鑰（paymentSettings 內的 ecpay／linePay／jkoPay 金鑰）一律不複製。
 *
 * 用法（兩把金鑰檔都在 ~/Documents/RedRock/憑證/ 下，不進版控）：
 *   SRC_KEY=<正式環境金鑰.json> DST_KEY=<staging 金鑰.json> node scripts/seedStaging.js [--commit]
 *   不加 --commit 只列出將做的事（預覽）。測試帳號密碼會寫到 staging-accounts.local.txt（git-ignored，只存在本機）。
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const admin = require('firebase-admin');

const SRC_KEY = process.env.SRC_KEY;
const DST_KEY = process.env.DST_KEY;
const COMMIT = process.argv.includes('--commit');
if (!SRC_KEY || !DST_KEY) { console.error('請設定 SRC_KEY 與 DST_KEY'); process.exit(1); }
const dstJson = JSON.parse(fs.readFileSync(DST_KEY, 'utf8'));
if (!/staging/i.test(dstJson.project_id)) { console.error(`目標專案 ${dstJson.project_id} 不是 staging，中止`); process.exit(1); }
const srcJson = JSON.parse(fs.readFileSync(SRC_KEY, 'utf8'));
if (srcJson.project_id === dstJson.project_id) { console.error('來源與目標相同，中止'); process.exit(1); }

const srcApp = admin.initializeApp({ credential: admin.credential.cert(srcJson) }, 'src');
const dstApp = admin.initializeApp({ credential: admin.credential.cert(dstJson), storageBucket: `${dstJson.project_id}.firebasestorage.app` }); // default app＝staging（services 的 getDb 也用它）
const srcDb = srcApp.firestore(); const dstDb = dstApp.firestore();
dstDb.settings({ ignoreUndefinedProperties: true });

// 讓 services 使用 staging 資料庫（它們走 process.env.FIREBASE_* 初始化 default app）
process.env.FIREBASE_PROJECT_ID = dstJson.project_id;
process.env.FIREBASE_PRIVATE_KEY_ID = dstJson.private_key_id;
process.env.FIREBASE_PRIVATE_KEY = dstJson.private_key;
process.env.FIREBASE_CLIENT_EMAIL = dstJson.client_email;
process.env.FIREBASE_CLIENT_ID = dstJson.client_id;
process.env.FIREBASE_STORAGE_BUCKET = `${dstJson.project_id}.firebasestorage.app`;

const rnd = (n = 10) => crypto.randomBytes(n).toString('base64url').slice(0, n);
const accounts = [];
const log = (...a) => console.log(...a);
const write = async (col, id, data) => { if (COMMIT) await dstDb.collection(col).doc(id).set(data); };

const copyCollection = async (name, transform = (d) => d, skip = () => false) => {
  const snap = await srcDb.collection(name).get(); let n = 0;
  for (const d of snap.docs) {
    if (skip(d.id, d.data())) continue;
    await write(name, d.id, transform(d.data(), d.id)); n++;
  }
  log(`  複製 ${name}：${n} 筆`);
};

(async () => {
  log(COMMIT ? '【正式寫入 staging】' : '【預覽，未寫入】', '目標專案：', dstJson.project_id);

  // ① 設定類（非個資）
  await copyCollection('gyms', (g) => {
    const ps = g.paymentSettings || {};
    return {
      ...g,
      email: 'staging@example.invalid',            // 不寄到真實信箱
      invoicePrintingEnabled: false,               // 測試環境不接發票機
      paymentSettings: {                           // 只留匯款資訊與規則，金流金鑰一律不帶（測試用金鑰之後另外填）
        bankName: ps.bankName, bankCode: ps.bankCode, bankAccount: ps.bankAccount, bankAccountName: ps.bankAccountName,
        paymentDeadlineHours: ps.paymentDeadlineHours, refundRules: ps.refundRules, jkoPayEnabled: false,
      },
    };
  });
  await copyCollection('systemSettings', (d, id) => {
    if (id === 'paymentMethods') return { enabled: { cash: true, transfer: true, linepay: true, jkopay: true, taiwanpay: false }, onlineFlows: { entry: true, course: true, experience: true, competition: true, rental: true, pass: true, installment: true, checkin: true }, updatedAt: new Date(), note: 'staging：全部線上流程開啟供測試' };
    if (id === 'security') return { ...d, deviceBindingEnabled: false, emailVerificationEnabled: false, note: 'staging：免裝置驗證、免 Email 驗證' };
    if (id === 'experienceCourses') return { ...d, insuranceRecipientEmail: '', insuranceCcEmails: [], bankInfo: d.bankInfo };
    return d;
  }, (id) => id === 'paperTicketSeries');
  await copyCollection('passTypes');
  await copyCollection('courseCategories', (c) => ({ ...c, imageUrl: '' }));
  await copyCollection('makeupTypes');
  await copyCollection('climbLevelDefs');
  await copyCollection('products', (p) => p);

  // ② 手建測試資料
  const now = new Date();
  const mkStaff = async (id, name, email, role, gymId, extra = {}) => {
    const pw = `Stg-${rnd(8)}`;
    await write('staff', id, { id, name, email, phone: '', role, gymId, notificationEmail: '', passwordHash: await bcrypt.hash(pw, 10), isActive: true, createdAt: now, updatedAt: now, ...extra });
    accounts.push(`員工 ${role.padEnd(11)} ${email}  密碼 ${pw}  (${name}${gymId ? '，' + gymId : ''})`);
  };
  await mkStaff('staging-admin', '測試管理員', 'admin@staging.test', 'super_admin', null);
  await mkStaff('staging-mgr-hc', '測試館長（新竹）', 'manager-hc@staging.test', 'gym_manager', 'gym-hsinchu');
  await mkStaff('staging-coach-hc', '測試教練（新竹）', 'coach-hc@staging.test', 'part_time', 'gym-hsinchu', { coachAliases: ['測教'] });
  await mkStaff('staging-full-sl', '測試正職（士林）', 'full-sl@staging.test', 'full_time', 'gym-shilin');

  for (const [id, gymId, name, email] of [['station-hsinchu', 'gym-hsinchu', '新竹館電腦(測試)', 'station-hc@staging.test'], ['station-shilin', 'gym-shilin', '士林館電腦(測試)', 'station-sl@staging.test']]) {
    const pw = `Stg-${rnd(8)}`;
    await write('stations', id, { id, name, gymId, gymName: gymId === 'gym-hsinchu' ? '新竹館' : '士林館', isActive: true, createdAt: now, updatedAt: now, email, passwordHash: await bcrypt.hash(pw, 10), loginFailCount: 0 });
    accounts.push(`館別電腦              ${email}  密碼 ${pw}  (${name})`);
  }

  // 會員：用正式的 createMember（走一般建立流程），再補簽署與墜測
  const memberService = COMMIT ? require('../src/services/memberService') : null;
  const fallTestService = COMMIT ? require('../src/services/fallTestService') : null;
  const members = [
    { key: '成人', name: '測試成人', phone: '0900000001', email: 'adult@staging.test', birthday: '1990-05-05', gender: 'male' },
    { key: '學生', name: '測試學生', phone: '0900000002', email: 'student@staging.test', birthday: '2006-03-03', gender: 'female' },
    { key: '外籍', name: 'Test Foreigner', phone: '+34622660168', email: 'foreign@staging.test', birthday: '1985-11-26', gender: 'male' },
    { key: '家長', name: '測試家長', phone: '0900000003', email: 'parent@staging.test', birthday: '1984-01-01', gender: 'female' },
  ];
  const created = {};
  if (COMMIT) {
    for (const m of members) {
      const pw = `Stg-${rnd(8)}`;
      const mem = await memberService.createMember({ name: m.name, phone: m.phone, email: m.email, birthday: m.birthday, gender: m.gender }, 'staging-admin');
      await dstDb.collection('members').doc(mem.id).update({ passwordHash: await bcrypt.hash(pw, 10), emailVerified: true });
      created[m.key] = mem.id;
      accounts.push(`會員 ${m.key.padEnd(4)}  帳號(手機) ${m.phone}  密碼 ${pw}  (${m.name})`);
    }
    // 家長名下的孩子（家庭成員）
    const kid = await memberService.createMember({ name: '測試孩子', phone: members[3].phone, birthday: '2018-06-06', gender: 'male' }, 'staging-admin', { isChildAccount: true, parentMemberId: created['家長'] });
    created['孩子'] = kid.id;
    accounts.push(`會員 孩子  （家長「測試家長」名下的家庭成員，用家長帳號操作）`);
    // 簽署與墜測（讓測試帳號可以直接入場）
    for (const id of Object.values(created)) {
      await dstDb.collection('waivers').doc(id).set({ memberId: id, isComplete: true, memberSignedAt: now, memberSignedBy: 'seed', source: 'seed', contentSnapshot: { zh: '（測試環境自動建立）' }, createdAt: now }, { merge: true });
      await dstDb.collection('fallTestSignatures').doc(`seed-${id}`).set({ id: `seed-${id}`, memberId: id, source: 'seed', watchPercent: 100, createdAt: now });
      await fallTestService.recordFallTestResult({ memberId: id, result: 'passed', notes: 'staging seed', staffId: 'staging-admin', staffName: '測試管理員', gymId: 'gym-hsinchu' });
      await memberService.refreshBlockStatus(id).catch(() => {});
    }
  } else { log('  （預覽）將建立會員：', members.map(m => m.name).join('、'), '＋ 測試孩子'); }

  // 課程：新竹一個週課（下週三起 8 堂）
  if (COMMIT) {
    const courseService = require('../src/services/courseService');
    const dayjs = require('dayjs');
    const cat = (await dstDb.collection('courseCategories').where('isActive', '==', true).limit(1).get()).docs[0];
    let start = dayjs().add(1, 'day'); while (start.day() !== 3) start = start.add(1, 'day');
    const course = await courseService.createCourse({ gymId: 'gym-hsinchu', staffId: 'staging-admin', data: {
      name: '測試週課（週三）', type: 'weekly', gymId: 'gym-hsinchu', categoryId: cat ? cat.id : null, instructor: '測教',
      startDate: start.format('YYYY-MM-DD'), endDate: start.add(49, 'day').format('YYYY-MM-DD'), weekdays: [3], startTime: '19:00', endTime: '20:30',
      maxStudents: 8, pricePerSession: 500, totalSessions: 8, durationMinutes: 90 } });
    await courseService.createWeeklySessions({ courseId: course.id, gymId: 'gym-hsinchu', staffId: 'staging-admin', confirm: true });
    log('  課程：測試週課（週三）', course.id);
    // 卡號清冊（轉入優惠卡／黑卡綁定用）
    for (const [no, type] of [['D24-9001', 'discount'], ['D24-9002', 'discount'], ['AT21-9001', 'black'], ['AT21-9002', 'black']]) {
      await dstDb.collection('physicalCardRegistry').doc(no.replace('-', '')).set({ cardNo: no, barcode: no, cardType: type, sold: true, bound: false, createdAt: now });
    }
  }

  if (COMMIT) {
    const out = path.join(__dirname, '..', 'staging-accounts.local.txt');
    fs.writeFileSync(out, accounts.join('\n') + '\n', { mode: 0o600 });
    log('\n測試帳號清單已寫入（僅本機、git-ignored）：', out);
  }
  process.exit(0);
})().catch((e) => { console.error('失敗：', e); process.exit(1); });
