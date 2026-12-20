/**
 * 觀眾端即時快取：對「正在被觀看」的賽事，用 Firestore 即時監聽（賽事文件、選手集合、三個輪次成績）把最新資料放在記憶體，
 * 任何變動立刻產生新版本號（v）並通知 SSE 訂閱者。觀眾請求只讀記憶體——不再為每位觀眾查資料庫，讀取量只與「資料變動次數」有關。
 * 資料庫寫入 → 監聽觸發 → 推播給觀眾，端到端通常不到 1 秒。無人觀看超過 2 分鐘自動停止監聽。
 */
const ROUNDS = ['Q', 'S', 'F'];
const IDLE_MS = 2 * 60 * 1000;

class LiveComp {
  constructor(db, id, { onStop } = {}) {
    this.db = db; this.id = String(id); this.v = 0; this.comp = null; this.athletes = new Map(); this.results = { Q: { routes: {} }, S: { routes: {} }, F: { routes: {} } };
    this.subs = new Set(); this.unsubs = []; this.teams = []; this.teamEvents = []; this.pending = new Set(['comp', 'athletes', 'Q', 'S', 'F', 'teams', 'teamEvents']); this.lastUsed = Date.now(); this.dead = false; this.onStop = onStop; this._payload = null;
    this.ready = new Promise((res, rej) => { this._ready = res; this._fail = rej; });
    this._start();
  }
  _got(k) { this.pending.delete(k); if (!this.pending.size) this._ready(); }
  _changed() { this.v++; this._payload = null; for (const f of this.subs) { try { f(this.v); } catch {} } }
  _start() {
    const ref = this.db.collection('competitions').doc(this.id);
    const err = (e) => { this.dead = true; this._fail(e); this.stop(); };
    this.unsubs.push(ref.onSnapshot((s) => { this.comp = s.exists ? s.data() : null; this._got('comp'); this._changed(); }, err));
    this.unsubs.push(ref.collection('athletes').onSnapshot((s) => { this.athletes = new Map(s.docs.map((d) => [d.id, d.data()])); this._got('athletes'); this._changed(); }, err));
    this.unsubs.push(ref.collection('teams').onSnapshot((s) => { this.teams = s.docs.map((d) => ({ id: d.id, ...d.data() })); this._got('teams'); this._changed(); }, err));
    this.unsubs.push(ref.collection('teamEvents').onSnapshot((s) => { this.teamEvents = s.docs.map((d) => ({ id: d.id, ...d.data() })); this._got('teamEvents'); this._changed(); }, err));
    for (const r of ROUNDS) this.unsubs.push(ref.collection('results').doc(r).onSnapshot((s) => { this.results[r] = s.exists ? s.data() : { routes: {} }; this._got(r); this._changed(); }, err));
  }
  touch() { this.lastUsed = Date.now(); }
  /** 公開資料（最小欄位；與 compPublicService.load 相同形狀）。同一版本只算一次。 */
  payload() {
    if (!this.comp || this.comp.listed === false) return null;
    if (this._payload) return this._payload;
    const c = this.comp;
    this._payload = {
      competition: { meta: c.meta || {}, status: c.status || 'live', categories: c.categories || [], scheduleEvents: c.scheduleEvents || [], photoAlbums: c.photoAlbums || [] },
      athletes: [...this.athletes].map(([id, a]) => ({ id, name: a.name || '', bib: a.bib || '', gender: a.gender || '', team: a.team || '', categoryId: a.categoryId, honorary: !!a.honorary, participation: a.participation || {} })),
      results: this.results, v: this.v,
      ...(c.teamMode && c.teamMode.enabled ? { teamMode: c.teamMode, teams: this.teams.map((t) => ({ id: t.id, name: t.name, members: t.members })), teamEvents: this.teamEvents.filter((e) => !e.voided).map((e) => ({ athleteId: e.athleteId, roundId: e.roundId, routeIndex: e.routeIndex, type: e.type, t: e.t })) } : {}),
    };
    return this._payload;
  }
  subscribe(f) { this.subs.add(f); return () => this.subs.delete(f); }
  stop() { if (this.stopped) return; this.stopped = true; this.unsubs.forEach((u) => { try { u(); } catch {} }); this.unsubs = []; this.subs.clear(); if (this.onStop) this.onStop(this); }
}

const live = new Map();
let sweeper = null;
function ensureSweeper() { if (sweeper) return; sweeper = setInterval(() => { const now = Date.now(); for (const l of [...live.values()]) if (!l.subs.size && now - l.lastUsed > IDLE_MS) l.stop(); }, 30 * 1000); if (sweeper.unref) sweeper.unref(); }

/** 取得（必要時建立並等待第一次載入完成）賽事的即時快取。 */
async function getLive(db, id) {
  let l = live.get(String(id));
  if (!l || l.dead || l.stopped) { l = new LiveComp(db, id, { onStop: (x) => { if (live.get(x.id) === x) live.delete(x.id); } }); live.set(String(id), l); ensureSweeper(); }
  l.touch(); await l.ready; return l;
}
const supportsLive = (db) => typeof db.collection('x').doc('y').onSnapshot === 'function';
const stopAll = () => { for (const l of [...live.values()]) l.stop(); if (sweeper) { clearInterval(sweeper); sweeper = null; } };
module.exports = { getLive, supportsLive, stopAll, LiveComp };
