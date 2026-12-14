// 測試用記憶體資料庫：支援 collection/doc/get/update（含欄位路徑）/set、runTransaction。僅供單元測試。
const clone = (o) => JSON.parse(JSON.stringify(o));
function setPath(obj, path, val) { const ks = path.split('.'); let o = obj; ks.slice(0, -1).forEach((k) => { o = (o[k] ||= {}); }); if (val === '__DEL__') delete o[ks[ks.length - 1]]; else o[ks[ks.length - 1]] = val; }
function makeDb(seed = {}) {
  const store = new Map(Object.entries(clone(seed)));
  const ref = (path) => ({
    path, id: path.split('/').pop(),
    collection: (n) => colRef(path + '/' + n),
    get: async () => ({ exists: store.has(path), id: path.split('/').pop(), data: () => clone(store.get(path)) }),
    update: async (u) => applyUpdate(path, u), delete: async () => { store.delete(path); }, set: async (d) => { store.set(path, clone(d)); },
  });
  let autoN = 0;
  const colRef = (path) => ({ path, add: async (d) => { const id = 'auto' + (++autoN); store.set(path + '/' + id, clone(d)); return { id }; }, doc: (id) => ref(path + '/' + id), get: async () => ({ docs: [...store.keys()].filter((k) => k.startsWith(path + '/') && !k.slice(path.length + 1).includes('/')).map((k) => ({ id: k.split('/').pop(), data: () => clone(store.get(k)) })) }) });
  function applyUpdate(path, u) { const d = store.get(path); if (!d) throw new Error('NOT_FOUND ' + path); for (const [k, v] of Object.entries(u)) setPath(d, k, v); }
  const db = {
    collection: (n) => colRef(n), store,
    batch() { const ops = []; return { set: (r, d) => ops.push([r.path, null, d]), update: (r, u) => ops.push([r.path, u]), delete: (r) => ops.push([r.path, null, undefined, true]), commit: async () => { ops.forEach(([p, u, d, del]) => (del ? store.delete(p) : u ? applyUpdate(p, u) : store.set(p, clone(d)))); } }; },
    async runTransaction(fn) {
      const writes = [];
      const tx = { get: (r) => r.get(), update: (r, u) => writes.push([r.path, u]), set: (r, d) => writes.push([r.path, null, d]), delete: (r) => writes.push([r.path, null, undefined, true]) };
      const out = await fn(tx); writes.forEach(([p, u, d, del]) => (del ? store.delete(p) : u ? applyUpdate(p, u) : store.set(p, clone(d)))); return out;
    },
  };
  return db;
}
module.exports = { makeDb };
