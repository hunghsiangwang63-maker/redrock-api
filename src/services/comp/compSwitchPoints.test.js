// 切換點測試：舊模式行為不變、新模式改讀新資料庫。
const test = require('node:test'); const assert = require('node:assert/strict');
const { makeDb } = require('./fakeDb');
const compDb = require('./compDb'); const B = require('./compBibLookup');
const Sync = require('../competitionSyncService');

const legacySeed = () => makeDb({ 'competitions/L': { ended: false, scoringEnabled: false, athletes: { k1: { origId: 'r1', bib: 12 }, k2: { origId: 'r2', bib: '' }, k3: { origId: 'r3' } } }, 'competitions/E': { ended: true }, 'competitions/O': { scoringEnabled: true } });
const mergedSeed = () => makeDb({ 'competitions/M': { status: 'live', scoringOpen: false }, 'competitions/ME': { status: 'ended', scoringOpen: false }, 'competitions/MO': { status: 'live', scoringOpen: true },
  'competitions/M/athletes/r1': { registrationId: 'r1', bib: '7' }, 'competitions/M/athletes/r2': { registrationId: 'r2', bib: '' }, 'competitions/M/athletes/r9': { bib: 33 } });

test('背號對照：舊模式讀舊專案 athletes map（空白不列入、查無賽事回 null）', async () => {
  delete process.env.COMP_DB_MODE; const db = legacySeed();
  assert.deepEqual(await B.bibsByRegistration('L', { legacyDb: db }), { r1: '12' });
  assert.equal(await B.bibsByRegistration('zz', { legacyDb: db }), null);
});
test('背號對照：新模式讀新資料庫 athletes 子集合（文件 id 即報名 id）', async () => {
  process.env.COMP_DB_MODE = 'merged'; const real = compDb.getCompStore; const st = mergedSeed(); compDb.getCompStore = () => st;
  try { assert.deepEqual(await B.bibsByRegistration('M'), { r1: '7', r9: '33' }); assert.equal(await B.bibsByRegistration('zz'), null); }
  finally { compDb.getCompStore = real; delete process.env.COMP_DB_MODE; }
});
test('賽前自動開計分：舊模式（ended／scoringEnabled）行為與改前相同', async () => {
  const db = legacySeed();
  assert.equal(await Sync.enableScoringIfNeeded(db, 'L', false), 'enabled'); assert.equal(db.store.get('competitions/L').scoringEnabled, true);
  assert.equal(await Sync.enableScoringIfNeeded(db, 'L', false), 'skipped');
  assert.equal(await Sync.enableScoringIfNeeded(db, 'E', false), 'skipped'); assert.equal(db.store.get('competitions/E').scoringEnabled, undefined);
  assert.equal(await Sync.enableScoringIfNeeded(db, 'O', false), 'skipped');
  assert.equal(await Sync.enableScoringIfNeeded(db, 'none', false), 'skipped');
});
test('賽前自動開計分：新模式（status／scoringOpen）', async () => {
  const db = mergedSeed();
  assert.equal(await Sync.enableScoringIfNeeded(db, 'M', true), 'enabled'); assert.equal(db.store.get('competitions/M').scoringOpen, true);
  assert.equal(await Sync.enableScoringIfNeeded(db, 'ME', true), 'skipped'); assert.equal(db.store.get('competitions/ME').scoringOpen, false);
  assert.equal(await Sync.enableScoringIfNeeded(db, 'MO', true), 'skipped');
});
test('備份：新模式略過鏡射、舊模式不受影響（沒有金鑰時回 COMP_NOT_CONFIGURED）', async () => {
  const Bk = require('../compBackupService');
  process.env.COMP_DB_MODE = 'merged'; assert.deepEqual(await Bk.backupCompFirestore(), { skipped: true, reason: 'MERGED_MODE_NATIVE_BACKUP' });
  delete process.env.COMP_DB_MODE; delete process.env.COMP_FIREBASE_SA; assert.equal((await Bk.backupCompFirestore()).reason, 'COMP_NOT_CONFIGURED');
});
test('舊計分登入橋接：新模式 410，舊模式放行；/mode 回報模式', async () => {
  const express = require('express'); const router = require('../../routes/compAuth'); const app = express(); app.use(express.json()); app.use('/a', router);
  const srv = app.listen(0); const base = `http://127.0.0.1:${srv.address().port}/a`;
  try {
    process.env.COMP_DB_MODE = 'merged';
    assert.equal((await fetch(base + '/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ role: 'judge' }) })).status, 410);
    assert.equal((await (await fetch(base + '/mode')).json()).mode, 'merged');
    delete process.env.COMP_DB_MODE;
    assert.equal((await fetch(base + '/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ role: 'bad' }) })).status, 400, '舊模式走原本驗證');
    assert.equal((await (await fetch(base + '/mode')).json()).mode, 'legacy');
  } finally { srv.close(); delete process.env.COMP_DB_MODE; }
});
