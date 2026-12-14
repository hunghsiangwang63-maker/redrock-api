const test = require('node:test'); const assert = require('node:assert/strict');
const { makeDb } = require('./fakeDb'); const X = require('./compExtrasService');
const code = async (p) => { try { await p; } catch (e) { return e.code; } return null; };
test('流程表與相簿驗證；已結束賽事流程表鎖定、相簿仍可編輯', async () => {
  const db = makeDb({ 'competitions/c': { status: 'live' } });
  assert.equal(await code(X.setScheduleEvents(db, { compId: 'c', events: [{ title: '' }] })), 'INVALID_EVENTS');
  assert.equal(await code(X.setScheduleEvents(db, { compId: 'c', events: [{ title: 'a', start: '10:00', end: '09:00' }] })), 'INVALID_EVENTS');
  assert.equal(await code(X.setScheduleEvents(db, { compId: 'c', events: [{ title: 'a', start: '25:00' }] })), 'INVALID_EVENTS');
  await X.setScheduleEvents(db, { compId: 'c', events: [{ title: '技術會議', date: '2026-12-19', start: '08:30', end: '09:00' }] });
  assert.equal(db.store.get('competitions/c').scheduleEvents[0].title, '技術會議');
  assert.equal(await code(X.setPhotoAlbums(db, { compId: 'c', albums: [{ name: 'x', url: 'javascript:alert(1)' }] })), 'INVALID_ALBUMS');
  db.store.get('competitions/c').status = 'ended';
  assert.equal(await code(X.setScheduleEvents(db, { compId: 'c', events: [] })), 'COMP_ENDED');
  await X.setPhotoAlbums(db, { compId: 'c', albums: [{ name: '決賽', url: 'https://photos.app.goo.gl/abc' }] });
  assert.equal(db.store.get('competitions/c').photoAlbums.length, 1);
});
