/**
 * 裁判席位制＋單場臨時代碼，與賽事管理員指派（新版計分系統，見 docs/comp-merge-plan.md §9.1）。
 *
 * 資料位置（新資料庫）：
 *   competitions/{id}.seats[]            公開：{ id, label, assignments:[{categoryId,round,fromRoute,toRoute}], held:boolean }（不含任何持有人資料）
 *   competitions/{id}.managers[]         公開：{ staffId, name }
 *   competitions/{id}/seatPrivate/{seatId}  僅後端可讀：{ version, holder:null|{type:'member',memberId}|{type:'code',codeId}, codeHash, codeIssuedAt }
 *   competitions/{id}/audit/{auto}       稽核
 * 席位每次「改派／換碼／作廢／改範圍」version+1，已簽發的裁判憑證因版本不符立即失效。
 * 裁判憑證＝後端簽的短效 JWT（12 小時，type:'compjudge'），裁判成績一律走後端 API（不直接寫資料庫），
 * 因此資料庫規則不需要放行任何裁判寫入。
 */
const crypto = require('crypto');
const W = require('./compWrite');

const fail = (code, message) => { const e = new Error(message || code); e.code = code; return e; };
const MAX_SEATS = 40;
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // 去掉容易看錯的 I O 0 1
const CODE_LEN = 8;

// 後端密鑰（用來對代碼雜湊加鹽與簽 JWT）；沿用 JWT_SECRET，不另存
const secret = () => { const s = process.env.JWT_SECRET; if (!s) throw fail('NO_SECRET', '伺服器未設定 JWT_SECRET'); return s; };
const hashCode = (compId, code) => crypto.createHmac('sha256', secret()).update(`${compId}:${String(code).toUpperCase()}`).digest('hex');
const newCode = () => Array.from(crypto.randomBytes(CODE_LEN), (b) => ALPHABET[b % ALPHABET.length]).join('');
const normCode = (c) => String(c || '').replace(/[\s-]/g, '').toUpperCase();

const compRefOf = (db, id) => db.collection('competitions').doc(id);
const privRef = (db, compId, seatId) => compRefOf(db, compId).collection('seatPrivate').doc(seatId);
const isSeatId = (s) => typeof s === 'string' && /^[A-Za-z0-9_-]{1,32}$/.test(s);

/** 席位範圍驗證（沿用路線範圍檢查）：回傳 problems（空陣列＝通過）。 */
function validateSeats(comp, seats) {
  const problems = [];
  if (!Array.isArray(seats) || seats.length > MAX_SEATS) return [{ code: 'TOO_MANY_SEATS', message: `席位最多 ${MAX_SEATS} 個` }];
  const labels = new Set();
  seats.forEach((s, i) => {
    if (!s.label || !String(s.label).trim() || String(s.label).length > 20) problems.push({ index: String(i), code: 'INVALID_LABEL', message: '席位名稱必填且不超過 20 字' });
    else if (labels.has(s.label)) problems.push({ index: String(i), code: 'DUPLICATE_LABEL', message: `席位名稱重複：${s.label}` });
    labels.add(s.label);
  });
  const asJudges = seats.map((s) => ({ assignments: s.assignments || [] }));
  W.validateJudgeAssignments(comp, asJudges).problems.forEach((p) => { const [si, ai] = p.index.split('.'); problems.push({ ...p, index: `${si}.${ai}`, seat: seats[+si].label }); });
  return problems;
}

