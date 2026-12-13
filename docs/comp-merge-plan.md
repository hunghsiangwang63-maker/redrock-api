# 計分系統（redrock-comp）併入會員系統——規劃（2026-12-13 草案，尚未執行）

> 目標：計分系統與會員／員工系統一併管理；**對外網址 `comp.redrocktaiwan.com` 不變**；**模擬賽（2026-12-19）之後才執行**。
> 此檔只是規劃，未動任何程式與資料。與 2026-07-28 的決議（「只合併工作區、不合併 Firebase 專案」）不同，需使用者確認改變方向（見最後「待決定」）。

## 1. 現況盤點（2026-12-13 實查）
| 項目 | 現況 |
|---|---|
| 前端 | 單一靜態檔 `redrock-comp/public/index.html`（約 5,035 行、無 build），Firebase JS SDK 10.12 走 CDN；**瀏覽器直接用 Firestore client SDK**（`onSnapshot` 即時訂閱 8 處，觀眾也直接連資料庫） |
| 專案／託管 | 獨立 Firebase 專案 `redrock-comp`（**Spark 免費方案，未開計費**），Hosting 站台掛自訂網域 `comp.redrocktaiwan.com`（CNAME） |
| 資料 | `competitions` 5 場（約 370 KB，含子文件 `data/scores`）、`sponsors` 15 筆、`config` 1 筆（舊總管理密碼雜湊，已鎖死不使用） |
| 權限 | Firestore 規則：讀取公開；寫入看 Firebase Auth custom claims（`super_admin`／`sub_admin＋compIds`／`judge＋compId`），並有「賽事已結束 `ended`」鎖定與相簿例外；claims 由紅石後端 `/comp-auth/login`（員工端 SSO）核發 |
| 後端對接 | `config/compFirebase.js`（第二個 Admin app，需 `COMP_FIREBASE_SA`）、`competitionSyncService.js`（報名→計分系統選手同步）、`compAuthService.js`（核發 custom token）、`compBackupService.js`（**每日把資料鏡射進主專案**，因為 Spark 不能排程備份）、`routes/competitions.js`（贊助商用 Admin SDK 寫入）、`competitionInsuranceRosterService.js` |
| 部署 | `firebase deploy --only hosting --project redrock-comp`；GitHub `redrock-comp-livescore`；**本機曾落後線上（7/28），改前務必比對** |

## 2. 為什麼 7/28 選擇不合併、現在怎麼處理
舊理由：①現場比分給觀眾看（公開讀取）、存取模式與會員資料不同。②主專案 Firestore 規則是**全鎖（deny-all）**，所有存取走後端 Admin SDK；把「公開讀取」放進同一個資料庫，規則寫錯會連累會員資料。
**解法（建議）＝同一個 Firebase 專案、另開一個「具名 Firestore 資料庫」（database id 例如 `comp`）**：規則檔、資料、索引與預設資料庫（會員資料）完全分開；`getFirestore(app,'comp')`（網頁）與 Admin SDK 的 `getFirestore(app,'comp')` 即可存取；預設資料庫的 deny-all 規則不動。Firebase CLI 15.20.0 支援多資料庫（`firebase.json` 的 `firestore` 可為陣列、各自指定 `database` 與 `rules`）。這樣「管理」上同一專案（同一組金鑰、帳單、備份、IAM），「風險」上仍隔離。

## 3. 目標架構
- **資料**：主專案（`redrock-dev-a35c1`）新增具名資料庫 `comp`；沿用同樣的集合結構與文件 id（`competitions`、`sponsors`），紅石賽事上存的 `compDocId` **不需重新對應**。
- **規則**：新增 `firestore.comp.rules`（內容＝現行 redrock-comp 規則原樣搬）。
- **登入／權限**：custom token 改由主專案既有 Admin app 核發（`admin.auth().createCustomToken`），**不再需要第二個 Admin app 與 `COMP_FIREBASE_SA`**；網頁端 Firebase 設定改用主專案；主專案要啟用 **Anonymous 登入**並把 `comp.redrocktaiwan.com` 加入授權網域。
- **託管**：主專案 Hosting 新增第三個站台（例如 `redrock-comp`），靜態檔放進 `redrock-web` repo 的 `comp/` 目錄（或 `redrock-web/public-comp/`），用 hosting target 部署；自訂網域 `comp.redrocktaiwan.com` 改指向新站台。**網址不變**。
- **後端**：`getCompDb()` 改回傳「主專案的 `comp` 資料庫」；`competitionSyncService`／`compAuthService`／贊助商路由邏輯不變；**`compBackupService` 可停用**（主專案已有每日自動備份、30 天保留，直接涵蓋 `comp` 資料庫需確認備份排程是否也加上該資料庫——見風險）。
- **好處**：一套金鑰與部署流程；不再有第二個 service account；原本因 Spark 無法備份而做的鏡射可以拿掉；員工端 SSO 少一次跨專案；之後要把計分管理畫面做進員工端也比較順。
- **範圍外（刻意不做）**：把 5,000 行的計分前端改寫成 React 並嵌進員工端。建議之後另案評估，避免與搬遷同時做。

