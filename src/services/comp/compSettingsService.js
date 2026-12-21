/**
 * 賽事基本設定與組別／輪次設定（管理者）。對照舊系統設定頁：比賽名稱、狀態、計分開放、是否列出、組別（最多 10 組）、輪次賽制與路線。
 * 組別 id 一經建立不可變；有選手的組別不可刪除；各輪次的「已結束」旗標只能由結賽流程改，這裡一律沿用原值。
 */
const { validateRoundConfig } = require('./compWrite');

const fail = (code, message) => { const e = new Error(message || code); e.code = code; return e; };
const MAX_CATEGORIES = 10;
const ROUNDS = ['Q', 'S', 'F'];
const STATUSES = ['upcoming', 'live', 'ended'];
const compRef = (db, id) => db.collection('competitions').doc(id);

/** 清空演練成績（只刪 practiceResults，不碰正式成績）。 */
async function clearPractice(db, { compId, actor }) {
  const cref = compRef(db, compId); const cs = await cref.get(); if (!cs.exists) throw fail('COMP_NOT_FOUND');
  const docs = [...(await cref.collection('practiceResults').get()).docs, ...(await cref.collection('practiceTeamEvents').get()).docs];
  for (let i = 0; i < docs.length; i += 400) { const b = db.batch(); docs.slice(i, i + 400).forEach((d) => b.delete(d.ref)); await b.commit(); }
  await cref.collection('audit').add({ type: 'practice.clear', at: new Date().toISOString(), by: actor && actor.id || null, byName: actor && actor.name || null, count: docs.length });
  return { cleared: docs.length };
}

async function updateSettings(db, { compId, patch, actor }) {
  return db.runTransaction(async (tx) => {
    const cs = await tx.get(compRef(db, compId)); if (!cs.exists) throw fail('COMP_NOT_FOUND');
    const comp = cs.data(); const up = {};
    if (patch.name !== undefined) { const n = String(patch.name).trim(); if (!n || n.length > 80) throw fail('INVALID_NAME', '賽事名稱必填且不超過 80 字'); up['meta.name'] = n; }
    if (patch.date !== undefined) { if (patch.date && !/^\d{4}-\d{2}-\d{2}$/.test(patch.date)) throw fail('INVALID_DATE'); up['meta.date'] = patch.date || ''; }
    if (patch.status !== undefined) {
      if (!STATUSES.includes(patch.status)) throw fail('INVALID_STATUS');
      // 重新開啟「已結束」的賽事只有總管理者可以（裁判與單場管理員因結束而鎖住，重開會再次開放寫入）
      if (comp.status === 'ended' && patch.status !== 'ended' && !(actor && ['super_admin'].includes(actor.role))) throw fail('FORBIDDEN', '只有總管理者可以重新開啟已結束的賽事');
      up.status = patch.status;
      if (patch.status === 'ended') { up.scoringOpen = false; up.practiceOpen = false; } // 結束時一併關閉計分與演練
    }
    if (patch.scoringOpen !== undefined) { if (comp.status === 'ended' && patch.scoringOpen) throw fail('COMP_ENDED', '賽事已結束，無法開放計分'); up.scoringOpen = !!patch.scoringOpen; if (patch.scoringOpen) up.practiceOpen = false; } // 開放正式計分即結束演練
    if (patch.practiceOpen !== undefined) {
      if (patch.practiceOpen) {
        if (comp.status === 'ended') throw fail('COMP_ENDED', '賽事已結束，無法開放演練');
        if ((patch.scoringOpen !== undefined ? !!patch.scoringOpen : comp.scoringOpen === true)) throw fail('SCORING_ALREADY_OPEN', '正式計分已開放，無法開放演練；請先關閉正式計分');
      }
      up.practiceOpen = !!patch.practiceOpen && up.practiceOpen !== false;
    }
    if (patch.listed !== undefined) up.listed = !!patch.listed;
    if (!Object.keys(up).length) return { changed: 0 };
    tx.update(compRef(db, compId), up);
    tx.set(compRef(db, compId).collection('audit').doc(`g${Date.now()}_${Math.random().toString(36).slice(2, 7)}`), { type: 'settings.update', at: new Date().toISOString(), by: actor && actor.id || null, byName: actor && actor.name || null, fields: Object.keys(up) });
    return { changed: Object.keys(up).length, status: up.status || comp.status };
  });
}

