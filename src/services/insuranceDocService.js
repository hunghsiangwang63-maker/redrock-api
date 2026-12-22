/**
 * 體驗課程保險「要保文件」（富邦旅平險）：上傳富邦寄來的待簽 PDF → 全員建檔且課程完成後，把會員簽名與公司章疊上去，產生可回傳的 PDF。
 *
 * 流程
 *   1. 上傳（saveUpload）：只保留「簽名頁」與「被保險人名冊頁」（其餘頁不需要，也避免存下一堆個資）；
 *      從原檔文字層讀出主被保險人姓名（首頁）與名冊每一列姓名，連同頁碼存起來。
 *   2. 檢查（inspect）：名冊姓名 → 預約的參加者 → 體驗券 → 會員 → 入場文件簽名。全員齊全且體驗日已過才算 ready。
 *   3. 產生（generate）：在固定座標疊上簽名圖與公司大小章；底圖不重畫（四角定位十字、條碼原樣保留）；要保日期不填。
 *
 * 版面座標（pt，左上為原點）依富邦「個人旅行綜合保險」要保書的固定版面量得（2026-12-22 以實際文件校對）。
 * 簽名圖與章只在後端處理，不經前端、不進公開網站。
 */
const { PDFDocument, degrees } = require('pdf-lib');
const { v4: uuidv4 } = require('uuid');
const { getDb } = require('../config/firebase');

const DOC_COLL = 'experienceInsuranceDocs';
const STAMP_KEYS = ['big', 'small'];
const STAMP_COLL = 'insuranceStampImages';   // 每個章（bigTop…）一份文件，避免單一文件超過 1MB
const CHUNK_CHARS = 700 * 1024;          // Firestore 單一文件上限 1MB，base64 分段存
const MAX_UPLOAD = 12 * 1024 * 1024;

// ── 版面（簽名頁：595×842 直向；名冊頁：842×595 橫向）──────────────
const SIG_PAGE = {
  // 主被保險人簽名線（x126~259、y127）上方；未滿 18 歲者的法定代理人簽名線（x405~528、y127）
  insured: { x0: 135, y0: 107, x1: 255, y1: 127 },
  guardian: { x0: 410, y0: 107, x1: 525, y1: 127 },
  // 公司章：要保人欄上、下兩組（大章＋小章）
  // 只存兩張圖（大章、小章），各貼兩處
  stamps: [
    { key: 'big', cx: 165, cy: 48, size: 62 },
    { key: 'small', cx: 232, cy: 66, size: 32 },
    { key: 'big', cx: 165, cy: 175, size: 62 },
    { key: 'small', cx: 232, cy: 152, size: 32 },
  ],
};
const ROSTER = {
  rowTop: 193, rowH: 72.3, firstSerial: 2, maxSerial: 5,   // 序號 1＝同首頁主被保險人，不在名冊簽
  insuredX: [797, 831],                                     // 最右欄「被保險人簽名」（直式，逆時針轉 90°）
  guardianX: [395, 525], guardianH: 36,                     // 「法定代理人/監護人簽名」欄（列上半部）
  nameXMax: 120,
};

const isDataUrl = (s) => typeof s === 'string' && /^data:image\/(png|jpe?g);base64,/i.test(s);
const taiwanToday = () => new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10);

function ageAt(birthday, onDate) {
  const m = String(birthday || '').match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})/);
  if (!m) return null;
  const d = String(onDate || taiwanToday()).match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})/);
  if (!d) return null;
  let a = Number(d[1]) - Number(m[1]);
  if (Number(d[2]) < Number(m[2]) || (Number(d[2]) === Number(m[2]) && Number(d[3]) < Number(m[3]))) a -= 1;
  return a;
}

/** 名冊列號（序號）：由姓名的 y 座標（左上原點）換算；超出範圍回 null。 */
function rosterSerialFromY(y) {
  const k = Math.floor((y - ROSTER.rowTop) / ROSTER.rowH);
  const serial = ROSTER.firstSerial + k;
  return serial >= ROSTER.firstSerial && serial <= ROSTER.maxSerial ? serial : null;
}

let _pdfjs;
async function pdfjs() {
  if (!_pdfjs) _pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  return _pdfjs;
}

