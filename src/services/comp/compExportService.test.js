const test = require('node:test'); const assert = require('node:assert/strict');
const fs = require('fs'); const path = require('path'); const XLSX = require('xlsx');
const { makeDb } = require('./fakeDb'); const X = require('./compExportService'); const P = require('./compPublicService');
async function seed() {
  const { toNew } = await import('../../comp-engine/toNew.js');
  const fx = JSON.parse(fs.readFileSync(path.join(__dirname, '../../comp-engine/__fixtures__/legacy-comp2.json'), 'utf8'));
  const nw = toNew(fx.comp, { ...fx.scores.ifsc, ifsc: fx.scores.ifsc, spider: fx.scores.spider, rumble: fx.scores.rumble });
  nw.competition.listed = true; const s = { 'competitions/c': nw.competition };
  nw.athletes.forEach((a) => { s[`competitions/c/athletes/${a.id}`] = a; }); for (const r of ['Q', 'S', 'F']) s[`competitions/c/results/${r}`] = nw.results[r];
  return { db: makeDb(s), nw };
}
test('匯出：成績、出場序、單輪出場序都能產生有效 xlsx', async () => {
  P.clearCache(); const { db, nw } = await seed();
  for (const kind of ['results', 'order']) { const r = await X.exportCompetition(db, { compId: 'c', kind }); const wb = XLSX.read(r.buffer, { type: 'buffer' }); assert.ok(wb.SheetNames.length > 0); assert.match(r.filename, /\.xlsx$/); }
  const cat = nw.competition.categories[0]; const rd = ['Q', 'S', 'F'].find((r) => cat.rounds[r].enabled);
  const one = await X.exportCompetition(db, { compId: 'c', kind: 'order-one', categoryId: cat.id, round: rd });
  assert.equal(XLSX.read(one.buffer, { type: 'buffer' }).SheetNames.length, 1);
  await assert.rejects(X.exportCompetition(db, { compId: 'c', kind: 'x' }), (e) => e.code === 'INVALID_KIND');
  await assert.rejects(X.exportCompetition(db, { compId: 'c', kind: 'order-one', categoryId: 'zz', round: 'Q' }), (e) => e.code === 'CATEGORY_NOT_FOUND');
});
test('贊助商：期間內才顯示、hidden 不顯示、依 sortOrder', async () => {
  const db = makeDb({ 'sponsors/_settings': { startDate: '2026-12-01', endDate: '2026-12-31' }, 'sponsors/a': { name: 'A', logo: 'data:1', sortOrder: 2 }, 'sponsors/b': { name: 'B', logo: 'data:2', sortOrder: 1 }, 'sponsors/c': { name: 'C', logo: 'data:3', hidden: true }, 'sponsors/d': { name: 'D' } });
  P.clearCache(); assert.deepEqual((await P.getSponsors(db, '2026-12-19')).map((s) => s.name), ['B', 'A']);
  P.clearCache(); assert.deepEqual(await P.getSponsors(db, '2027-01-02'), []);
  P.clearCache(); assert.deepEqual(await P.getSponsors(makeDb({ 'sponsors/a': { logo: 'x' } }), '2026-12-19'), []);
});