/** 儲存席位清單（管理者）：新增、改名、改範圍；移除的席位連同私有資料一併刪除。範圍超出路線數整批拒絕。 */
async function saveSeats(db, { compId, seats, actor }) {
  return db.runTransaction(async (tx) => {
    const cs = await tx.get(compRefOf(db, compId)); if (!cs.exists) throw fail('COMP_NOT_FOUND');
    const comp = cs.data();
    if (comp.status === 'ended') throw fail('COMP_ENDED');
    const problems = validateSeats(comp, seats);
    if (problems.length) { const e = fail('INVALID_SEATS', problems[0].message); e.problems = problems; throw e; }
    const old = new Map((comp.seats || []).map((s) => [s.id, s]));
    const out = []; const changedRange = [];
    const used = new Set(seats.map((s) => s.id).filter(Boolean));
    let n = 0; const nextId = () => { let id; do { id = 's' + (++n); } while (used.has(id) || old.has(id)); used.add(id); return id; };
    for (const s of seats) {
      if (s.id && !isSeatId(s.id)) throw fail('INVALID_SEAT_ID');
      if (s.id && !old.has(s.id)) throw fail('SEAT_NOT_FOUND', `找不到席位 ${s.id}`);
      const id = s.id || nextId();
      const assignments = (s.assignments || []).map((a) => ({ categoryId: a.categoryId, round: a.round, fromRoute: Number(a.fromRoute), toRoute: Number(a.toRoute) }));
      const prev = old.get(id);
      out.push({ id, label: String(s.label).trim(), assignments, held: prev ? !!prev.held : false });
      if (prev && JSON.stringify(prev.assignments) !== JSON.stringify(assignments)) changedRange.push(id);
      if (!prev) tx.set(privRef(db, compId, id), { version: 1, holder: null, codeHash: null });
    }
    const removed = [...old.keys()].filter((id) => !out.some((o) => o.id === id));
    removed.forEach((id) => tx.delete(privRef(db, compId, id)));
    for (const id of changedRange) { const ps = await tx.get(privRef(db, compId, id)); tx.update(privRef(db, compId, id), { version: (ps.data().version || 1) + 1 }); }
    tx.update(compRefOf(db, compId), { seats: out });
    tx.set(compRefOf(db, compId).collection('audit').doc(`s${Date.now()}_${Math.random().toString(36).slice(2, 7)}`), { type: 'seats.save', at: new Date().toISOString(), by: actor && actor.id || null, byName: actor && actor.name || null, count: out.length, removed, rangeChanged: changedRange });
    return { seats: out, removed, rangeChanged: changedRange };
  });
}

// 通用：改席位持有人（會員／代碼／清空），version+1 讓舊憑證失效，並同步公開的 held 旗標
async function setHolder(db, { compId, seatId, holder, codeHash, actor, auditType }) {
  return db.runTransaction(async (tx) => {
    const cref = compRefOf(db, compId); const cs = await tx.get(cref); if (!cs.exists) throw fail('COMP_NOT_FOUND');
    const comp = cs.data(); if (comp.status === 'ended') throw fail('COMP_ENDED');
    const seat = (comp.seats || []).find((s) => s.id === seatId); if (!seat) throw fail('SEAT_NOT_FOUND');
    const pr = privRef(db, compId, seatId); const ps = await tx.get(pr);
    const version = ((ps.exists ? ps.data().version : 0) || 0) + 1;
    tx.set(pr, { version, holder: holder || null, codeHash: codeHash || null, codeIssuedAt: codeHash ? new Date().toISOString() : null });
    tx.update(cref, { seats: comp.seats.map((s) => (s.id === seatId ? { ...s, held: !!holder } : s)) });
    tx.set(cref.collection('audit').doc(`h${Date.now()}_${Math.random().toString(36).slice(2, 7)}`), { type: auditType, at: new Date().toISOString(), by: actor && actor.id || null, byName: actor && actor.name || null, seatId, seatLabel: seat.label, holderType: holder ? holder.type : null, memberId: holder && holder.memberId || null });
    return { seatId, version };
  });
}

