const test = require('node:test'); const assert = require('node:assert');
const W = require('./compWrite');
const comp = (extra) => ({ status: 'live', scoringOpen: true, categories: [{ id: 'c', rounds: { Q: { enabled: true, finished: true, mode: 'ifsc', routes: [{}, {}, {}] } } }], ...extra });
const actor = { kind: 'judge', assignments: [{ categoryId: 'c', round: 'Q', fromRoute: 1, toRoute: 3 }] };
test('正式計分：輪次已結賽仍擋', () => { assert.throws(() => W.authorizeResultWrite({ comp: comp(), actor, categoryId: 'c', round: 'Q', routeIndex: 0 }), (e) => e.code === 'ROUND_FINISHED'); });
test('演練：不受結賽限制，但仍受指派範圍限制', () => {
  assert.ok(W.authorizeResultWrite({ comp: comp(), actor, categoryId: 'c', round: 'Q', routeIndex: 0, practice: true }));
  assert.throws(() => W.authorizeResultWrite({ comp: comp(), actor: { kind: 'judge', assignments: [] }, categoryId: 'c', round: 'Q', routeIndex: 0, practice: true }), (e) => e.code === 'NOT_ASSIGNED');
});