// categories：完整的新組別清單（保留傳入順序）；既有組別以 id 對應
async function saveCategories(db, { compId, categories, actor }) {
  if (!Array.isArray(categories) || !categories.length || categories.length > MAX_CATEGORIES) throw fail('INVALID_CATEGORIES', `組別 1～${MAX_CATEGORIES} 個`);
  return db.runTransaction(async (tx) => {
    const cs = await tx.get(compRef(db, compId)); if (!cs.exists) throw fail('COMP_NOT_FOUND');
    const comp = cs.data(); if (comp.status === 'ended') throw fail('COMP_ENDED');
    const old = new Map((comp.categories || []).map((c) => [c.id, c]));
    const as = (await tx.get(compRef(db, compId).collection('athletes'))).docs.map((d) => d.data());
    for (const c of categories) if (c.id && !old.has(c.id)) throw fail('CATEGORY_NOT_FOUND', `找不到組別 ${c.id}`);
    const incoming = new Set(categories.map((c) => c.id).filter(Boolean));
    for (const [id, c] of old) if (!incoming.has(id) && as.some((a) => a.categoryId === id)) throw fail('CATEGORY_HAS_ATHLETES', `組別「${c.name}」還有選手，不能刪除`);
    const used = new Set([...old.keys(), ...incoming]); let n = 0; const nextId = () => { let id; do { id = 'c' + (++n); } while (used.has(id)); used.add(id); return id; };
    const names = new Set(); const problems = [];
    const out = categories.map((c, i) => {
      const name = String(c.name || '').trim(); if (!name || name.length > 40) problems.push({ index: String(i), code: 'INVALID_NAME', message: '組別名稱必填且不超過 40 字' });
      if (names.has(name)) problems.push({ index: String(i), code: 'DUPLICATE_NAME', message: `組別名稱重複：${name}` }); names.add(name);
      if (c.id && !old.has(c.id)) throw fail('CATEGORY_NOT_FOUND', `找不到組別 ${c.id}`);
      const prev = c.id ? old.get(c.id) : null; const rounds = {};
      let anyEnabled = false;
      for (const r of ROUNDS) {
        const rc = c.rounds && c.rounds[r]; if (!rc || !rc.enabled) { rounds[r] = { ...(rc || {}), enabled: false, finished: !!(prev && prev.rounds && prev.rounds[r] && prev.rounds[r].finished) }; continue; }
        anyEnabled = true;
        validateRoundConfig(rc).forEach((code) => problems.push({ index: `${i}.${r}`, code, message: `${name} ${r} 輪設定不正確（${code}）` }));
        const wasFinished = !!(prev && prev.rounds && prev.rounds[r] && prev.rounds[r].finished);
        // 賽制不可在輪次已結束後更改（成績已定案）
        if (wasFinished && prev.rounds[r].mode !== rc.mode) problems.push({ index: `${i}.${r}`, code: 'MODE_LOCKED', message: `${name} ${r} 輪已結束，不可更改賽制` });
        // 賽事開始（狀態 live）後不可更改既有路線的名稱（成績與裁判頁、觀眾頁都用這個名稱）；要改請先把賽事狀態調回「未開始」
        if (comp.status === 'live' && prev && prev.rounds && prev.rounds[r] && prev.rounds[r].enabled) {
          const pr = prev.rounds[r].routes || []; const nr = rc.routes || [];
          const changed = pr.some((x, k) => nr[k] && String((x && x.name) || '') !== String((nr[k] && nr[k].name) || ''));
          if (changed) problems.push({ index: `${i}.${r}`, code: 'ROUTE_NAMES_LOCKED', message: `${name} ${r} 輪：賽事已開始，不可更改路線名稱` });
          // 同樣鎖住分數設定：小蜘蛛人的各種分數（輪次預設與各路線自己的）、大亂鬥的路線總分
          const norm = (v) => JSON.stringify(v == null ? null : v);
          const scoreChanged = norm(prev.rounds[r].defaultTiers) !== norm(rc.defaultTiers) || norm(prev.rounds[r].defaultPoints) !== norm(rc.defaultPoints)
            || pr.some((x, k) => nr[k] && (norm(x && x.tiers) !== norm(nr[k] && nr[k].tiers) || norm(x && x.points) !== norm(nr[k] && nr[k].points)));
          if (scoreChanged) problems.push({ index: `${i}.${r}`, code: 'ROUTE_SCORES_LOCKED', message: `${name} ${r} 輪：賽事已開始，不可更改路線分數設定` });
        }
        rounds[r] = { ...rc, finished: wasFinished };
      }
      if (!anyEnabled) problems.push({ index: String(i), code: 'NO_ROUND', message: `${name || '組別'} 至少要啟用一個輪次` });
      return { ...(prev || {}), id: c.id || nextId(), name, color: c.color || (prev && prev.color) || '', rounds };
    });
    if (problems.length) { const e = fail('INVALID_CATEGORIES', problems[0].message); e.problems = problems; throw e; }
    tx.update(compRef(db, compId), { categories: out });
    tx.set(compRef(db, compId).collection('audit').doc(`k${Date.now()}_${Math.random().toString(36).slice(2, 7)}`), { type: 'categories.save', at: new Date().toISOString(), by: actor && actor.id || null, byName: actor && actor.name || null, count: out.length });
    return { categories: out };
  });
}

module.exports = { updateSettings, saveCategories, clearPractice };