/** 指派會員為席位持有人（memberExists 由呼叫端注入，例如查 members 集合）。 */
async function assignMember(db, { compId, seatId, memberId, actor, memberExists }) {
  if (!memberId || !(await memberExists(memberId))) throw fail('MEMBER_NOT_FOUND', '找不到此會員');
  return setHolder(db, { compId, seatId, holder: { type: 'member', memberId }, actor, auditType: 'seat.assign_member' });
}
/** 發臨時代碼：明碼只在這次回傳，之後系統只存雜湊；再發一次＝舊代碼立即失效。 */
async function issueCode(db, { compId, seatId, actor }) {
  const code = newCode(); const codeId = crypto.randomBytes(6).toString('hex');
  const r = await setHolder(db, { compId, seatId, holder: { type: 'code', codeId }, codeHash: hashCode(compId, code), actor, auditType: 'seat.issue_code' });
  return { ...r, code };
}
/** 作廢：清空持有人與代碼。 */
const revokeSeat = (db, { compId, seatId, actor }) => setHolder(db, { compId, seatId, holder: null, actor, auditType: 'seat.revoke' });

/** 這位會員在這場賽事持有的席位（登入裁判頁前先列出來讓他選）。 */
async function mySeats(db, { compId, memberId }) {
  const cs = await compRefOf(db, compId).get(); if (!cs.exists) throw fail('COMP_NOT_FOUND');
  const comp = cs.data(); if (comp.status === 'ended') return { comp: { name: (comp.meta && comp.meta.name) || '' }, seats: [] };
  const out = [];
  for (const seat of comp.seats || []) { if (!seat.held) continue; const ps = await privRef(db, compId, seat.id).get(); const p = ps.exists ? ps.data() : null; if (p && p.holder && p.holder.type === 'member' && p.holder.memberId === memberId) out.push({ id: seat.id, label: seat.label }); }
  return { comp: { name: (comp.meta && comp.meta.name) || '' }, seats: out };
}

/** 這位會員目前「可計分」的賽事席位（首頁入口用）：賽事未結束且正式計分或演練開放中，列出他持有的席位。 */
async function myActiveSeats(db, { memberId }) {
  const snaps = (await db.collection('competitions').get()).docs.filter((d) => d.data().status !== 'ended');
  const out = [];
  for (const d of snaps) {
    const comp = d.data(); const mode = comp.scoringOpen === true ? 'live' : (comp.practiceOpen === true ? 'practice' : 'off');
    if (mode === 'off') continue;
    const seats = [];
    for (const seat of comp.seats || []) {
      if (!seat.held) continue;
      const ps = await privRef(db, d.id, seat.id).get(); const p = ps.exists ? ps.data() : null;
      if (p && p.holder && p.holder.type === 'member' && p.holder.memberId === memberId) seats.push({ id: seat.id, label: seat.label });
    }
    if (seats.length) out.push({ compId: d.id, name: (comp.meta && comp.meta.name) || '', mode, seats });
  }
  return out;
}

/** 簽發裁判憑證（JWT）：會員持有者呼叫（memberId 必須就是持有人）。 */
function signJudgeToken(jwt, { compId, seatId, version, holderType }) {
  return jwt.sign({ type: 'compjudge', compId, seatId, ver: version, holder: holderType }, secret(), { expiresIn: '12h' });
}
function verifyJudgeToken(jwt, token) {
  let p; try { p = jwt.verify(token, secret()); } catch { throw fail('INVALID_TOKEN', '裁判憑證無效或已過期'); }
  if (p.type !== 'compjudge') throw fail('INVALID_TOKEN');
  return p;
}

async function loadSeat(db, compId, seatId) {
  const cs = await compRefOf(db, compId).get(); if (!cs.exists) throw fail('COMP_NOT_FOUND');
  const comp = cs.data(); const seat = (comp.seats || []).find((s) => s.id === seatId); if (!seat) throw fail('SEAT_NOT_FOUND');
  const ps = await privRef(db, compId, seatId).get();
  return { comp, seat, priv: ps.exists ? ps.data() : null };
}

/** 會員登入裁判：該會員必須是席位的目前持有人。 */
async function loginMember(db, jwt, { compId, seatId, memberId }) {
  const { comp, seat, priv } = await loadSeat(db, compId, seatId);
  if (comp.status === 'ended') throw fail('COMP_ENDED', '賽事已結束');
  if (!priv || !priv.holder || priv.holder.type !== 'member' || priv.holder.memberId !== memberId) throw fail('NOT_SEAT_HOLDER', '您不是此席位的裁判');
  return { token: signJudgeToken(jwt, { compId, seatId, version: priv.version, holderType: 'member' }), seat: { id: seat.id, label: seat.label, assignments: seat.assignments } };
}

