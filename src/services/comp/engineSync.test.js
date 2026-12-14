// 引擎副本防漂移：後端 src/comp-engine 必須與前端 src/comp 來源逐檔相同（由 scripts/sync-comp-engine.sh --check 判斷）。
// 前端來源預設 ~/Downloads/redrock-web，可用 COMP_WEB_REPO 指定；找不到來源時略過（例如在沒有前端原始碼的環境）。
const test = require('node:test'); const assert = require('node:assert/strict');
const { spawnSync } = require('child_process'); const fs = require('fs'); const os = require('os'); const path = require('path');
const WEB = process.env.COMP_WEB_REPO || path.join(os.homedir(), 'Downloads/redrock-web');
const SCRIPT = path.join(__dirname, '../../../scripts/sync-comp-engine.sh');
const has = fs.existsSync(path.join(WEB, 'src/comp/engine'));
const check = (web) => spawnSync('sh', [SCRIPT, '--check', web], { encoding: 'utf8' });

test('後端引擎副本與前端來源逐檔一致', { skip: has ? false : '找不到前端原始碼（COMP_WEB_REPO）' }, () => {
  const r = check(WEB); assert.equal(r.status, 0, `引擎副本已漂移，請執行 sh scripts/sync-comp-engine.sh 並跑測試。\n${r.stdout}${r.stderr}`);
});
test('檢查機制本身有效：前端來源被改動時會偵測到差異（用暫存複本，不動真實檔案）', { skip: has ? false : '找不到前端原始碼' }, () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'webcopy-')); fs.cpSync(path.join(WEB, 'src/comp'), path.join(tmp, 'src/comp'), { recursive: true });
  try {
    assert.equal(check(tmp).status, 0, '未改動的複本應通過');
    const f = path.join(tmp, 'src/comp/engine/rank.js'); fs.appendFileSync(f, '\n// drift\n');
    const r = check(tmp); assert.equal(r.status, 1); assert.match(r.stdout + r.stderr, /rank\.js/); assert.match(r.stderr, /不一致/);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});
test('來源不存在時回報明確錯誤（代碼 2），不當成一致', () => { assert.equal(check('/no/such/dir').status, 2); });
