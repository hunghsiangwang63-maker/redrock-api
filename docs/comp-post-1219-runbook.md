# 計分系統併入：12/19 模擬賽之後的執行步驟（逐步版，2026-12-14 記錄）

> 觸發：使用者說「模擬賽結束／開始執行」。**12/19 之前不合併、不推送、不部署計分系統新程式。** 本文件是 `comp-go-live-checklist.md` 的「照順序執行」版，每一步標明：指令、通過條件、需要使用者說什麼。
> 狀態：⬜ 未做　✅ 已完成。程式分支：後端 `comp-merge`、前端 `comp-engine`（皆未合併）。

## 需要使用者的明確許可（沒聽到就不做）
| 時點 | 要使用者說的話／做的事 |
|---|---|
| 步驟 5、6 | 「允許推送，允許部署」（合併部署，行為不變） |
| 步驟 10 | 同意把 `COMP_DB_MODE` 設成 `merged`（先在測試賽事期間） |
| 步驟 13 | 拍板正式啟用日期；同意綁定 `comp.redrocktaiwan.com` |
| 另外 | 真機測試（iPhone＋Android）、模擬賽結束通知、裁判名單與代碼分發由使用者／櫃檯執行 |

## A. 模擬賽剛結束（12/19 當天或隔天）——只讀與清理，不動程式
1. ✅（2026-12-20）**匯出模擬賽資料備份**（5 場全數匯出，含完整賽事與成績，存本機 `work/comp-1219-backup/`，檔案權限 600）（舊系統）：賽事資料與成績 JSON 存到受控資料夾（不含個資），做法同賽前一晚的匯出。
2. ✅（2026-12-20，兩場已清：裁判 Email、密碼雜湊、單場管理員 Email 皆移除，公開 REST 讀取殘留 0；姓名與組別保留）**清除舊計分系統個資殘留**（記憶 `comp-pii-followup`）：「2026 系統測試」`9AEbpHbEBX0EoobbOSkW` 與「20261219 攀岩隊模擬賽」`tsXTMLmX11IDGEJKupeT` 兩場的 `judgeAccounts`／`judgeRoster` 密碼雜湊、裁判 Email、`subAdmins` Email。先備份再清（用 `railway run --service redrock-api node` 帶 `COMP_FIREBASE_SA`，欄位路徑 `update`，**不要整份覆寫**）；清完用不帶憑證的 REST 讀取確認殘留為 0。
3. ⬜ **12/13 兒童賽賽後待辦**（與新系統無關但同時處理）：①榮譽參賽者目前只在隊伍欄標註，不影響名次——新系統已處理；舊系統不改 ②決賽出場序同分規則在新引擎已是「依名次分組」，舊系統不再改。
4. ✅（2026-12-20 完成：從 `comp` 的 12/19 18:00 UTC 備份還原成臨時庫，30 筆演練資料指紋 `d55a731c3990ad25` 一致，12/13 兒童賽 45 位選手、688 格成績、15 筆贊助商與正式庫相同；臨時庫已刪除、演練資料已清，`comp` 刪除保護與版本保留 7 天維持）**備份還原演練**（`comp` 庫第一份備份預期 12/15 晚間產生）：`firebase firestore:backups:list --project redrock-dev-a35c1` 確認有 `databases/comp` 的備份 →（先在 `comp` 寫 30 筆演練資料並記指紋，等下一份備份後）`firebase firestore:databases:restore`（或 clone）成臨時庫 `comp-restore-test` → 比對指紋 → `--delete-protection DISABLED` 後稍等再刪臨時庫（立刻刪會 409）→ 清掉演練資料。步驟同 `comp-infra-status.md` 的 PITR 演練。通過條件：指紋一致、臨時庫已刪、`comp` 刪除保護與 PITR 仍開啟。