/** 讀版面：找簽名頁、名冊頁，並取出主被保險人姓名與名冊各列姓名。 */
async function extractLayout(buffer) {
  const lib = await pdfjs();
  const doc = await lib.getDocument({ data: new Uint8Array(buffer), verbosity: 0, useSystemFonts: false }).promise;
  const out = { numPages: doc.numPages, sigPage: null, rosterPage: null, mainName: null, roster: [] };
  const cjkName = /^[一-鿿·．]{2,6}$/;
  for (let n = 1; n <= doc.numPages; n++) {
    const pg = await doc.getPage(n);
    const vp = pg.getViewport({ scale: 1 });
    const tc = await pg.getTextContent();
    const items = tc.items.map((i) => ({ s: String(i.str || ''), x: i.transform[4], y: vp.height - i.transform[5] }));
    const text = items.map((i) => i.s).join('');
    const flat = text.replace(/\s/g, '');
    if (out.sigPage == null && flat.includes('要保日期') && flat.includes('被保險人簽名') && vp.width < vp.height) out.sigPage = n - 1;
    if (out.rosterPage == null && flat.includes('被保險人名冊') && vp.width > vp.height) {
      out.rosterPage = n - 1;
      for (const it of items) {
        if (it.x < ROSTER.nameXMax && it.y >= ROSTER.rowTop && cjkName.test(it.s.trim())) {
          const serial = rosterSerialFromY(it.y);
          if (serial && !/繼承|要保|姓名/.test(it.s)) out.roster.push({ serial, name: it.s.trim() });
        }
      }
    }
    if (out.mainName == null && flat.includes('專用要保書')) {
      // 首頁「姓名」欄：同一列有表頭字（身分證號碼、出生日期…），排除後取最靠左的姓名
      const cands = items.filter((i) => i.x > 90 && i.x < 220 && i.y > 118 && i.y < 140
        && cjkName.test(i.s.trim()) && !/[號碼姓名證日期性別地址電話]/.test(i.s));
      cands.sort((a, b) => a.x - b.x);
      if (cands[0]) out.mainName = cands[0].s.trim();
    }
  }
  return out;
}

async function trimPdf(buffer, pages) {
  const src = await PDFDocument.load(buffer, { ignoreEncryption: false });
  const dst = await PDFDocument.create();
  const copied = await dst.copyPages(src, pages);
  copied.forEach((p) => dst.addPage(p));
  return Buffer.from(await dst.save());
}

async function putBlob(db, docId, buffer) {
  const b64 = buffer.toString('base64');
  const parts = Math.ceil(b64.length / CHUNK_CHARS);
  const col = db.collection(DOC_COLL).doc(docId).collection('parts');
  for (let i = 0; i < parts; i++) await col.doc(String(i).padStart(3, '0')).set({ i, data: b64.slice(i * CHUNK_CHARS, (i + 1) * CHUNK_CHARS) });
  return parts;
}
async function getBlob(db, docId) {
  const snap = await db.collection(DOC_COLL).doc(docId).collection('parts').get();
  const b64 = snap.docs.map((d) => d.data()).sort((a, b) => a.i - b.i).map((d) => d.data).join('');
  return Buffer.from(b64, 'base64');
}

/** 上傳富邦寄來的待簽要保書（PDF）。 */
async function saveUpload({ bookingId, label, fileName, buffer, mainName, staff }) {
  const db = getDb();
  if (!buffer || buffer.length < 1000 || buffer.slice(0, 5).toString() !== '%PDF-') throw { code: 'NOT_PDF', message: '請上傳 PDF 檔' };
  if (buffer.length > MAX_UPLOAD) throw { code: 'TOO_LARGE', message: '檔案過大（上限 12MB）' };
  const bDoc = await db.collection('experienceBookings').doc(bookingId).get();
  if (!bDoc.exists) throw { code: 'NOT_FOUND', message: '查無此預約' };
  let layout;
  try { layout = await extractLayout(buffer); } catch (e) { throw { code: 'BAD_PDF', message: '無法讀取此 PDF（檔案損毀或加密）' }; }
  if (layout.sigPage == null) throw { code: 'NO_SIGNATURE_PAGE', message: '找不到「簽名頁」，請確認是富邦的旅平險要保書' };
  const main = String(mainName || layout.mainName || '').trim() || null;
  const roster = layout.rosterPage != null ? layout.roster : [];
  const pages = layout.rosterPage != null ? [layout.sigPage, layout.rosterPage] : [layout.sigPage];
  const trimmed = await trimPdf(buffer, pages);
  const id = uuidv4();
  const nParts = await putBlob(db, id, trimmed);
  await db.collection(DOC_COLL).doc(id).set({
    id, bookingId, label: String(label || '').slice(0, 20), fileName: String(fileName || '').slice(0, 120),
    mainName: main, roster, hasRoster: layout.rosterPage != null, parts: nParts, bytes: trimmed.length,
    uploadedAt: new Date(), uploadedBy: staff?.id || null, uploadedByName: staff?.name || '',
  });
  return { id, mainName: main, roster, hasRoster: layout.rosterPage != null };
}

