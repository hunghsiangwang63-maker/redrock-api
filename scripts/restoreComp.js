#!/usr/bin/env node
/**
 * 單場賽事還原：從「每日備份」或「7 天內任意分鐘的時間點」把【一場賽事】（含選手、成績、席位、稽核等所有子資料）還原回正式資料庫 comp。
 * 做法：用 Firebase CLI 把備份／時間點還原成一個臨時資料庫 → 讀出那一場 → 寫回正式庫 → 刪掉臨時資料庫。其他賽事完全不動。
 *
 * 用法（在 redrock-api 目錄；需已 `firebase login`，且本機有 dev 專案服務帳戶金鑰）：
 *   node scripts/restoreComp.js --list                                  列出可用的每日備份（comp 資料庫）
 *   node scripts/restoreComp.js <賽事id> --backup <備份編號>            從備份還原（預設只試算：還原到臨時庫、列出內容、不寫入正式庫）
 *   node scripts/restoreComp.js <賽事id> --time 2026-12-21T07:15:00+08:00   從時間點還原（需在 7 天內；選「刪除之前」的那一分鐘）
 *   加上 --commit    真的寫回正式庫（沒有 --commit 一律只試算）
 *   加上 --overwrite 正式庫已有同 id 賽事時，先刪掉現有的再用還原內容取代（預設遇到同 id 會停止）
 *   加上 --keep-temp 不刪臨時資料庫（除錯用；它會持續計費，用完請手動刪）
 *
 * 注意：還原後約 10～30 秒內，觀眾頁的快取可能還顯示舊資料；備份只含「備份時間點之前」的資料，
 * 想還原得更新就用 --time（時間點還原）。誤刪正式賽事時請第一時間處理（時間點還原可精確到分鐘）。
 */
const fs = require('fs'); const os = require('os'); const path = require('path'); const { spawnSync } = require('child_process');
const admin = require('firebase-admin'); const { getFirestore } = require('firebase-admin/firestore');