## B. 合併部署（行為不變）
5. ✅（2026-12-20）**合併前檢查**（不需許可）：
   - `cd redrock-web && git checkout comp-engine && node --test src/comp/engine/*.test.mjs src/comp/migrate/*.test.mjs src/comp/i18n.test.mjs`（全過）
   - `cd redrock-api && git checkout comp-merge && sh scripts/sync-comp-engine.sh --check && node --test src/services/comp/*.test.js src/routes/compRoutes.authz.test.js`（全過）
   - 兩邊先 rebase／merge `main` 解衝突（`CLAUDE.md` 兩邊都在檔尾新增，保留兩邊；`competitions.js`、`competitionService.js`、`competitionSyncService.js` 為重疊檔，合併後再跑一次全部測試）
   - 前端先用 `BUILD_TARGET=staff`、`member`、`comp` 三個 target 各 build 一次確認成功
6. ✅（2026-12-20，使用者許可）**合併並部署**（後端 Railway `ae7cf118`、前端 `staff/member-efd1470d9c6f6270`；`COMP_DB_MODE` 未設定。補：`index.js` 先前漏掛 /comp、/comp-judge、/comp-public，已於合併時加上）（需「允許推送，允許部署」）：後端先合併推送 → 等 `railway deployment list` 第一筆 SUCCESS（**不要在 BUILDING 時驗證**）→ `/health` 與 `/_diag/latency`（單筆讀取約 50–70ms 正常、約 500ms＝慢實例，慢就 `railway redeploy --service redrock-api -y` 換實例）→ 前端三個 target build 並 `firebase deploy --only hosting`（會員端、員工端），另 `hosting:redrock-comp-viewer`；確認線上版本碼與本機一致。**`COMP_DB_MODE` 不設定。**
7. ✅（2026-12-20）**舊模式回歸檢查（必做）**——①/comp-auth/mode 回 legacy ②報名名單背號 36/38 有值、保險名冊下載 200 ③自動開計分日誌窗內無事件可看（程式未動）④syncCompAthlete 回 sent ⑤三個新路由皆 503 ⑥前端含只寄新報名勾選：①員工端「進入賽事計分系統」仍開舊 SSO 新分頁（`/comp-auth/mode` 回 legacy）②賽事報名名單背號、報到掃描背號、保險名冊下載 ③賽前自動開計分排程日誌 `[自動開計分]` ④報名推送計分系統成功 ⑤新端點在舊模式回 503（`/comp`、`/comp-judge`、`/comp-public`）⑥賽事賽前通知視窗（只寄新報名）正常。**任何一項失敗立刻回滾到前一個部署。**

## C. 資料與影子比對
8. ✅（2026-12-20）**重跑影子比對：5 場全部輪次一致，不一致 0**（測試賽殘留 29 筆為賽制不符殘留；0830 換組別 1；0614 兒童賽無 origId 70；皆為既知，不阻擋）**重跑影子比對**：`NODE_PATH=$PWD/node_modules railway run --service redrock-api node scripts/migrateComp.js`（唯讀）→ **必須「全部輪次一致 ✔」**（含 12/13 兒童賽與 12/19 模擬賽）；逐場檢視報告：換組別、無 origId、賽制不符殘留、待人工對應裁判／管理員。有不一致先查原因（不要硬遷移）。
9. ⬜ **彙整裁判名單**：由使用者提供正式賽事的裁判名單與負責範圍（或在新系統用席位＋臨時代碼現場建立）；有紅石會員帳號者可用「指派會員」。