/** 逐人檢查：姓名 → 參加者 → 體驗券 → 會員 → 簽名。 */
async function inspect(docId) {
  const db = getDb();
  const dDoc = await db.collection(DOC_COLL).doc(docId).get();
  if (!dDoc.exists) throw { code: 'NOT_FOUND', message: '查無此文件' };
  const d = dDoc.data();
  const bDoc = await db.collection('experienceBookings').doc(d.bookingId).get();
  if (!bDoc.exists) throw { code: 'NOT_FOUND', message: '查無此預約' };
  const booking = bDoc.data();
  const tickets = (await db.collection('singleEntryTickets').where('experienceBookingId', '==', d.bookingId).get()).docs
    .map((x) => x.data()).filter((t) => t.status !== 'cancelled');
  const participants = Array.isArray(booking.participants) ? booking.participants : [];
  const people = [];
  const seen = new Set();
  const add = (serial, name) => { if (name && !seen.has(name)) { seen.add(name); people.push({ serial, name }); } };
  add(1, d.mainName);
  (d.roster || []).forEach((r) => add(r.serial, r.name));

  for (const p of people) {
    const part = participants.find((x) => String(x.name || '').trim() === p.name);
    p.age = part ? ageAt(part.birthday, booking.bookingDate) : null;
    p.minor = p.age != null && p.age < 18;
    if (!part) { p.status = 'no_participant'; p.reason = '預約的參加者名單沒有這個姓名'; continue; }
    const t = tickets.find((x) => String(x.participantName || '').trim() === p.name);
    if (!t || !t.memberId) { p.status = 'no_member'; p.reason = '尚未建立會員／尚未指定'; continue; }
    const m = await db.collection('members').doc(t.memberId).get();
    const w = await db.collection('waivers').doc(t.memberId).get();
    const mem = m.exists ? m.data() : {};
    const wv = w.exists ? w.data() : {};
    p.memberId = t.memberId; p.isChildAccount = !!mem.isChildAccount;
    p.minor = p.minor || !!mem.isMinor || !!mem.isChildAccount;
    const own = isDataUrl(wv.memberSignatureUrl) ? wv.memberSignatureUrl : null;
    const child = isDataUrl(wv.childSignatureUrl) ? wv.childSignatureUrl : null;
    const parent = isDataUrl(wv.parentSignatureUrl) ? wv.parentSignatureUrl : null;
    if (!own && !child) { p.status = 'no_signature'; p.reason = '會員尚未簽署入場文件'; continue; }
    if (mem.isChildAccount) {            // 家庭子會員：自己的簽名優先，沒有就由家長（代簽）；法定代理人＝家長
      p.insuredSig = child || own; p.guardianSig = own;
    } else if (p.minor) {                // 獨立未成年：本人簽名；法定代理人需已簽
      p.insuredSig = own; p.guardianSig = parent;
      if (!parent) { p.status = 'no_guardian'; p.reason = '法定代理人尚未簽署'; continue; }
    } else {
      p.insuredSig = own;
    }
    p.status = 'ok';
  }
  const event = booking.bookingDate || null;
  const eventDone = !!event && event <= taiwanToday();
  const problems = people.filter((p) => p.status !== 'ok');
  const stamps = await getStampStatus(db);
  const ready = eventDone && problems.length === 0 && people.length > 0 && stamps.complete;
  const blockers = [];
  if (!event) blockers.push('預約沒有體驗日期');
  else if (!eventDone) blockers.push(`體驗日 ${event} 尚未結束`);
  if (!people.length) blockers.push('讀不到被保險人姓名');
  if (!stamps.complete) blockers.push('尚未設定公司大小章');
  return {
    id: docId, label: d.label, fileName: d.fileName, bookingId: d.bookingId, hasRoster: d.hasRoster,
    uploadedAt: d.uploadedAt, uploadedByName: d.uploadedByName, eventDate: event, eventDone, ready,
    blockers, people: people.map(({ insuredSig, guardianSig, ...rest }) => rest), _people: people,
  };
}

async function getStampStatus(db) {
  const snap = await db.collection(STAMP_COLL).get();
  const v = {};
  snap.docs.forEach((d) => { v[d.id] = d.data().image; });
  // 相容舊資料（原本分「上、下」四格）：沒有 big／small 時沿用舊的
  v.big = v.big || v.bigTop || v.bigBottom;
  v.small = v.small || v.smallTop || v.smallBottom;
  const keys = STAMP_KEYS;
  return { complete: keys.every((k) => isDataUrl(v[k])), have: keys.filter((k) => isDataUrl(v[k])), data: v };
}
async function saveStamps(images, staff) {
  const db = getDb();
  const keys = STAMP_KEYS;
  for (const k of keys) if (images[k] !== undefined) {
    if (!isDataUrl(images[k])) throw { code: 'BAD_IMAGE', message: `${k} 需為 PNG 或 JPEG 圖檔` };
    if (images[k].length > 950 * 1024) throw { code: 'TOO_LARGE', message: `${k} 圖檔過大` };
    await db.collection(STAMP_COLL).doc(k).set({ image: images[k], updatedAt: new Date(), updatedBy: staff?.name || '' });
  }
  return (await getStampStatus(db)).have;
}

