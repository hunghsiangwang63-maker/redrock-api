# 計分系統併入：新資料庫規則、後端介面、員工端架構、營運流程（草稿，2026-12-14）

> 配合 `docs/comp-merge-plan.md`、`docs/comp-data-model.md`。**全部是規格草稿，尚未實作、尚未部署。**
> ⚠️ Firestore 規則草稿**尚未用模擬器測試**（本機沒有 Java／模擬器，需先安裝或在 CI 跑）；上線前一定要有規則單元測試。

## 1. 新資料庫規則草稿（具名資料庫 `comp`，位於主專案 `redrock-dev-a35c1`）
原則：**公開只讀最小資料；所有管理寫入走後端 Admin SDK（繞過規則）；裁判只能寫「自己被指派那場」的成績。**
```
rules_version = '2';
service cloud.firestore {
  match /databases/comp/documents {
    function isJudgeOf(compId) { return request.auth != null && request.auth.token.role == 'judge' && request.auth.token.compId == compId; }
    function open(compId) { let c = get(/databases/comp/documents/competitions/$(compId)).data; return c.status != 'ended' && c.scoringOpen == true; }

    match /competitions/{compId} {
      allow read: if true;           // 內容不含個資、不含任何帳號資料（欄位白名單由後端寫入時保證）
      allow write: if false;         // 管理寫入只走後端
      match /athletes/{id} { allow read: if true; allow write: if false; }
      match /results/{round} {
        allow read: if true;
        // 裁判只能寫成績文件，且賽事進行中、計分開放
        allow write: if isJudgeOf(compId) && open(compId);
      }
    }
    match /{document=**} { allow read, write: if false; }
  }
}
```
**待評估**：①成績文件目前整份可寫（舊規則同樣）；要做到「只能寫自己被指派的路線」需把路線分文件或在規則內比對 token 的 `assignments`（token 內放 `{categoryId, round, fromRoute, toRoute}`），規則內檢查 `request.resource.data.diff(resource.data).affectedKeys()` 的鍵是否落在指派範圍——要實測成本與可行性，必要時改為「裁判寫入走後端 API」（每次輸入一次 HTTP，延遲可接受）。②觀眾端即時更新靠 `onSnapshot` 讀公開文件，讀取量需用 12/13 賽事實際用量估算（P0 待辦 10）。

## 2. 後端介面規格（`redrock-api`）
**資料庫切換**：`COMP_DB_MODE=legacy|merged`（預設 legacy）；`getCompDb()` 依模式回傳舊專案或新具名資料庫；`legacy` 時所有新端點回 503，舊流程完全不變。
**裁判登入（取代 `/comp-auth/login`）**
- `POST /comp-auth/judge-token`（`authenticateMember`；body `{competitionId}`）→ 驗證該會員在 `competitions/{id}.judges[]` 且賽事計分開放 → 簽發 Firebase **custom token**，claims：`{role:'judge', compId, memberId, assignments:[{categoryId,round,fromRoute,toRoute}]}`，效期 12 小時；回傳 `{token, assignments}`。裁判頁用 `signInWithCustomToken` 後直接寫成績。
- 「裁判是否能登入」的來源只有 `judges[]`（指派＝授權）；員工在管理頁取消指派即時失效（下次換 token 失敗；已簽發的 token 在賽事 `status:'ended'` 時被規則擋）。
**管理端（`authenticate` 員工；單場管理員＝`competitions.managers[]` 含該員工，或 super_admin／gym_manager）**，所有寫入 `auditLog('comp.*')`：
| 端點 | 用途 |
|---|---|
| `GET /comp/:id` ／ `PUT /comp/:id` | 賽事基本設定、狀態、`scoringOpen`、`listed` |
| `PUT /comp/:id/categories` | 組別／輪次／路線設定（伺服器驗證路線數、名額、模式；組別 id 不可變） |
| `POST/PUT/DELETE /comp/:id/athletes[/:aid]`、`POST /comp/:id/athletes/import` | 選手管理與 Excel 匯入（匯入規則同舊版：以「姓名＋組別」比對、背號有填才覆蓋） |
| `PUT /comp/:id/judges`、`PUT /comp/:id/managers` | 以會員／員工代號指派（取代密碼）；回傳找不到會員的名單 |
| `POST /comp/:id/rounds/:cat/:round/finish`、`/advance` | 結束輪次、晉級（呼叫共用引擎計算，伺服器端算、不信任前端） |
| `PUT /comp/:id/results/:round`（員工代輸入／更正） | 管理者更正成績，寫稽核（誰、何時、舊值） |
| `POST /comp/:id/final-standings` | 以引擎算最終名次並回寫報名紀錄（取代現有 `pullFinalResults` 的資料來源） |
| `POST /comp/:id/photos`、`/schedule-events`、`/sponsors` | 相簿、現場流程表、贊助商 |
**共用引擎**：引擎是純函式（`redrock-web/src/comp/engine/`），觀眾頁、員工端預覽與後端（結賽、晉級、最終名次）**用同一份原始碼**（後端以 ESM 動態匯入或建置時複製；黃金測試同時在兩邊跑）。
**報名同步**：`competitionSyncService` 改寫新資料庫；只推 `registrationId、name、gender、team、practiceGym、honorary、categoryId`；**永不推 birthday／phone／email**。