/** 代碼登入：賽事＋代碼（比對各席位雜湊）；限流由呼叫端（路由層）負責。 */
async function loginCode(db, jwt, { compId, code }) {
  const c = normCode(code); if (c.length !== CODE_LEN) throw fail('INVALID_CODE', '代碼不正確');
  const cs = await compRefOf(db, compId).get(); if (!cs.exists) throw fail('INVALID_CODE', '代碼不正確');
  const comp = cs.data(); if (comp.status === 'ended') throw fail('COMP_ENDED', '賽事已結束');
  const want = hashCode(compId, c);
  for (const seat of comp.seats || []) {
    const ps = await privRef(db, compId, seat.id).get();
    if (!ps.exists) continue; const p = ps.data();
    if (p.holder && p.holder.type === 'code' && p.codeHash && crypto.timingSafeEqual(Buffer.from(p.codeHash), Buffer.from(want))) {
      return { token: signJudgeToken(jwt, { compId, seatId: seat.id, version: p.version, holderType: 'code' }), seat: { id: seat.id, label: seat.label, assignments: seat.assignments } };
    }
  }
  throw fail('INVALID_CODE', '代碼不正確');
}

/**
 * 裁判送出成績（走後端）：驗證憑證版本與席位目前範圍後寫入，並記錄 seatId（稽核可追溯誰輸入）。
 * spider 模式 payload 可為 { append: 分數 }、{ undoLast: true } 或 { pop: 復原筆數, appendMany: [分數…] }（在交易內讀後改，避免兩次輸入互蓋）；其他模式為完整成績物件。
 */
