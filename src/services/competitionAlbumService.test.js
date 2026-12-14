const test = require('node:test'); const assert = require('node:assert/strict');
const A = require('./competitionAlbumService');
const mk = (data) => ({ collection: (n) => ({
  where: (f, _, v) => ({ get: async () => ({ docs: (data[n] || []).filter((x) => x[f] === v).map((x) => ({ id: x.id, data: () => x })) }) }),
  doc: (id) => ({ get: async () => { const x = (data[n] || []).find((y) => y.id === id); return { exists: !!x, data: () => x }; } }),
}) });
const data = {
  members: [{ id: 'kid1', parentMemberId: 'p1' }, { id: 'kid2', parentMemberId: 'other' }],
  competitionRegistrations: [
    { id: 'r1', memberId: 'p1', competitionId: 'c1', status: 'confirmed' }, { id: 'r2', memberId: 'kid1', competitionId: 'c2', status: 'confirmed' },
    { id: 'r3', memberId: 'p1', competitionId: 'c3', status: 'cancelled' }, { id: 'r4', memberId: 'kid2', competitionId: 'c1', status: 'confirmed' },
    { id: 'r5', memberId: 'p1', competitionId: 'c4', status: 'confirmed' }, { id: 'r6', memberId: 'p1', competitionId: 'c5', status: 'confirmed' }],
  competitions: [
    { id: 'c1', name: '近期賽', eventDate: '2026-12-13', compDocId: 'X1' }, { id: 'c2', name: '孩子賽', eventDate: '2026-12-20', compDocId: 'X2' }, { id: 'c3', name: '取消的', eventDate: '2026-12-13', compDocId: 'X1' },
    { id: 'c4', name: '太久以前', eventDate: '2026-06-01', compDocId: 'X1' }, { id: 'c5', name: '沒對接', eventDate: '2026-12-13' }],
};
const albums = { X1: [{ name: '決賽', url: 'https://photos.app.goo.gl/a' }, { name: '壞連結', url: 'javascript:1' }], X2: [] };
test('我的賽事相簿：含子會員、排除取消／太久以前／沒對接／無相簿，只留 https 連結', async () => {
  const r = await A.myAlbums(mk(data), { memberId: 'p1', today: '2026-12-14', readAlbums: async (id) => albums[id] || null });
  assert.deepEqual(r.map((x) => x.competitionId), ['c1']); assert.deepEqual(r[0].albums, [{ name: '決賽', url: 'https://photos.app.goo.gl/a' }]);
  const r2 = await A.myAlbums(mk(data), { memberId: 'p1', today: '2026-12-14', readAlbums: async (id) => (id === 'X2' ? [{ name: '孩子', url: 'https://x.y/z' }] : albums[id] || null) });
  assert.deepEqual(r2.map((x) => x.competitionId), ['c2', 'c1'], '孩子報名的也列出，依賽事日期新到舊');
});
test('讀取相簿失敗當成沒有，不拋錯；別人的子會員不算', async () => {
  const r = await A.myAlbums(mk(data), { memberId: 'p1', today: '2026-12-14', readAlbums: async () => { throw new Error('boom'); } }); assert.deepEqual(r, []);
  const r3 = await A.myAlbums(mk(data), { memberId: 'stranger', today: '2026-12-14', readAlbums: async () => albums.X1 }); assert.deepEqual(r3, []);
});