## D. 完整測試賽事（P6，新模式）
10. ✅（2026-12-20，Railway 已設；Render 備援待使用者在後台設）**設 `COMP_DB_MODE=merged`**（需使用者同意；Railway **與** Render 備援兩邊都設，用 `/_diag/latency` 驗證；先確認沒有進行中的真實賽事）。
11. ✅（2026-12-20，20261213 兒童賽 45 位選手、4 輪、不一致 0 → 已寫入新庫；贊助商 15 筆已複製）**遷移一場測試賽事**：`migrateComp.js --commit --only <賽事id>`（贊助商 `--sponsors`；一次一場；影子比對不一致會拒絕寫入）。
12. 🔄（2026-12-20 已用 `scripts/compE2E.js` 自動跑完可程式化的項目：80 位觀眾 SSE、4 席位、IFSC／Rumble／Spider、席位範圍／換碼／作廢、成績更正、晉級（含榮譽不晉級）、結賽、最終名次、匯出、權限，34/34 通過；裁判送出中位數約 330ms、觀眾收到約 350ms／最差 <900ms（我的電腦打正式 API）。實測抓到並修正：全域限流 1200 次/分會讓觀眾把裁判一起擋掉，已改為這兩組路由不計入全域。**尚未做：3 支真機同時計分、iPhone／Android 手感、紅石端「拉取成績」、後端重新部署時 SSE 重連**）**走完整流程並記錄**（逐項，見檢查清單階段 3 與 `comp-event-day-handbook.md`）：建賽事／組別／輪次／路線／晉級名額 → 選手與 Excel 匯入 → 出場序 → 裁判席位（故意設超過路線數，應被拒）與發代碼 → **至少 3 支真實手機同時計分（IFSC／Rumble／Spider 各一組）** → 改派／換碼後舊手機立即失效 → 成績更正（原因必填，查稽核）→ 觀眾手機看成績表／排名／賽程／英日文／匯出 → **量延遲：裁判按送出到觀眾手機更新，中位數 <1 秒、最差 <2 秒** → 預覽晉級與逐人移除 → 結賽 → 賽事結束 → 計算最終名次 → 紅石端「拉取成績」→ 會員端看到名次 → 榮譽參賽者「榮」且不計名次不晉級 → 賽前自動開計分（開賽前 10 分鐘）→ 取消報名連動移除選手 → 30～50 人同時刷新壓力測試（確認不被限流誤擋、後端穩定）→ 後端重新部署時觀眾端自動恢復（SSE 重連）。
    - **新相簿提示**：在「管理員・流程表・相簿」新增一個相簿連結 → ①觀眾站（`/comp`）隔天（或清掉瀏覽器 `compAlbumLastRun`）出現底部「新增了比賽相簿」提示，按 ✕／查看後不再出現 ②報名過該賽事（含子會員）的會員，會員端首頁「課程活動提醒」出現紫色「賽事新相簿」卡片，點開或滑掉就不再提示（記在該裝置）。注意：觀眾端賽事清單有 10 秒快取。
    - 真機：iPhone＋Android 各一支，確認版面、輸入手感、斷網重試。
    - 通過條件：全部項目完成且無阻礙問題；任何失敗先修復並重做該項。

## E. 正式啟用
13. ⬜ ⛔ **使用者拍板日期**（兩場正式賽事之間、離下場賽事至少 1 週）。
14. ⬜ **前一天**：舊系統凍結（賽事標記結束或停用裁判登入）→ 最後一次遷移＋影子比對全一致 → 確認後端實例速度。
15. ⬜ ⛔ **綁定網域 `comp.redrocktaiwan.com`**（需同意；Firebase 主控台：舊專案 `redrock-comp` 站台移除網域 → 新站台 `redrock-comp-viewer` 新增同一網域 → Cloudflare 記錄改成新站台給的值，DNS only、TTL 300；憑證簽發期間網域可能暫時不可用，排在沒有賽事的時段）。
16. ⬜ 通知裁判與管理者：新登入方式（臨時代碼／會員席位）、新網址、備案（員工端「成績更正」代輸入）。
17. ⬜ **保留舊系統 30 天唯讀**；第一場正式賽事順利完成才算通過。

## F. 啟用後
18. ⬜ 程式整理（有完整測試保護後）：拆分大檔案（員工端計分管理頁、席位服務、管理端路由）、收斂重複常數（輪次名稱等）。**不重寫引擎與資料模型。**
19. ⬜ 前端引擎每次改動：`sh scripts/sync-comp-engine.sh` 重新同步 → 兩邊測試。

## 回退（任何步驟）
`COMP_DB_MODE` 改回 `legacy`（Railway＋Render）並重啟 → 立即回到舊流程；網域已綁定者移回舊站台；新庫成績匯出 JSON 保存。舊資料庫整個過程沒被改動。

## 決定紀錄（不用再問）
觀眾站兩個網址並存（會員端 `/comp`＋獨立網域）；會員席位登入入口要有；目標更新延遲約 1 秒（SSE，真實環境待量測）；自動捲動要有；觀眾端要英日文；**Excel 匯出與裁判頁不做外文版**；不需要先用測試子網域驗證網域綁定；程式整理等 P6 通過後再做。
