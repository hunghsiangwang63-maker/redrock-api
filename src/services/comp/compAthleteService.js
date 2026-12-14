/**
 * 選手管理：新增、修改、移除、出場序（亂數／依背號）、Excel 匯入。規則對照舊系統（index.html addAthlete／saveAthEdit／removeAthlete／
 * shuffleOrder／orderByBib／importExcel），資料改為「一人一份＋participation 記各輪出場序」。
 * 寫入一律欄位級（participation.<輪次>.order 等），不整份覆寫；管理者操作，賽事已結束一律拒絕。
 */
const crypto = require('crypto');

const fail = (code, message) => { const e = new Error(message || code); e.code = code; return e; };
const ROUNDS = ['Q', 'S', 'F'];
const RM = { 資格賽: 'Q', 準決賽: 'S', 決賽: 'F', Q: 'Q', S: 'S', F: 'F' };
const MAX_IMPORT_ROWS = 400; // 單次匯入最多寫入筆數（交易上限 500）
const txt = (v, max) => String(v == null ? '' : v).trim().slice(0, max);

const compRef = (db, id) => db.collection('competitions').doc(id);
const newId = () => 'm_' + crypto.randomBytes(8).toString('hex');

async function loadComp(tx, db, compId) {
  const cs = await tx.get(compRef(db, compId)); if (!cs.exists) throw fail('COMP_NOT_FOUND');
  const comp = cs.data(); if (comp.status === 'ended') throw fail('COMP_ENDED', '賽事已結束，無法修改選手');
  return comp;
}
const roundCfg = (comp, categoryId, round) => {
  const cat = (comp.categories || []).find((c) => c.id === categoryId); if (!cat) throw fail('CATEGORY_NOT_FOUND');
  if (!ROUNDS.includes(round)) throw fail('INVALID_ROUND');
  const rc = cat.rounds && cat.rounds[round]; if (!rc || !rc.enabled) throw fail('ROUND_DISABLED', `此組別未啟用該輪次`);
  return rc;
};
const allAthletes = async (tx, db, compId) => (await tx.get(compRef(db, compId).collection('athletes'))).docs.map((d) => ({ ...d.data(), id: d.id }));
const maxOrder = (list, categoryId, round) => list.filter((a) => a.categoryId === categoryId && a.participation && a.participation[round]).reduce((m, a) => Math.max(m, a.participation[round].order || 0), 0);

async function addAthlete(db, { compId, name, bib, categoryId, round = 'Q', team, gender, practiceGym }) {
  const nm = txt(name, 50); if (!nm) throw fail('NAME_REQUIRED', '請輸入選手姓名');
  return db.runTransaction(async (tx) => {
    const comp = await loadComp(tx, db, compId); roundCfg(comp, categoryId, round);
    const order = maxOrder(await allAthletes(tx, db, compId), categoryId, round) + 1;
    const id = newId();
    tx.set(compRef(db, compId).collection('athletes').doc(id), { name: nm, bib: txt(bib, 20), team: txt(team, 50), gender: txt(gender, 10), practiceGym: txt(practiceGym, 50), honorary: false, registrationId: null, categoryId, participation: { [round]: { order } } });
    return { id, order };
  });
}

// patch：name、bib、team、gender、practiceGym、orders:{輪次:出場序}；姓名不可清空（空白則維持原值，同舊系統）
async function updateAthlete(db, { compId, athleteId, patch }) {
  return db.runTransaction(async (tx) => {
    await loadComp(tx, db, compId);
    const ref = compRef(db, compId).collection('athletes').doc(String(athleteId)); const s = await tx.get(ref);
    if (!s.exists) throw fail('ATHLETE_NOT_FOUND'); const a = s.data(); const up = {};
    if (patch.name !== undefined && txt(patch.name, 50)) up.name = txt(patch.name, 50);
    if (patch.bib !== undefined) up.bib = txt(patch.bib, 20);
    if (patch.team !== undefined) up.team = txt(patch.team, 50);
    if (patch.gender !== undefined) up.gender = txt(patch.gender, 10);
    if (patch.practiceGym !== undefined) up.practiceGym = txt(patch.practiceGym, 50);
    for (const [r, v] of Object.entries(patch.orders || {})) {
      if (!ROUNDS.includes(r) || !(a.participation && a.participation[r])) throw fail('NOT_IN_ROUND', `此選手未參加 ${r} 輪`);
      if (!Number.isInteger(v) || v < 1 || v > 9999) throw fail('INVALID_ORDER');
      up[`participation.${r}.order`] = v;
    }
    if (!Object.keys(up).length) return { changed: 0 };
    tx.update(ref, up); return { changed: Object.keys(up).length };
  });
}

// 移除：不帶 round＝整位選手（含全部成績）；帶 round＝只退出該輪（該輪成績一併刪除；沒有任何輪次時整位刪除）
async function removeAthlete(db, { compId, athleteId, round, FieldValue }) {
  return db.runTransaction(async (tx) => {
    await loadComp(tx, db, compId);
    const cref = compRef(db, compId); const ref = cref.collection('athletes').doc(String(athleteId)); const s = await tx.get(ref);
    if (!s.exists) throw fail('ATHLETE_NOT_FOUND'); const a = s.data();
    const rounds = round ? [round] : Object.keys(a.participation || {});
    if (round && !(a.participation && a.participation[round])) throw fail('NOT_IN_ROUND');
    let cleared = 0;
    for (const r of rounds) {
      const rs = await tx.get(cref.collection('results').doc(r));
      const routes = rs.exists ? (rs.data().routes || {}) : {};
      const del = {}; for (const [pi, m] of Object.entries(routes)) if (m && m[athleteId] !== undefined) { del[`routes.${pi}.${athleteId}`] = FieldValue.delete(); cleared++; }
      if (Object.keys(del).length) tx.update(cref.collection('results').doc(r), del);
    }
    const left = Object.keys(a.participation || {}).filter((r) => !rounds.includes(r));
    if (!round || !left.length) tx.delete(ref); else tx.update(ref, { [`participation.${round}`]: FieldValue.delete() });
    return { deleted: !round || !left.length, clearedResults: cleared };
  });
}