async function embed(pdf, dataUrl) {
  const m = dataUrl.match(/^data:image\/(png|jpe?g);base64,(.*)$/i);
  const bytes = Buffer.from(m[2], 'base64');
  return /png/i.test(m[1]) ? pdf.embedPng(bytes) : pdf.embedJpg(bytes);
}
/** 把圖片等比縮放放進方框（左上原點座標）；rotate90＝逆時針轉 90° 後放入（名冊直式簽名）。 */
function place(page, img, box, pageH, rotate90) {
  const bw = box.x1 - box.x0, bh = box.y1 - box.y0;
  const { width: iw, height: ih } = img;
  if (!rotate90) {
    const s = Math.min(bw / iw, bh / ih), w = iw * s, h = ih * s;
    page.drawImage(img, { x: box.x0 + (bw - w) / 2, y: pageH - box.y1 + (bh - h) / 2, width: w, height: h });
  } else {
    const s = Math.min(bh / iw, bw / ih), w = iw * s, h = ih * s;   // 轉後：寬 h、高 w
    page.drawImage(img, { x: box.x0 + (bw - h) / 2 + h, y: pageH - box.y1 + (bh - w) / 2, width: w, height: h, rotate: degrees(90) });
  }
}

/** 產生簽好名蓋好章的 PDF。force＝缺項目時仍產生（缺的留白）。 */
async function generate(docId, { force = false } = {}) {
  const db = getDb();
  const info = await inspect(docId);
  if (!info.ready && !force) throw { code: 'NOT_READY', message: info.blockers.concat(info.people.filter((p) => p.status !== 'ok').map((p) => `${p.name}：${p.reason}`)).join('；') || '尚未齊全' };
  const stamps = (await getStampStatus(db)).data;
  const buffer = await getBlob(db, docId);
  const pdf = await PDFDocument.load(buffer);
  const sigPage = pdf.getPage(0);
  const sigH = sigPage.getHeight();
  const people = info._people;
  const main = people.find((p) => p.serial === 1);

  if (main && main.insuredSig) place(sigPage, await embed(pdf, main.insuredSig), SIG_PAGE.insured, sigH, false);
  if (main && main.minor && main.guardianSig) place(sigPage, await embed(pdf, main.guardianSig), SIG_PAGE.guardian, sigH, false);
  for (const s of SIG_PAGE.stamps) {
    if (!isDataUrl(stamps[s.key])) continue;
    const img = await embed(pdf, stamps[s.key]);
    place(sigPage, img, { x0: s.cx - s.size / 2, y0: s.cy - s.size / 2, x1: s.cx + s.size / 2, y1: s.cy + s.size / 2 }, sigH, false);
  }
  if (pdf.getPageCount() > 1) {
    const rp = pdf.getPage(1); const rh = rp.getHeight();
    for (const p of people.filter((x) => x.serial >= ROSTER.firstSerial)) {
      const y0 = ROSTER.rowTop + (p.serial - ROSTER.firstSerial) * ROSTER.rowH;
      if (p.insuredSig) place(rp, await embed(pdf, p.insuredSig), { x0: ROSTER.insuredX[0], y0: y0 + 3, x1: ROSTER.insuredX[1], y1: y0 + ROSTER.rowH - 3 }, rh, true);
      if (p.minor && p.guardianSig) place(rp, await embed(pdf, p.guardianSig), { x0: ROSTER.guardianX[0], y0: y0 + 3, x1: ROSTER.guardianX[1], y1: y0 + ROSTER.guardianH }, rh, false);
    }
  }
  return { buffer: Buffer.from(await pdf.save()), info };
}

async function list(bookingId) {
  const db = getDb();
  const snap = await db.collection(DOC_COLL).where('bookingId', '==', bookingId).get();
  const out = [];
  for (const d of snap.docs) { const i = await inspect(d.id); const { _people, ...rest } = i; out.push(rest); }
  return out.sort((a, b) => String(a.label).localeCompare(String(b.label)));
}

async function remove(docId) {
  const db = getDb();
  const ref = db.collection(DOC_COLL).doc(docId);
  const parts = await ref.collection('parts').get();
  for (const p of parts.docs) await p.ref.delete();
  await ref.delete();
}

module.exports = {
  saveUpload, inspect, generate, list, remove, saveStamps, getStampStatus, extractLayout,
  _test: { ageAt, rosterSerialFromY, ROSTER, SIG_PAGE, place },
};