const PROJECT = 'redrock-dev-a35c1', LIVE_DB = 'comp';
const args = process.argv.slice(2); const flag = (n) => args.includes(n); const opt = (n) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : null; };
const compId = args.find((a) => !a.startsWith('--') && a !== opt('--backup') && a !== opt('--time'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const cli = (a, { allowFail } = {}) => { const r = spawnSync('firebase', [...a, '--project', PROJECT], { encoding: 'utf8' }); if (r.status !== 0 && !allowFail) throw new Error(`firebase ${a[0]} 失敗：${(r.stdout || '') + (r.stderr || '')}`.slice(0, 600)); return r; };

function initAdmin() {
  const keyDir = path.join(os.homedir(), 'Documents/RedRock/憑證'); let cred;
  if (process.env.GOOGLE_APPLICATION_CREDENTIALS) cred = admin.credential.applicationDefault();
  else { const f = fs.readdirSync(keyDir).find((x) => x.startsWith('redrock-dev-a35c1') && x.includes('adminsdk')); if (!f) throw new Error('找不到服務帳戶金鑰（~/Documents/RedRock/憑證）'); cred = admin.credential.cert(require(path.join(keyDir, f))); }
  admin.initializeApp({ credential: cred, projectId: PROJECT });
}

async function listBackups() {
  const out = JSON.parse(cli(['firestore:backups:list', '--json']).stdout).result.backups.filter((b) => b.database.endsWith(`/databases/${LIVE_DB}`));
  console.log('可用的每日備份（comp 資料庫，新到舊）：');
  out.forEach((b) => console.log(`  ${b.name.split('/').pop()}   備份時間(UTC) ${b.snapshotTime}   保留到 ${b.expireTime.slice(0, 10)}`));
}

async function waitReady(db, id) { // 還原／複製是非同步的：直接讀「要還原的那場賽事」，遇到「還原中」（FAILED_PRECONDITION）就等
  const isBusy = (e) => e && (e.code === 9 || /restore|clone|not ready|UNAVAILABLE|undergoing/i.test(String(e.message)));
  for (let i = 0; i < 150; i++) {
    try { const ref = db.collection('competitions').doc(id); await ref.get(); await ref.listCollections(); await db.collection('competitions').limit(1).get(); return; }
    catch (e) { if (!isBusy(e)) throw e; process.stdout.write('.'); await sleep(10000); }
  }
  throw new Error('臨時資料庫 25 分鐘內沒有準備好');
}
async function withRetry(fn) { // 讀取過程中若又遇到「還原中」，等一下再重試（最多約 10 分鐘）
  for (let i = 0; ; i++) { try { return await fn(); } catch (e) { const busy = e && (e.code === 9 || /undergoing a restore|restore/i.test(String(e.message))); if (!busy || i >= 60) throw e; process.stdout.write('~'); await sleep(10000); } }
}
async function deleteCollection(db, col) { const docs = (await col.get()).docs; for (let i = 0; i < docs.length; i += 400) { const b = db.batch(); docs.slice(i, i + 400).forEach((d) => b.delete(col.doc(d.id))); await b.commit(); } return docs.length; }
async function readTree(ref) { // 讀出一個文件與全部子集合（遞迴）
  const snap = await ref.get(); if (!snap.exists) return null;
  const node = { id: ref.id, data: snap.data(), subs: {} };
  for (const c of await ref.listCollections()) { node.subs[c.id] = []; for (const d of (await c.get()).docs) node.subs[c.id].push(await readTree(d.ref)); }
  return node;
}
const count = (n) => 1 + Object.values(n.subs).reduce((s, arr) => s + arr.reduce((x, y) => x + count(y), 0), 0);
async function writeTree(db, ref, node) { // 以批次寫入（每批 400）
  const ops = []; const walk = (r, nd) => { ops.push([r, nd.data]); for (const [cn, arr] of Object.entries(nd.subs)) for (const ch of arr) walk(r.collection(cn).doc(ch.id), ch); }; walk(ref, node);
  for (let i = 0; i < ops.length; i += 400) { const b = db.batch(); ops.slice(i, i + 400).forEach(([r, d]) => b.set(r, d)); await b.commit(); }
  return ops.length;
}
async function removeLive(db, ref) { for (const c of await ref.listCollections()) await deleteCollection(db, c); await ref.delete(); }

(async () => {
  if (flag('--list')) return listBackups();
  const backup = opt('--backup'), time = opt('--time');
  if (!compId || (!backup && !time) || (backup && time)) { console.log(fs.readFileSync(__filename, 'utf8').split('*/')[0].replace('#!/usr/bin/env node\n/**', '')); process.exit(1); }
  const commit = flag('--commit'), overwrite = flag('--overwrite');
  initAdmin(); const live = getFirestore(admin.app(), LIVE_DB);
  const tempId = `comp-restore-${Date.now().toString(36)}`; const tempFull = `projects/${PROJECT}/databases/${tempId}`;
  console.log(`模式：${commit ? '【正式寫回】' : '試算（不寫入正式庫）'}　賽事 ${compId}　來源 ${backup ? '備份 ' + backup : '時間點 ' + time}`);
  let created = false;
  try {
    if (backup) { const name = backup.includes('/') ? backup : `projects/${PROJECT}/locations/asia-east1/backups/${backup}`; cli(['firestore:databases:restore', '-d', tempId, '-b', name]); }
    else cli(['firestore:databases:clone', `projects/${PROJECT}/databases/${LIVE_DB}`, tempId, '--snapshot-time', new Date(time).toISOString()]);
    created = true; console.log(`已建立臨時資料庫 ${tempId}，等待就緒`); const tmp = getFirestore(admin.app(), tempId); await waitReady(tmp, compId); console.log('\n臨時資料庫就緒');
    const node = await withRetry(() => readTree(tmp.collection('competitions').doc(compId)));
    if (!node) { const ids = (await tmp.collection('competitions').get()).docs.map((d) => `${d.id}（${(d.data().meta || {}).name || ''}）`); throw new Error(`該來源裡沒有賽事 ${compId}。該來源有的賽事：${ids.join('、') || '（無）'}`); }
    const name = (node.data.meta && node.data.meta.name) || ''; const subs = Object.entries(node.subs).map(([k, v]) => `${k} ${v.length}`).join('、');
    console.log(`找到賽事「${name}」，共 ${count(node)} 份文件（${subs || '無子資料'}）`);
    const ref = live.collection('competitions').doc(compId); const exists = (await ref.get()).exists;
    if (exists && !overwrite) throw new Error('正式資料庫已有同 id 賽事。若要用還原內容取代，請加 --overwrite（會先刪除現有的）');
    if (!commit) { console.log('\n（試算完成，未寫入正式庫。確認內容無誤後加上 --commit 才會真正還原。）'); return; }
    if (exists) { await removeLive(live, ref); console.log('已刪除正式庫中現有的同 id 賽事'); }
    const n = await writeTree(live, ref, node);
    console.log(`✅ 已還原「${name}」：寫入 ${n} 份文件。觀眾頁快取最多約 30 秒後更新。`);
  } finally {
    if (created && !flag('--keep-temp')) {
      console.log('清理臨時資料庫…'); let ok = false, last = '';
      for (let i = 0; i < 8 && !ok; i++) {
        cli(['firestore:databases:update', tempId, '--delete-protection', 'DISABLED'], { allowFail: true }); await sleep(10000);
        const r = cli(['firestore:databases:delete', tempId, '--force'], { allowFail: true }); ok = r.status === 0; last = (r.stderr || r.stdout || '').slice(0, 200);
      }
      console.log(ok ? '臨時資料庫已刪除' : `⚠️ 臨時資料庫沒刪掉，請手動刪除：${tempId}\n${last}`);
    } else if (created) console.log(`⚠️ 保留了臨時資料庫 ${tempId}（會計費），用完請手動刪除`);
  }
})().catch((e) => { console.error('❌', e.message); process.exit(1); }).then(() => process.exit(0));
