/** 計分引擎（純函式，ESM）的載入器：後端是 CommonJS，用動態 import 載入 src/comp-engine（由 scripts/sync-comp-engine.sh 同步自 redrock-web）。 */
let p = null;
const loadEngine = () => (p ||= import('../../comp-engine/index.js'));
module.exports = { loadEngine };