async function submitJudgeResult(db, { claims, categoryId, round, routeIndex, athleteId, payload, FieldValue, expectMode }) {
  return db.runTransaction(async (tx) => {
    const cref = compRefOf(db, claims.compId); const cs = await tx.get(cref); if (!cs.exists) throw fail('COMP_NOT_FOUND');
    const comp = cs.data(); const seat = (comp.seats || []).find((s) => s.id === claims.seatId); if (!seat) throw fail('SEAT_NOT_FOUND');
    const ps = await tx.get(privRef(db, claims.compId, claims.seatId));
    if (!ps.exists || ps.data().version !== claims.ver || !ps.data().holder) throw fail('SEAT_REVOKED', '此席位已被改派或作廢，請重新登入');
    // 計分模式（後端決定）：正式計分開放→正式；否則演練開放→演練（寫入獨立的 practiceResults）；都沒開→拒絕。
    const mode = comp.scoringOpen === true ? 'live' : (comp.practiceOpen === true ? 'practice' : 'off');
    if (expectMode && mode !== 'off' && expectMode !== mode) throw fail('MODE_CHANGED', mode === 'live' ? '已切換為正式計分，請重新整理頁面後再輸入（這一筆沒有送出）' : '目前是演練模式，請重新整理頁面（這一筆沒有送出）');
    const practice = mode === 'practice';
    const { routeCount, rc } = W.authorizeResultWrite({ comp: practice ? { ...comp, scoringOpen: true } : comp, actor: { kind: 'judge', assignments: seat.assignments }, categoryId, round, routeIndex, practice });
    const as = await tx.get(cref.collection('athletes').doc(String(athleteId))); if (!as.exists) throw fail('ATHLETE_NOT_FOUND');
    const ath = as.data(); if (ath.categoryId !== categoryId || !(ath.participation && ath.participation[round])) throw fail('ATHLETE_NOT_IN_ROUND', '此選手不在這個組別／輪次');
    const target = { round, routeIndex, routeCount, athleteId };
    const resRef = cref.collection(practice ? 'practiceResults' : 'results').doc(round);
    let body = payload; let cur = null;
    if (rc.mode === 'spider' && payload && typeof payload === 'object' && !Array.isArray(payload)) {
      // Spider 要附加／復原上一次：必須在交易內讀出目前的嘗試陣列
      const rs = await tx.get(resRef);
      cur = (rs.exists && rs.data().routes && rs.data().routes[routeIndex] && rs.data().routes[routeIndex][athleteId]) ?? null;
      const arr = Array.isArray(cur) ? cur.slice() : [];
      if (payload.undoLast) arr.pop();
      else if (typeof payload.append === 'number') arr.push(payload.append);
      else if (Array.isArray(payload.appendMany) || payload.pop != null) {
        // 暫存後一次送出：先復原最後 pop 筆已登記的嘗試，再附加 appendMany（皆在同一個交易內）；每次送出最多附加 1 次嘗試（2026-12-21）
        const k = Number(payload.pop || 0); const add = Array.isArray(payload.appendMany) ? payload.appendMany : [];
        if (!Number.isInteger(k) || k < 0 || k > arr.length || add.length > 1 || (!k && !add.length)) throw fail('INVALID_RESULT');
        for (let i = 0; i < k; i++) arr.pop();
        for (const v of add) { if (typeof v !== 'number') throw fail('INVALID_RESULT'); arr.push(v); }
      } else throw fail('INVALID_RESULT');
      body = arr;
    }
    if (rc.mode === 'rumble' && payload && typeof payload === 'object' && !Array.isArray(payload)) {
      // 大亂鬥：每次送出最多比目前登記的多 1 次嘗試（嘗試數＝失敗次數＋完攀的那一次）。用「交易外」的讀取比對舊值：不加鎖，
      // 才不會讓同一輪多位裁判同時送出時互相等待（同一格的連續兩次極快送出理論上可能都通過，實務上是同一位裁判逐次操作，可接受）。
      const rs0 = await resRef.get();
      const prev = (rs0.exists && rs0.data().routes && rs0.data().routes[routeIndex] && rs0.data().routes[routeIndex][athleteId]) || {};
      const attempts = (v) => (v && Number.isFinite(Number(v.fails)) ? Number(v.fails) : 0) + (v && v.completed ? 1 : 0);
      if (attempts(payload) - attempts(prev) > 1) throw fail('ATTEMPTS_LIMIT', '每次送出只能登記一次嘗試（請重新整理頁面後再輸入）');
    }
    const built = W.buildResult(rc.mode, target, body);
    // IFSC／Rumble 是整格覆寫，不需要先讀：用 set merge 只寫這一格（文件不存在也會建立），避免所有裁判在同一份成績文件上互相等待
    tx.set(resRef, { routes: { [routeIndex]: { [athleteId]: built.value } } }, { merge: true });
    if (!practice) tx.set(cref.collection('audit').doc(`j${Date.now()}_${Math.random().toString(36).slice(2, 7)}`), { type: 'result.judge', at: new Date().toISOString(), seatId: seat.id, seatLabel: seat.label, holderType: claims.holder, categoryId, round, routeIndex, athleteId, before: cur, after: built.value });
    return { after: built.value, mode };
  });
}

