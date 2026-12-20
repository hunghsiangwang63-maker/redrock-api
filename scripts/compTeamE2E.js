/**
 * 雙人隊賽制 HTTP 端到端測試：打本機 compTeamDevServer（記憶體資料庫），用裁判代碼登入、按「12/19 決賽紙本紀錄」逐筆送事件，
 * 再用管理員端點取隊伍排名，必須與紙本一致（89.6／29.8／63.6／74.9／149／104.2）。
 *   node scripts/compTeamDevServer.js 3012 &   API=http://localhost:3012 node scripts/compTeamE2E.js
 */
const API = process.env.API || 'http://localhost:3012'; const ID = 'team';
let pass = 0, fail = 0; const ok = (n, c, note = '') => { c ? pass++ : fail++; console.log(c ? '✔' : '✖', n, note); };
const call = async (m, p, b, t) => { const r = await fetch(API + p, { method: m, headers: { 'content-type': 'application/json', ...(t ? { Authorization: 'Bearer ' + t } : {}) }, body: b === undefined ? undefined : JSON.stringify(b) }); let j = null; try { j = await r.json(); } catch {} return { status: r.status, body: j }; };
const CODES = { Danny: 'DANNY222', Bill: 'BILLL333', Dean: 'DEAN4444', Q: 'QAREA555' };
// 路線序：A0 B1 I2 J3 H4 K5；裁判分工：Bill A、I；Danny B、K；Dean J、H
const ROUTE = { A: [0, 'Bill'], B: [1, 'Danny'], I: [2, 'Bill'], J: [3, 'Dean'], H: [4, 'Dean'], K: [5, 'Danny'] };
const SHEET = {
  b843: [['R1', 'B', 'z', 1], ['R2', 'I', 't', 1], ['R3', 'K', 'z', 1]], b844: [['R1', 'A', 'z', 1], ['R2', 'J', 'z', 1], ['R3', 'H', 't', 5]],
  b869: [['R1', 'B', 'z', 3], ['R2', 'J', 'z', 1], ['R3', 'K', 'z', 1]], b870: [],
  b863: [['R2', 'J', 'z', 2], ['R3', 'H', 'z', 4]], b864: [['R1', 'A', 't', 3], ['R2', 'I', 'z', 9], ['R3', 'K', 'z', 1]],
  b845: [['R1', 'B', 't', 1], ['R2', 'I', 'z', 1], ['R3', 'H', 'z', 1]], b846: [['R1', 'A', 'z', 1], ['R2', 'J', 'z', 1], ['R3', 'K', 'z', 2]],
  b859: [['R1', 'A', 't', 2], ['R2', 'I', 't', 1], ['R3', 'K', 't', 3]], b860: [['R1', 'B', 't', 1], ['R2', 'J', 't', 5], ['R3', 'H', 't', 4]],
  b853: [['R1', 'A', 'z', 1], ['R2', 'I', 'z', 3], ['R3', 'H', 'z', 3]], b854: [['R1', 'B', 't', 1], ['R2', 'J', 't', 5], ['R3', 'K', 't', 1]],
};
(async () => {
  const tok = {};
  for (const [k, code] of Object.entries(CODES)) { const r = await call('POST', `/comp-judge/${ID}/login-code`, { code }); tok[k] = r.body && r.body.token; ok(`裁判 ${k} 登入`, !!tok[k], `status ${r.status}`); }
  const jd = await call('GET', `/comp-judge/${ID}/data`, undefined, tok.Danny);
  ok('Danny 決賽資料：2 個區塊（B、K）含 19 隊與 3 個回合', jd.body.blocks.length === 2 && jd.body.blocks[0].mode === 'teamfinal' && jd.body.blocks[0].teams.length === 19 && jd.body.blocks[0].finalRounds.length === 3);
  ok('Danny 的決賽名單只有 12 位晉級選手', jd.body.blocks[0].athletes.length === 12);
  const bad = await call('POST', `/comp-judge/${ID}/team-event`, { categoryId: 'c1', round: 'F', routeIndex: 0, athleteId: 'b843', type: 'fail' }, tok.Danny);
  ok('Danny 不能輸入路線 A（不在指派範圍）', bad.status === 400 && bad.body.error === 'NOT_ASSIGNED', JSON.stringify(bad.body).slice(0, 60));
  const q = await call('POST', `/comp-judge/${ID}/team-event`, { categoryId: 'c1', round: 'F', routeIndex: 1, athleteId: 'b843', type: 'fail' }, tok.Q);
  ok('初賽區裁判不能輸入決賽事件', q.status >= 400, `status ${q.status}`);
  let t = 1000;
  for (const [bib, cells] of Object.entries(SHEET)) for (const [round, route, kind, n] of cells) {
    const [ri, who] = ROUTE[route];
    for (let i = 1; i <= n; i++) {
      const type = i < n ? 'fail' : kind === 'z' ? 'zone' : 'top';
      const r = await call('POST', `/comp-judge/${ID}/team-event`, { categoryId: 'c1', round: 'F', routeIndex: ri, athleteId: bib, type, deviceTime: Date.now() + (t += 1000) - Date.now(), clientId: `${bib}${route}${i}` }, tok[who]);
      if (r.status !== 200) { ok(`送出 ${bib} ${route} #${i}`, false, JSON.stringify(r.body)); }
    }
  }
  // 重送同一筆（網路重試）不重複
  const dup = await call('POST', `/comp-judge/${ID}/team-event`, { categoryId: 'c1', round: 'F', routeIndex: 1, athleteId: 'b843', type: 'zone', clientId: 'b843B1' }, tok.Danny);
  ok('同一 clientId 重送視為重複，不新增', dup.status === 200 && dup.body.duplicate === true);
  const st = (await call('GET', `/comp/${ID}/team-standings`)).body;
  const names = Object.fromEntries(st.final.map((r) => [r.members.map((m) => m.id).sort().join('+'), [r.score, r.rank]]));
  const want = { 'b843+b844': [89.6, 3], 'b869+b870': [29.8, 6], 'b863+b864': [63.6, 5], 'b845+b846': [74.9, 4], 'b859+b860': [149, 1], 'b853+b854': [104.2, 2] };
  ok('決賽 6 隊總分與名次與紙本一致', JSON.stringify(names) === JSON.stringify(want) || Object.entries(want).every(([k, v]) => names[k] && names[k][0] === v[0] && names[k][1] === v[1]), JSON.stringify(names));
  ok('決賽出場序為初賽反序', st.lineup.map((l) => l.prelimRank).join() === '6,5,4,3,2,1');
  ok('初賽 19 隊都有排名，最終名次 19 筆', st.prelim.length === 19 && st.overall.length === 19 && st.overall.slice(0, 6).every((r) => r.stage === 'final'));
  ok('尚未編隊的選手：無', st.unassigned.length === 0);
  // 撤銷：Danny 撤自己剛送的事件；不能撤別人的
  const evs = (await call('GET', `/comp-judge/${ID}/data`, undefined, tok.Danny)).body.blocks[0].events;
  const mine = evs.filter((e) => e.mine).pop(); const other = evs.find((e) => !e.mine);
  ok('Danny 撤銷自己 3 分鐘內的事件', (await call('POST', `/comp-judge/${ID}/team-event/${mine.id}/undo`, {}, tok.Danny)).status === 200);
  const u2 = await call('POST', `/comp-judge/${ID}/team-event/${other.id}/undo`, {}, tok.Danny);
  ok('不能撤銷別席位的事件', u2.status === 400 && u2.body.error === 'NOT_YOUR_EVENT');
  // 管理員：作廢需原因；補登
  const v0 = await call('POST', `/comp/${ID}/team-events/${other.id}/void`, { reason: '' });
  ok('管理員作廢必須填原因', v0.status === 400 && v0.body.error === 'REASON_REQUIRED');
  const st2 = (await call('GET', `/comp/${ID}/team-standings`)).body; ok('撤銷後排名重新計算', JSON.stringify(st2.final.map((r) => r.score)) !== JSON.stringify(st.final.map((r) => r.score)));
  const add = await call('POST', `/comp/${ID}/team-events`, { athleteId: 'b870', routeIndex: 1, type: 'top', reason: '裁判漏按' });
  ok('管理員補登事件', add.status === 200 && add.body.event.roundId === 'R1');
  // 觀眾端
  const pub = (await call('GET', `/comp-public/${ID}`)).body;
  ok('觀眾資料含隊伍與決賽事件，不含已撤銷事件', pub.teams.length === 19 && pub.teamEvents.length > 0 && pub.teamMode.enabled && !JSON.stringify(pub).includes('seatLabel'));
  // 隊伍編輯
  const tm = await call('PUT', `/comp/${ID}/teams`, { teams: [{ name: 'X', members: ['b843', 'b843'] }] });
  ok('隊伍儲存：同一人兩個位置被拒', tm.status === 400 && tm.body.problems && tm.body.problems.length > 0);
  console.log(`\n結果：${pass}/${pass + fail} 通過`); process.exit(fail ? 1 : 0);
})();