## 4. 執行階段（模擬賽 12/19 之後，預計 12/21 起）
0. **前置（可現在做、不影響線上）**：①先處理已知的小修（決賽出場序同分、榮譽參賽不計名次、裁判密碼欄位）並維持在舊位置驗證；②盤點日程——確認 2027/1 月內有沒有比賽，避開比賽前後一週；③確認主專案已是 Blaze 且有權限建立資料庫。
1. **建置（不切換）**：主專案建 `comp` 資料庫＋部署規則；主專案啟用 Anonymous 登入；新增 Hosting 站台（先用預設網址 `*.web.app` 測試，不綁網域）。
2. **後端雙模式**：加環境變數 `COMP_DB_MODE=legacy|merged`（預設 legacy＝現狀）；`getCompDb`／custom token 依模式選擇。先部署（行為不變），可用開關即時切換與回退。
3. **資料複製（可重複執行）**：寫腳本把舊 `redrock-comp` 的 `competitions`（含 `data/*`）、`sponsors` 完整複製到 `comp` 資料庫，逐筆比對（筆數、位元組、欄位雜湊）；賽事進行中不執行最終同步。
4. **測試**：用新站台預設網址＋一場「測試賽事」模擬完整流程——員工端 SSO 進入、總管理員／單場管理員／裁判登入、成績輸入、觀眾即時畫面、紅石報名同步（`syncCompAthlete`）、結賽鎖定（`ended`）、相簿例外、贊助商上傳、重新推送；另用多支手機同時開啟觀看（讀取壓力）。
5. **切換日（選非比賽日、低流量時段）**：①舊站台設唯讀公告（或確認無人使用）②最後一次完整資料複製與比對③後端 `COMP_DB_MODE=merged`④把 `comp.redrocktaiwan.com` 從舊專案移除、加到新站台（Firebase 同一網域**不能同時掛兩個專案**，DNS 驗證與憑證簽發需要數分鐘到數小時；先在 DNS 把 TTL 調低、備妥驗證記錄）⑤驗證：網址、HTTPS、員工端 SSO、讀寫、即時更新。
6. **回退方案**：切換日一小時內發現問題→後端切回 `legacy`、網域改回舊專案（舊站台保留不刪）；舊專案資料保持原狀不動。
7. **觀察期（建議 2 週）**：舊專案與 `COMP_FIREBASE_SA` 保留；之後依序停用鏡射備份、移除舊專案的對外網域、封存舊專案（刪除前再匯出一份）。

## 5. 風險與對策
| 風險 | 對策 |
|---|---|
| 網域切換期間計分頁短暫打不開 | 選非比賽日與離峰；先調低 DNS TTL；舊站台保留可回退；切換前通知現場人員 |
| 規則搬運錯誤造成觀眾無法讀／裁判無法寫 | 規則原樣搬、用測試賽事驗證三種角色與「已結束」鎖定；切換前用模擬賽後的真實資料再跑一遍 |
| 主專案備份排程不一定涵蓋新的具名資料庫 | 切換前確認並替 `comp` 資料庫另外設排程備份；備份生效前**保留 `compBackupService` 鏡射** |
| 觀眾即時訂閱讓主專案讀取量變多（帳單／配額） | 先量模擬賽的讀取量；資料量很小（約 370 KB）、訂閱的是少數文件；必要時限制觀眾端更新頻率 |
| 本機與線上版本分歧（7/28 曾發生） | 搬進 `redrock-web` 前先用 `cmp` 比對線上檔；之後只從 repo 部署 |
| 搬遷與功能修改混在一起難追錯 | 先修小問題、再搬遷；搬遷當天不改任何計分邏輯 |
| 舊裝置快取舊版頁面 | 本站 `Cache-Control: no-cache`；切換後請現場重新整理；舊網域若有人用 `redrock-comp.web.app` 仍連舊庫——舊站台切換後改為導向新網址 |

## 6. 需要使用者決定
1. **範圍**：採「同專案具名資料庫＋站台搬進 redrock-web repo」（建議），或要連計分前端一起改寫進員工端（另案、工程大）。
2. **時程**：12/19 模擬賽之後最早何時可以切換？2027/1 有沒有比賽要避開？
3. **可接受的網域切換空窗**（預期數分鐘到數小時，建議選非比賽日）。
4. 舊專案保留多久（建議 2 週觀察期後停用、再留一份匯出備份）。
5. 這個方向與 2026-07-28 決議不同，請確認推翻原決議。