// 重排出場序：mode 'shuffle'（亂數）或 'bib'（依背號，數字感知）；略過已結束輪次（舊系統不略過，這裡避免誤動已結算的輪次）
async function reorder(db, { compId, mode, rng = Math.random }) {
  if (!['shuffle', 'bib'].includes(mode)) throw fail('INVALID_MODE');
  return db.runTransaction(async (tx) => {
    const comp = await loadComp(tx, db, compId); const list = await allAthletes(tx, db, compId); let count = 0;
    for (const cat of comp.categories || []) for (const r of ROUNDS) {
      const rc = cat.rounds && cat.rounds[r]; if (!rc || !rc.enabled || rc.finished) continue;
      const ids = list.filter((a) => a.categoryId === cat.id && a.participation && a.participation[r]);
      if (mode === 'shuffle') for (let i = ids.length - 1; i > 0; i--) { const j = Math.floor(rng() * (i + 1)); [ids[i], ids[j]] = [ids[j], ids[i]]; }
      else ids.sort((x, y) => String(x.bib || '').localeCompare(String(y.bib || ''), undefined, { numeric: true }));
      ids.forEach((a, i) => { tx.update(compRef(db, compId).collection('athletes').doc(a.id), { [`participation.${r}.order`]: i + 1 }); count++; });
    }
    if (!count) throw fail('NO_ATHLETES', '目前沒有任何啟用的組別或選手');
    return { count };
  });
}

/**
 * Excel 匯入。rows：二維陣列（含表頭），欄位＝背號、姓名、組別、輪次、隊伍、性別。
 * 以「姓名＋組別」比對現有選手：有 → 背號／隊伍／性別有填才覆蓋（同名全部更新並提示）；沒有 → 新增（需有效輪次）。
 * 組別比對同舊系統（名稱相等或互相包含），但組別欄不得空白（舊系統空白會誤配第一個組別）。
 */
async function importAthletes(db, { compId, rows }) {
  if (!Array.isArray(rows) || rows.length < 2) throw fail('BAD_FORMAT', '格式錯誤');
  const body = rows.slice(1).filter((r) => r.some((c) => String(c == null ? '' : c).trim()));
  return db.runTransaction(async (tx) => {
    const comp = await loadComp(tx, db, compId); const list = await allAthletes(tx, db, compId);
    const cref = compRef(db, compId); const res = { added: 0, updated: 0, skipped: 0, errors: [] };
    const ops = []; const orderNext = {};
    const nextOrder = (cid, r) => { const k = cid + '|' + r; if (orderNext[k] == null) orderNext[k] = maxOrder(list, cid, r); return ++orderNext[k]; };
    body.forEach((row, idx) => {
      const line = idx + 2;
      const bib = txt(row[0], 20), name = txt(row[1], 50), catNm = txt(row[2], 50), roundStr = txt(row[3], 10), team = txt(row[4], 50), gender = txt(row[5], 10);
      if (!name) { res.skipped++; return; }
      if (!catNm) { res.errors.push(`第${line}列：組別不可空白`); res.skipped++; return; }
      const cat = (comp.categories || []).find((c) => c.name === catNm || c.name.includes(catNm) || catNm.includes(c.name));
      if (!cat) { res.errors.push(`第${line}列：找不到組別「${catNm}」`); res.skipped++; return; }
      const matches = list.filter((a) => a.categoryId === cat.id && a.name === name);
      if (matches.length) {
        for (const a of matches) { const up = {}; if (bib !== '') up.bib = a.bib = bib; if (team !== '') up.team = a.team = team; if (gender !== '') up.gender = a.gender = gender; if (Object.keys(up).length) ops.push({ type: 'update', id: a.id, up }); }
        if (matches.length > 1) res.errors.push(`第${line}列：「${name}」在「${catNm}」有 ${matches.length} 位同名，皆已更新背號`);
        res.updated++; return;
      }
      const round = RM[roundStr];
      if (!round) { res.errors.push(`第${line}列：找不到現有選手「${name}」，且輪次「${roundStr}」無效，無法新增`); res.skipped++; return; }
      const rc = cat.rounds && cat.rounds[round]; if (!rc || !rc.enabled) { res.errors.push(`第${line}列：「${catNm}」未啟用該輪次，無法新增`); res.skipped++; return; }
      const a = { id: newId(), name, bib, team, gender, practiceGym: '', honorary: false, registrationId: null, categoryId: cat.id, participation: { [round]: { order: nextOrder(cat.id, round) } } };
      list.push(a); ops.push({ type: 'add', a }); res.added++;
    });
    if (ops.length > MAX_IMPORT_ROWS) throw fail('TOO_MANY_ROWS', `單次最多處理 ${MAX_IMPORT_ROWS} 筆變更，請分批匯入`);
    for (const o of ops) {
      if (o.type === 'add') { const { id, ...rest } = o.a; tx.set(cref.collection('athletes').doc(id), rest); }
      else tx.update(cref.collection('athletes').doc(o.id), o.up);
    }
    return res;
  });
}

module.exports = { addAthlete, updateAthlete, removeAthlete, reorder, importAthletes, MAX_IMPORT_ROWS };
