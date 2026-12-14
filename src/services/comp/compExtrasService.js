/** 現場流程表（全場活動：技術會議、頒獎…）與賽事照片相簿。管理者整份取代（資料量小、單人編輯）；相簿在賽事已結束後仍可編輯（同舊系統例外）。 */
const fail = (code, message) => { const e = new Error(message || code); e.code = code; return e; };
const compRef = (db, id) => db.collection('competitions').doc(id);
const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;

async function load(db, id) { const s = await compRef(db, id).get(); if (!s.exists) throw fail('COMP_NOT_FOUND'); return s.data(); }

async function setScheduleEvents(db, { compId, events }) {
  const comp = await load(db, compId); if (comp.status === 'ended') throw fail('COMP_ENDED');
  if (!Array.isArray(events) || events.length > 60) throw fail('INVALID_EVENTS', '流程表最多 60 筆');
  const out = events.map((e, i) => {
    const title = String(e.title || '').trim(); if (!title || title.length > 40) throw fail('INVALID_EVENTS', `第 ${i + 1} 筆：標題必填且不超過 40 字`);
    if (e.date && !/^\d{4}-\d{2}-\d{2}$/.test(e.date)) throw fail('INVALID_EVENTS', `第 ${i + 1} 筆：日期格式不正確`);
    for (const k of ['start', 'end']) if (e[k] && !TIME.test(e[k])) throw fail('INVALID_EVENTS', `第 ${i + 1} 筆：時間格式不正確`);
    if (e.start && e.end && e.end < e.start) throw fail('INVALID_EVENTS', `第 ${i + 1} 筆：結束早於開始`);
    return { title, date: e.date || '', start: e.start || '', end: e.end || '', note: String(e.note || '').slice(0, 200) };
  });
  await compRef(db, compId).update({ scheduleEvents: out }); return { scheduleEvents: out };
}

async function setPhotoAlbums(db, { compId, albums }) {
  await load(db, compId);
  if (!Array.isArray(albums) || albums.length > 20) throw fail('INVALID_ALBUMS', '相簿最多 20 個');
  const out = albums.map((a, i) => {
    const name = String(a.name || '').trim(); const url = String(a.url || '').trim();
    if (!name || name.length > 30) throw fail('INVALID_ALBUMS', `第 ${i + 1} 筆：名稱必填且不超過 30 字`);
    if (!/^https:\/\/[^\s]{4,300}$/.test(url)) throw fail('INVALID_ALBUMS', `第 ${i + 1} 筆：連結必須是 https 網址`);
    return { name, url };
  });
  await compRef(db, compId).update({ photoAlbums: out }); return { photoAlbums: out };
}
module.exports = { setScheduleEvents, setPhotoAlbums };
