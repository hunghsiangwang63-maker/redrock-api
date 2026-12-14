/** Excel 匯出（觀眾端與管理端共用）：表格內容由共用引擎產生（與舊系統匯出逐格一致），這裡只負責寫成 xlsx。 */
const XLSX = require('xlsx');
const { loadEngine } = require('./compEngine');
const { getCompetition } = require('./compPublicService');

const fail = (code, message) => { const e = new Error(message || code); e.code = code; return e; };
const RN = { Q: '資格賽', S: '準決賽', F: '決賽' };

function toBuffer(sheets) {
  if (!sheets.length) throw fail('NO_DATA', '沒有可匯出的資料');
  const wb = XLSX.utils.book_new();
  for (const s of sheets) { const ws = XLSX.utils.aoa_to_sheet(s.rows); ws['!cols'] = s.rows[0].map((h) => ({ wch: Math.max(6, Math.min(16, String(h).length * 2)) })); XLSX.utils.book_append_sheet(wb, ws, s.name.replace(/[\\/?*[\]:]/g, '_')); }
  return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
}

/** kind：results（全部成績）、order（全部出場序）、order-one（單一組別輪次，需 categoryId＋round）。回傳 { buffer, filename }。 */
async function exportCompetition(db, { compId, kind, categoryId, round }) {
  const E = await loadEngine();
  const data = await getCompetition(db, compId);
  const model = E.fromNew({ competition: data.competition, athletes: data.athletes, results: data.results });
  const name = data.competition.meta.name || '比賽'; const day = new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10);
  let sheets, label;
  if (kind === 'results') { sheets = E.resultSheets(model); label = '成績'; }
  else if (kind === 'order') { sheets = E.orderSheets(model); label = '出場序'; }
  else if (kind === 'order-one') {
    const ci = data.competition.categories.findIndex((c) => c.id === categoryId); if (ci < 0) throw fail('CATEGORY_NOT_FOUND');
    if (!RN[round]) throw fail('INVALID_ROUND');
    const s = E.ifscOrderSheet(model, ci, round); sheets = s ? [s] : []; label = `${data.competition.categories[ci].name}${RN[round]}_出場序`;
  } else throw fail('INVALID_KIND');
  return { buffer: toBuffer(sheets), filename: `${name}_${label}_${day}.xlsx` };
}
module.exports = { exportCompetition };