## 3. 員工端頁面架構（併入現有「課程活動 → 比賽」）
- **賽事清單**（現有）→ 每場多一個「計分」分頁，單場管理員只看被指派的賽事。
- **計分管理頁籤**：①基本設定（名稱、日期、狀態、是否列出、計分開放）②組別與輪次（賽制、名額、性別保障、路線名稱與分數）③賽程表與現場流程表 ④選手（清單、背號、出場序、榮譽參賽、批次匯入、同步紅石報名）⑤裁判與管理員（以會員／員工搜尋指派、指派路線範圍、顯示路線數檢查——**範圍超過路線數即時紅字**，避免 12/13 八潔那類問題）⑥成績檢視與更正（逐路線表、更正有稽核）⑦結賽與晉級（呼叫引擎、預覽名單後再確認）⑧相簿與贊助商。
- **觀眾與裁判頁**（`comp.redrocktaiwan.com`，獨立小網站）：外觀維持現狀，只換資料層；裁判頁用會員登入（同 App 帳號）。

## 4. 營運文件（草稿）
**賽事日 runbook**：賽前一天——確認裁判皆已指派且登入測試成功、路線數與指派範圍一致、備用手機充飽、列出緊急聯絡人；當天——報到→隔離→比賽，管理者在員工端「成績檢視」監看；結賽→引擎預覽名次→確認→回寫；賽後——清除測試資料、備份。
**臨時裁判**：現場請對方用手機註冊紅石會員（約 2 分鐘），管理者在「裁判與管理員」頁搜尋電話指派，對方重新整理即可。
**緊急備案**：①裁判手機沒電／故障：管理者用員工端「代輸入成績」②新系統整體故障：切回 `COMP_DB_MODE=legacy` ＋ DNS 改回舊站台（見切換檢查表）③資料庫異常：成績文件有每日備份與「賽中每 N 分鐘匯出」。
**切換日檢查表**（P7）：①凍結舊系統（`ended` 或停用裁判登入）②最後一次遷移＋引擎比對（逐選手一致才繼續）③新站台加入網域並完成驗證記錄（Cloudflare TTL 已是 300 秒）④`COMP_DB_MODE=merged` ⑤用測試賽事走一輪（裁判輸入→觀眾看到→結賽）⑥通知裁判／管理者 ⑦保留舊系統 30 天唯讀。**回退**：反向執行 3、4，舊資料庫未被改動。
**資格**：新系統沒有通過「完整測試賽事」（P6）前，所有正式賽事一律用舊系統。

## 5. 新資料庫 `comp` 的備份規劃（2026-12-14，僅規劃，尚未建立任何東西）
**現況（已查）**：主專案 `redrock-dev-a35c1` 只有 `(default)`（asia-east1）；它有一條每日備份排程（保留 30 天）；時間點還原（PITR）**未開**，只能回到前 1 小時內的版本。備份排程是「每個資料庫各自一條」，**新資料庫不會自動沿用**。
**建立時一次做齊（P1）**
1. 建立具名資料庫 `comp`：位置 **asia-east1**（與主庫同區，延遲一致）、Firestore Native、**刪除保護開啟**。
2. 備份排程：**每日一份保留 30 天**（同主庫）＋**每週一份保留 90 天**（賽事紀錄要長留，每週日備份）。
3. **開啟 PITR**（保留 7 天，可回到任一分鐘）：賽事日裁判輸入頻繁，誤改成績時可精準回復；費用依儲存量，資料量小，預期很低。
4. 規則（`firestore.rules` 的 `databases/comp` 區段）獨立部署，**先在新庫部署規則再寫入任何資料**。
5. 備份與還原**演練一次**再上線：從備份還原成另一個臨時資料庫（例如 `comp-restore-test`），讀回比對後刪除臨時庫。
**指令草稿（建立時才執行，需你同意）**
- 建庫：`firebase firestore:databases:create comp --location asia-east1 --delete-protection ENABLED --project redrock-dev-a35c1`
- 排程：`gcloud firestore backups schedules create --database=comp --recurrence=daily --retention=30d` 與 `--recurrence=weekly --day-of-week=SU --retention=13w`（本機沒有 gcloud，改用 REST `backupSchedules` 或在主控台建；我已驗證金鑰可呼叫該 REST 的讀取，**寫入權限尚未驗證**）。
- PITR：`firebase firestore:databases:update comp --point-in-time-recovery ENABLED`。
**賽事日額外保護**：賽前一晚與賽後各手動匯出一次該賽事文件（備份 JSON 放受控資料夾，不含個資；新資料庫本來就不存電話／Email／生日）。
**還原流程（寫進營運文件）**：發現成績被誤改 → 先停止該賽事 `scoringOpen` → 用 PITR 還原到錯誤發生前一分鐘成**新資料庫** → 比對差異 → 只把需要的欄位以後端 API 寫回正式庫（不整庫覆蓋，避免蓋掉別人當下的輸入）。
**待你確認**：①每週備份保留 90 天是否足夠（賽事紀錄要留多久）②PITR 開啟的小額費用是否同意③`redrock-comp` 舊專案的備份狀態需你在主控台看（我的金鑰沒權限）。

