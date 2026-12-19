# 新計分資料庫 `comp`：建立紀錄與現況（2026-12-14）

已在主專案 `redrock-dev-a35c1` 建立具名資料庫 **`comp`**（尚未有任何資料、尚未被任何程式使用；`COMP_DB_MODE` 仍是預設 `legacy`）。

| 項目 | 現況（建立後實際讀回） |
|---|---|
| 位置／類型 | asia-east1（與主庫同區）、Firestore Native、STANDARD |
| 刪除保護 | **已開啟**（DELETE_PROTECTION_ENABLED） |
| 時間點還原（PITR） | **已開啟**，保留 7 天（604800 秒），可回到任一分鐘 |
| 備份排程 | ①每日、保留 30 天 ②每週日、保留 90 天（皆在 `comp` 庫底下，與主庫排程各自獨立） |
| 規則 | **預設全封閉**（未部署任何規則）。決定：所有讀寫走後端 Admin SDK（觀眾、裁判也走後端 API，見 spec §6、§7），所以不需要開放任何用戶端權限 |
| 連線驗證 | 後端金鑰可在 `comp` 庫寫入、讀回、交易、刪除（探測文件已刪）；不帶憑證直接讀 REST 回 403 |

**管理指令（需要時用）**
- 檢視：`firebase firestore:databases:get comp --project redrock-dev-a35c1`
- 備份排程：`firebase firestore:backups:schedules:list --project redrock-dev-a35c1 -d comp`
- 因為刪除保護開啟，要刪庫必須先 `firebase firestore:databases:update comp --delete-protection DISABLED`

**尚未做**
1. **還原演練**：第一份備份要等排程在下一個週期產生；之後從備份還原成臨時資料庫（例如 `comp-restore-test`）、讀回比對、刪除臨時庫。PITR 的讀取式還原也要演練一次。
2. 把真實賽事遷移進來：`scripts/migrateComp.js --commit --only <賽事id>`（需 `COMP_DB_MODE=merged`，且影子比對全一致才會寫）；**12/19 模擬賽結束前不遷移、不切換**。
3. 費用：Blaze 方案才能建立具名資料庫（已建立成功，代表專案已是 Blaze）；PITR 與備份依儲存量計費，資料量極小，預期可忽略；實際費用請在帳單頁確認。

## PITR 還原演練（2026-12-14 完成）
**做法**：在 `comp` 寫入 32 筆演練資料（1 場賽事、30 位選手、1 份成績）並記下指紋 → 約 1 分鐘後故意刪除 5 位選手、改壞一筆成績與賽事設定（指紋改變）→ 用 `firebase firestore:databases:clone projects/…/databases/comp projects/…/databases/comp-restore-test --snapshot-time 2026-12-14T12:58:00Z`（損壞前的整分鐘）複製出臨時庫 → 讀回比對。
**結果**：還原庫文件數與指紋與損壞前**完全一致**（32 筆、`6f9430af175eb3bd`）；被刪的選手回來了、賽事名稱與計分開關回到損壞前。**複製耗時約 10 分鐘左右（含等待還原完成；資料量極小，主要是建庫時間）**，期間臨時庫會回「正在還原」（`FAILED_PRECONDITION`）直到完成。
**清理**：演練資料已從 `comp` 刪除（`comp` 回到空庫）；臨時庫已刪除（需先 `--delete-protection DISABLED`，且刪除要在關閉保護後稍等再下，否則回 409）；`comp` 的刪除保護與 PITR 維持開啟。
**實際還原流程（給日後使用）**：①先停止該賽事計分（`scoringOpen` 關閉）②用 PITR 複製成臨時庫（時間點取錯誤發生前的整分鐘）③在臨時庫讀回、比對差異④只用後端 API 把需要的欄位寫回正式庫（**不整庫覆蓋**）⑤刪除臨時庫。
**尚未演練**：從「備份」還原（需等 `comp` 庫產生第一份每日備份，預期 12/14 晚間～12/15 凌晨）。
