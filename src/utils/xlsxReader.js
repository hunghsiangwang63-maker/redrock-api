/**
 * 安全讀取上傳的試算表（2026-12-05）。
 * 為什麼不用 `xlsx`（SheetJS）解析：它有「原型汙染」與「ReDoS」兩個已知高風險漏洞、且無修補版，
 * 漏洞發生在「解析不受信任的檔案」；改用專案已有的 exceljs 解析。`xlsx` 現在只用來「產生」檔案（不受該漏洞影響）。
 * 只收 .xlsx（zip 內含 xl/ 的 OOXML，開頭 'PK'）與 .csv（純文字）；舊式 .xls 一律請對方另存 .xlsx。
 * 另設列數上限，避免超大檔案拖垮服務。
 */
const ExcelJS = require('exceljs');
const { Readable } = require('stream');

const DEFAULT_MAX_ROWS = 5000;
const DEFAULT_MAX_COLS = 60;

const fail = (code, message) => Object.assign(new Error(message), { code });

// 儲存格值 → 單純的字串／數字（日期轉 YYYY-MM-DD；公式取結果；超連結／富文字取文字）
const flat = (v) => {
  if (v === null || v === undefined) return '';
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? '' : v.toISOString().slice(0, 10);
  if (typeof v === 'object') {
    if (v.error) return '';
    if ('result' in v) return flat(v.result);
    if (Array.isArray(v.richText)) return v.richText.map(t => t.text || '').join('');
    if (v.text !== undefined) return flat(v.text);
    return '';
  }
  return v;
};

/**
 * @returns {Promise<{ sheetName:string, rows:any[][] }>} rows 為「列 × 欄」二維陣列（含表頭列；空儲存格為 ''）
 */
async function readSheetRows(buf, { preferSheet = null, filename = '', maxRows = DEFAULT_MAX_ROWS, maxCols = DEFAULT_MAX_COLS } = {}) {
  if (!Buffer.isBuffer(buf) || !buf.length) throw fail('EMPTY_FILE', '檔案內容是空的');
  const isZip = buf[0] === 0x50 && buf[1] === 0x4b;                       // 'PK'
  const isLegacyXls = buf[0] === 0xd0 && buf[1] === 0xcf && buf[2] === 0x11 && buf[3] === 0xe0; // 舊式 .xls（OLE）
  if (isLegacyXls) throw fail('BAD_TYPE', '不支援舊式 .xls，請另存為 .xlsx 後再上傳');
  const wb = new ExcelJS.Workbook();
  try {
    if (isZip) await wb.xlsx.load(buf);
    else if (/\.csv$/i.test(filename) && !buf.includes(0)) await wb.csv.read(Readable.from([buf]), { map: (v) => v })   // map 原樣：不讓 exceljs 把日期字串轉成 Date（會因時區差一天）;
    else throw fail('BAD_TYPE', '僅支援 .xlsx 或 .csv 檔案');
  } catch (e) {
    if (e.code === 'BAD_TYPE') throw e;
    throw fail('PARSE_ERROR', '無法讀取檔案，請使用範本格式');
  }
  const ws = (preferSheet && wb.getWorksheet(preferSheet)) || wb.worksheets[0];
  if (!ws) throw fail('EMPTY_FILE', '檔案內沒有工作表');
  if (ws.rowCount > maxRows) throw fail('TOO_LARGE', `列數過多（上限 ${maxRows} 列）`);
  const cols = Math.min(ws.columnCount || 0, maxCols);
  const rows = [];
  for (let r = 1; r <= ws.rowCount; r++) {
    const row = ws.getRow(r);
    const arr = [];
    for (let c = 1; c <= cols; c++) arr.push(flat(row.getCell(c).value));
    rows.push(arr);
  }
  return { sheetName: ws.name, rows };
}

// 第一列當欄位名稱、其後每列轉成物件（等同 SheetJS sheet_to_json 的預設行為：整列皆空的略過）
function rowsToObjects(rows) {
  if (!rows.length) return [];
  const head = rows[0].map(h => String(h).trim());
  return rows.slice(1)
    .filter(r => r.some(c => c !== '' && c !== null && c !== undefined))
    .map(r => { const o = {}; head.forEach((h, i) => { if (h && r[i] !== '' && r[i] !== undefined) o[h] = r[i]; }); return o; });
}

module.exports = { readSheetRows, rowsToObjects };