## 6. 修正（2026-12-14）：裁判改走後端 JWT，資料庫規則不放行裁判寫入
實作席位制時決定：裁判登入後取得**後端簽發的 12 小時 JWT**（`type:'compjudge'`，內含 `compId、seatId、ver`），成績一律由後端 API 寫入（`PUT /comp-judge/:id/result`），**不使用 Firebase custom token、不讓裁判直接寫資料庫**。好處：①§1 規則草稿的 `results` 寫入規則整段可刪（資料庫對外完全唯讀）②每次寫入由後端檢查席位版本、路線範圍、計分開關、輪次狀態並寫稽核（含 `seatId`）③改派／換碼／作廢當下舊憑證立即失效。代價：每次輸入多一次 HTTP（延遲預期 <1 秒；實測數字待 P6 完整測試賽事）。
程式：`src/services/comp/compSeatService.js`（分支 `comp-merge`）；路由草稿 `routes/compAdmin.js`（席位／代碼／管理員／結賽／更正／最終名次）與 `routes/compJudge.js`（代碼登入限流 20 次／15 分鐘／IP、會員登入、送出成績）。代碼 8 碼（去除易混字元）、後端只存 HMAC 雜湊、明碼只在發碼當下回傳一次。

## 7. 觀眾端資料來源決定（2026-12-14）
觀眾端不直接讀資料庫，改讀後端唯讀 API（`GET /comp-public`、`GET /comp-public/:id`，`routes/compPublic.js`）：只回最小資料（無 registrationId、席位、管理員、稽核、個資），記憶體快取（進行中 3 秒、已結束 60 秒、清單 15 秒）＋每 IP 每分鐘 120 次限流；前端每 5 秒輪詢、分頁隱藏時暫停，用共用引擎在前端算排名。好處：資料庫規則可完全唯讀鎖死、不用另外維護公開欄位白名單；代價：不是即時推播（延遲約 3～8 秒，賽事成績表可接受）。**用量估算**：每次更新約讀 選手數＋3 筆；全場同時任意多位觀眾，後端每 3 秒最多更新一次，8 小時賽事約 10 萬次讀取以內（費用可忽略）。若日後需要更即時，可改回 Firestore 即時監聽（需規則白名單與模擬器測試）。

## 8. 切換時要一併處理的舊專案連線點（盤點，2026-12-14）
`COMP_DB_MODE=merged` 目前已涵蓋：報名同步（competitionSyncService 四個函式）、拉取最終名次、贊助商管理（competitions.js 的 sponsors 路由）。**仍連著舊專案、切換前必須改的**：`competitions.js`（約 305、1540 行：讀賽事結束／計分狀態）、`competitionInsuranceRosterService.js`（保險名冊讀賽事）、`compAuthService.js`（員工 SSO 簽發舊計分系統 token，新版改用員工端登入、此檔可停用）、`compBackupService.js`（舊專案備份；新庫已有排程備份，賽事日手動匯出需改指新庫）、`competitionSyncService.js` 內的 `autoEnableScoringSweep`（約 240 行，賽前自動開啟計分，需改寫成更新新庫的 `scoringOpen`）。
Excel 匯出：觀眾端與管理端共用 `GET /comp-public/:id/export/{results|order|order-one}`（引擎產生內容，與舊系統逐表逐格比對一致；「性別」欄在去識別化測資因各輪隨機值而略過比對）。贊助商：`GET /comp-public/sponsors`，遷移用 `scripts/migrateComp.js --sponsors`。

## 9. 五處連線點切換改造完成（2026-12-14，分支 comp-merge `0452519`）
全部以 `COMP_DB_MODE` 判斷，**舊模式（預設）行為與改前相同**（各有測試）：①報名名單／報到掃描背號對照、②保險名冊背號（共用 `compBibLookup.js`，舊模式讀舊專案 athletes map、新模式讀新庫 athletes 子集合）③賽前 10 分鐘自動開計分（`enableScoringIfNeeded`：舊模式 ended／scoringEnabled，新模式 status／scoringOpen）④舊專案備份鏡射（新模式略過，新庫有自己的每日／每週備份與 PITR）⑤舊計分登入橋接（新模式 `/comp-auth/login`、`/sso` 回 410，`GET /comp-auth/mode` 回報模式；員工端「進入賽事計分系統」按鈕依模式改進 `/staff/comp-scoring`）。新增管理端賽事清單 `GET /comp`（總管理者／館長看全部，其他員工只看被指派的）。**切換日程**：合併部署（行為不變）→ 量速度 → 影子比對與遷移 → 測試賽事走一輪 → 才把 `COMP_DB_MODE` 改成 `merged`。