/** 裁判頁需要的資料：只含該席位被指派的組別／輪次（選手姓名、背號、出場序、路線名稱／分數設定、已登記成績）。不含任何個資。 */
async function judgeData(db, { claims }) {
  const cref = compRefOf(db, claims.compId); const cs = await cref.get(); if (!cs.exists) throw fail('COMP_NOT_FOUND');
  const comp = cs.data(); const seat = (comp.seats || []).find((s) => s.id === claims.seatId); if (!seat) throw fail('SEAT_NOT_FOUND');
  const ps = await privRef(db, claims.compId, claims.seatId).get();
  if (!ps.exists || ps.data().version !== claims.ver || !ps.data().holder) throw fail('SEAT_REVOKED', '此席位已被改派或作廢，請重新登入');
  const athletes = (await cref.collection('athletes').get()).docs.map((d) => ({ ...d.data(), id: d.id }));
  const blocks = [];
  for (const a of seat.assignments || []) {
    const cat = (comp.categories || []).find((c) => c.id === a.categoryId); const rc = cat && cat.rounds && cat.rounds[a.round]; if (!rc || !rc.enabled) continue;
    const rs = await cref.collection(comp.scoringOpen !== true && comp.practiceOpen === true ? 'practiceResults' : 'results').doc(a.round).get(); const routes = (rs.exists && rs.data().routes) || {};
    const results = {}; for (let n = a.fromRoute; n <= a.toRoute; n++) results[n - 1] = routes[n - 1] || {};
    let teamExtra = {};
    if (rc.mode === 'teamfinal') {
      const TS = require('./compTeamService');
      const teams = (await TS.listTeams(db, claims.compId)).map((t) => ({ id: t.id, name: t.name, members: t.members }));
      const evs = (await TS.listTeamEvents(db, claims.compId, { practice: comp.scoringOpen !== true && comp.practiceOpen === true })).map((e) => ({ id: e.id, athleteId: e.athleteId, roundId: e.roundId, routeIndex: e.routeIndex, type: e.type, t: e.t, mine: e.seatId === claims.seatId, serverAt: e.serverAt }));
      teamExtra = { finalRounds: rc.finalRounds || [], teams, events: evs };
    }
    blocks.push({
      ...teamExtra,
      categoryId: cat.id, categoryName: cat.name, round: a.round, mode: rc.mode, fromRoute: a.fromRoute, toRoute: a.toRoute, finished: !!rc.finished,
      routes: (rc.routes || []).map((r, i) => ({ index: i, name: r.name || `B${i + 1}`, points: r.points != null ? r.points : (rc.defaultPoints != null ? rc.defaultPoints : null), tiers: r.tiers || rc.defaultTiers || null })),
      athletes: athletes.filter((x) => x.categoryId === cat.id && x.participation && x.participation[a.round]).map((x) => ({ id: x.id, name: x.name, bib: x.bib || '', order: x.participation[a.round].order || 0 })).sort((p, q) => p.order - q.order),
      results,
    });
  }
  return { seat: { id: seat.id, label: seat.label }, comp: { name: (comp.meta && comp.meta.name) || '', status: comp.status, scoringOpen: !!comp.scoringOpen, practiceOpen: !!comp.practiceOpen, mode: comp.scoringOpen === true ? 'live' : (comp.practiceOpen === true ? 'practice' : 'off'), teamMode: !!(comp.teamMode && comp.teamMode.enabled) }, blocks };
}

/** 指派賽事管理員（只有總管理者／館長可改；staff 必須存在且啟用）。lookupStaff(id) → {id,name,isActive}|null。 */
async function setManagers(db, { compId, staffIds, actor, lookupStaff }) {
  if (!actor || !['super_admin', 'gym_manager'].includes(actor.role)) throw fail('FORBIDDEN', '只有總管理者或館長可以指派賽事管理員');
  if (!Array.isArray(staffIds) || staffIds.length > 30) throw fail('INVALID_MANAGERS');
  const managers = []; const notFound = [];
  for (const id of [...new Set(staffIds)]) { const s = await lookupStaff(id); if (!s || s.isActive === false) notFound.push(id); else managers.push({ staffId: s.id, name: s.name || '' }); }
  if (notFound.length) { const e = fail('STAFF_NOT_FOUND', '找不到或已停用的員工'); e.notFound = notFound; throw e; }
  const cref = compRefOf(db, compId); const cs = await cref.get(); if (!cs.exists) throw fail('COMP_NOT_FOUND');
  await cref.update({ managers });
  await cref.collection('audit').add({ type: 'managers.set', at: new Date().toISOString(), by: actor.id, byName: actor.name || null, count: managers.length });
  return { managers };
}

module.exports = { myActiveSeats, validateSeats, saveSeats, assignMember, issueCode, revokeSeat, loginMember, mySeats, loginCode, verifyJudgeToken, signJudgeToken, submitJudgeResult, judgeData, setManagers, hashCode, normCode, CODE_LEN };
