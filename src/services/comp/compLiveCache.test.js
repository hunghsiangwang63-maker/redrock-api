const test = require('node:test'); const assert = require('node:assert/strict');
const { makeDb } = require('./fakeDb'); const L = require('./compLiveCache'); const P = require('./compPublicService');
const mk = () => makeDb({
  'competitions/a': { meta: { name: '甲' }, status: 'live', listed: true, categories: [{ id: 'c1', name: 'A', rounds: {} }] },
  'competitions/h': { meta: { name: '隱' }, listed: false, categories: [] },
  'competitions/a/athletes/r1': { name: '王', bib: '1', categoryId: 'c1', registrationId: 'REG1', phone: '09', participation: { Q: { order: 1 } } },
});
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
test('即時快取：變動立即產生新版本並推播；觀眾資料不含個資', async () => {
  const db = mk(); const l = await L.getLive(db, 'a');
  const p1 = l.payload(); assert.equal(p1.athletes.length, 1); assert.ok(!/REG1|phone|"09"/.test(JSON.stringify(p1)));
  const seen = []; l.subscribe((v) => seen.push(v));
  await db.collection('competitions').doc('a').collection('results').doc('Q').set({ routes: { 0: { r1: { top: true } } } }); await wait(5);
  const p2 = l.payload(); assert.ok(p2.v > p1.v); assert.equal(p2.results.Q.routes[0].r1.top, true); assert.ok(seen.length >= 1);
  await db.collection('competitions').doc('a').collection('athletes').doc('r1').update({ bib: '99' }); await wait(5);
  assert.equal(l.payload().athletes[0].bib, '99');
  // 交易寫入也要觸發（裁判成績走交易）
  const before = l.v; await db.runTransaction(async (tx) => { tx.update(db.collection('competitions').doc('a'), { scoringOpen: true }); }); await wait(5);
  assert.ok(l.v > before); L.stopAll();
});
test('帶版本號：沒變動只回 unchanged；隱藏／不存在賽事 404', async () => {
  const db = mk(); const first = await P.getCompetitionLive(db, 'a');
  assert.deepEqual(await P.getCompetitionLive(db, 'a', first.v), { v: first.v, unchanged: true });
  await db.collection('competitions').doc('a').update({ 'meta.name': '改' }); await wait(5);
  const again = await P.getCompetitionLive(db, 'a', first.v); assert.equal(again.unchanged, undefined); assert.equal(again.competition.meta.name, '改');
  await assert.rejects(P.getCompetitionLive(db, 'h'), (e) => e.code === 'COMP_NOT_FOUND');
  await assert.rejects(P.getCompetitionLive(db, 'zz'), (e) => e.code === 'COMP_NOT_FOUND'); L.stopAll();
});
test('SSE：連線後收到初始版本，資料變動時收到新版本', async () => {
  const express = require('express'); const compDb = require('./compDb'); const db = mk(); const real = compDb.getCompStore; compDb.getCompStore = () => db; process.env.COMP_DB_MODE = 'merged';
  delete require.cache[require.resolve('../../routes/compPublic')]; const router = require('../../routes/compPublic');
  const app = express(); app.use('/p', router); const srv = app.listen(0); const base = `http://127.0.0.1:${srv.address().port}/p/a/stream`;
  try {
    const ctl = new AbortController(); const res = await fetch(base, { signal: ctl.signal }); assert.match(res.headers.get('content-type'), /^text\/event-stream/);
    const reader = res.body.getReader(); const dec = new TextDecoder(); let buf = '';
    const next = async () => { const { value } = await reader.read(); buf += dec.decode(value); return buf; };
    await next(); assert.match(buf, /"v":\d+/);
    const t0 = Date.now(); const first = buf.match(/"v":(\d+)/g).length;
    await db.collection('competitions').doc('a').collection('results').doc('Q').set({ routes: { 0: { r1: { top: true } } } });
    while (buf.match(/"v":(\d+)/g).length === first && Date.now() - t0 < 2000) await next();
    assert.ok(buf.match(/"v":(\d+)/g).length > first, '收到變動推播'); assert.ok(Date.now() - t0 < 1000, '推播延遲 < 1 秒（本機）');
    ctl.abort();
  } finally { srv.closeAllConnections(); srv.close(); compDb.getCompStore = real; delete process.env.COMP_DB_MODE; L.stopAll(); delete require.cache[require.resolve('../../routes/compPublic')]; }
});
