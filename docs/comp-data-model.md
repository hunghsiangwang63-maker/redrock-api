# 計分系統資料模型：現況、問題、新版統一模型（2026-12-14）

> 配合「計分系統併入會員系統」（`docs/comp-merge-plan.md`）的 P0／P2。**現況來源**：`redrock-comp/public/index.html`（5,035 行）＋正式資料庫 5 場賽事實查。**新引擎**：`redrock-web` 分支 `comp-engine`，`src/comp/engine/`（純函式，已用去識別化真實賽事對舊版逐選手比對，20/20 通過；尚未接任何畫面、未部署）。

## 1. 現況資料模型（逐項實查）
**`competitions/{id}`（賽事主文件，約 20 個欄位，全部公開可讀）**
| 欄位 | 內容 | 問題 |
|---|---|---|
| `eventName`、`createdAt`、`source`、`redrockCompId` | 賽事基本資料／與紅石報名對應 | 賽事日期沒有獨立欄位，要從各組別賽程推 |
| `isActive`、`ended`、`scoringEnabled`、`judgeLoginEnabled`、`visible` | **五個狀態旗標** | 語意重疊且易誤用（`isActive` 賽前賽後都是 false，已造成過「誤鎖」；`judgeLoginEnabled` 只控制按鈕顯示） |
| `categories[]` | 組別：`name`、`color`、`rounds{Q,S,F}`、`schedule{Q,S,F}` | 組別沒有穩定 id，全程用陣列索引 `catIdx`（刪除或重排組別會讓選手與成績錯位） |
| `categories[].rounds.X` | `enabled`、`mode`、`quota`、`genderQuota`、`problems`、`pointsPerProblem`、`probNames{}`、`probPoints{}`、`probTiers{}`、`defaultTiers[]`、`spiderTierCount`、`judgeCount` | **路線設定散成 4 個「以索引為鍵」的物件**（名稱、分數、分段）＋1 個總數，彼此可能長度不一致 |
| `categories[].schedule.X` | `date`、`cs/ce`、`is/ie`、`xs/xe`、`ms/me`、`custom[]` | 欄位名是縮寫（報到 cs/ce、隔離 is/ie、換線 xs/xe、比賽 ms/me），要靠 `SCHED_ROWS` 對照才看得懂 |
| `finishedRounds{ 'ci_R': bool }` | 各組別各輪次是否已結束 | 獨立於輪次設定之外；索引字串當鍵 |
| `athletes{ <文件id>: {...} }` | **選手（一人每輪一份）**：`origId`、`name`、`bib`、`gender`、`team`、`practiceGym`、`catIdx`、`round`、`order`、`honorary`、**`phone`、`email`、`birthday`** | ①跨輪次靠「背號＋姓名」比對（雖已有 `origId`）②**公開可讀卻含個資（見第 2 節）**③`honorary` 只在報名那輪的文件上 |
| `judgeAccounts{ 'ci_R_jN'｜'ci_F_N': {name,email,password,fromProb,toProb} }`、`judgeRoster[]`、`judgeCount` | 裁判：以「組別_輪次_位置」為鍵，每個位置各一組密碼 | 密碼各位置獨立（密碼被改亂的來源）；**雜湊公開可讀**；範圍可超過路線數 |
| `subAdmins{ id:{name,email} }` | 單場管理員（以 Email 比對） | Email 公開可讀；與員工帳號沒有連結 |
| `scheduleEvents[]`、`photoAlbums[]`、`finalStandings`、`finalStandingsAt` | 現場流程表／相簿／賽後名次 | `finalStandings` 以 `catIdx` 字串為鍵 |

**`competitions/{id}/data/scores`（成績）**：`ifsc{ <選手文件id>:{Q:[..],S:[..],F:[..]} }`、`spider{ 輪次:{ 路線序:{ 選手文件id:[嘗試分數] } } }`、`rumble{ 輪次:{ 路線序:{ 選手文件id:{fails,completed} } } }`。
- 實查：**`ifsc` 底下混進 `rumble:{}`、`spider:{}` 兩個空鍵**（舊程式把整個 `scores` 物件存進 `ifsc`），與選手 id 同層。
- IFSC 成績骨架會對 **Q／S／F 三輪全建**（不論該輪是否 IFSC 模式）。
- IFSC 路線陣列曾被 Firestore dot-path 寫成 `{ "0":{..} }` 物件形式，程式載入時要就地修回陣列。

## 2. 發現的重大問題：公開可讀的個資（2026-12-14 實測）
- Firestore 規則 `competitions/{id}` 與子文件 `allow read: if true`（為了讓觀眾看即時比分）。**我用「不帶任何憑證」的 Firestore REST 直接讀 12/13 兒童賽，回 HTTP 200，61 位選手文件中 45 位含 `phone`、`email`、`birthday`（含未成年兒童），18 組裁判帳號含密碼雜湊，2 位單場管理員的 Email 也可見。** 任何人知道賽事 id 就能讀；賽事 id 是亂數，但不是機密，計分頁本身會列出賽事清單。
- 來源：後端 `competitionSyncService.mapAthlete`（把報名的 `birthday`／`phone`／`email` 推進去）；**計分頁完全不使用這三個欄位**（已搜尋 index.html，只剩無關的裁判 Email 比對）。
- 裁判密碼雜湊＝SHA-256＋**寫死在前端程式裡的固定 salt**（`RedRock_2026_#!`），4 個字的簡單密碼（如測試用的 aaaa）可被輕易破解；雜湊本身公開可讀。
- **立即可做的處置（需使用者同意）**：①後端 `mapAthlete` 不再推 `birthday`／`phone`／`email` ②把 5 場賽事既有選手文件的這三個欄位刪除（原始資料仍在紅石報名，計分頁不使用）③裁判密碼雜湊在新版改用會員帳號後整個消失；在那之前，**不要再用簡單密碼**。
- 新版設計原則：**公開資料庫只存「現場計分必要的最小資料」（代號、背號、姓名、性別、組別、隊伍），個資一律留在會員系統**，並在規則層以欄位白名單把關。

## 3. 新版統一模型（`comp` 資料庫；引擎已依此運作，轉換見 `src/comp/engine/model.js` 的 `fromLegacy`）
```
competitions/{id}
  meta        { name, date, redrockCompId, createdAt }
  status      'upcoming' | 'live' | 'ended'      ← 取代 isActive / ended
  scoringOpen boolean                            ← 取代 scoringEnabled（裁判可輸入）
  listed      boolean                            ← 取代 visible（首頁清單是否顯示）
  categories[]  { id（穩定）, name, color,
     rounds: { Q|S|F: { enabled, mode, quota, genderQuota{male,female}, finished,
                        routes:[ {name, points?, tiers?} × 路線數 ],   ← 取代 problems / probNames / probPoints / probTiers
                        tierCount, defaultTiers,
                        schedule:{ date, checkIn, isolation, routeChange, competition, custom[] } } } }  ← 取代 cs/ce/is/ie/xs/xe/ms/me 與 finishedRounds
  managers[]  { staffId }                        ← 取代 subAdmins（每場各自指定員工）
  judges[]    { memberId, assignments:[{categoryId, round, fromRoute, toRoute}] }   ← 取代 judgeAccounts / judgeRoster / judgeCount（會員帳號、無密碼）
  schedule[]、photoAlbums[]、finalStandings{ categoryId: {...} }
competitions/{id}/athletes/{registrationId}      ← 一人一份（不再每輪一份）
  { bib, name, gender, team, practiceGym, honorary, categoryId, participation:{ Q:{order}, S:{order}, F:{order} } }   ← 不含 phone / email / birthday
competitions/{id}/results/{round}                ← 成績：三種模式統一以 路線→選手 存取
  ifsc  : { routes:[ { athleteId: {top,zone,topAttempts,zoneAttempts,tried,fails} } ] }
  spider: { routes:[ { athleteId: [嘗試分數…] } ] }
  rumble: { routes:[ { athleteId: {fails, completed} } ] }
```
- **選手識別**：報名 `origId`（＝報名文件 id）；引擎內部以「origId＋組別」為鍵——真實資料裡有選手在資格賽與決賽之間換過組別（8/30 賽事選手 771：資格賽 V2-V3、決賽 V4-V5，舊資料把他存成兩個組別各一筆），新模型保持「每組別各自計算」並保留 `origId` 供回寫。
- **榮譽參賽**：選手層級 `honorary`（一人一份後不再有「晉級後旗標沒帶過去」的問題）。
- **結賽鎖定、相簿例外**：改由後端 API 判斷（管理者寫入走後端，不再靠 Firestore 規則）；規則只剩「公開讀、裁判只能寫成績」。

## 4. 舊→新欄位對照（遷移腳本的依據）
| 舊 | 新 | 備註 |
|---|---|---|
| `isActive` / `ended` | `status`：`ended===true`→`ended`；否則 `isActive!==false`→`live`；否則 `upcoming` | `ended` 優先 |
| `scoringEnabled`（預設 true） | `scoringOpen` | `judgeLoginEnabled` 捨棄（裁判改會員登入） |
| `visible`（預設 true） | `listed` | |
| `categories[i]`（索引） | `categories[].id`（遷移時產生穩定 id）；選手 `catIdx`→`categoryId` | 沿用賽事內的順序 |
| `rounds.X.problems`、`probNames{}`、`probPoints{}`、`probTiers{}` | `routes[]`（長度＝`problems`；缺的名稱用預設 `B{n}`／分數用 `pointsPerProblem`／分段用 `defaultTiers`） | 超出 `problems` 的殘留鍵丟棄並記錄 |
| `finishedRounds['ci_R']` | `rounds.R.finished` | |
| `schedule.X.cs/ce/is/ie/xs/xe/ms/me` | `checkIn/isolation/routeChange/competition` 的起訖 | |
| `athletes{docId}`（每輪一份） | `athletes/{origId}`（合併，`participation` 記各輪 `order`） | 沒有 `origId` 者以「組別＋背號＋姓名」建代號並記錄；`phone/email/birthday` 不遷移 |
| `scores.ifsc.<docId>.<round>` | `results/{round}.ifsc`（以選手代號） | 丟棄 `ifsc.rumble`／`ifsc.spider` 空鍵與非本模式輪次的骨架 |
| `scores.spider/rumble.<round>.<route>.<docId>` | `results/{round}`（以選手代號） | 舊式陣列格式（只列完攀者）轉成物件 |
| `judgeAccounts`／`judgeRoster` | `judges[]`（遷移時以 Email／姓名比對會員；比對不到的列清單人工處理） | 密碼雜湊不遷移 |
| `subAdmins`（Email） | `managers[]`（以 Email 比對員工） | |

## 5. 引擎現況（`redrock-web` 分支 `comp-engine`，commit `5e4f272`）
- **檔案**：`engine/constants.js`、`model.js`（`fromLegacy`、設定讀取）、`scoring.js`（三種模式算分）、`rank.js`（排序、名次、並列、晉級、性別保障名額、榮譽參賽、決賽回溯前場次名次）、`order.js`（出場序）、`standings.js`（組別排名、最終名次）、`index.js`；`engine.test.mjs`；`scripts/comp-gen-fixtures.cjs`（產生去識別化測資）。
- **同分規則已集中在 `rank.js` 的單一比較器與名次迴圈**，`order.js` 與 `standings.js` 都直接用 `rankRound` 的結果，不再各自重寫（這是舊版漏改的根源）。
- **黃金測試**：5 場賽事（Spider、Rumble、IFSC、榮譽參賽、換組別）×（各輪排名／名次／晉級、組別排名、最終名次、出場序）＝20 項，**與 2026-12-14 線上版輸出逐選手完全一致**。執行：`node --test src/comp/engine/engine.test.mjs`。
- **尚未做**：資料遷移腳本、新資料庫寫入層、任何畫面、`rankRound` 以外的衍生（直播卡片、匯出）；Rumble 在「無出場序」與 `quota` 缺省等邊界尚未有專門測資（現有 5 場未涵蓋性別保障名額：**需另外補合成測資**）。

## 6. 修正（2026-12-14）：成績的「路線」改用 map，不用陣列
第 3 節寫的 `routes:[ {...} ]` 改為 **以路線序字串為鍵的 map**：`results/{round}.routes = { "0": { <選手代號>: 成績 }, "1": {...} }`。
原因：Firestore 不能用欄位路徑更新陣列元素，必須整個陣列覆寫（＝舊系統「後寫蓋前寫」的來源）；用 map 後每次輸入只更新 `routes.<序>.<選手代號>` 一個欄位。寫入與授權驗證見 `src/services/comp/compWrite.js`（分支 `comp-merge`，未掛路由、`COMP_DB_MODE` 預設 legacy）。引擎讀取時需把 map 轉回陣列（遷移 `toNew` 輸出格式同步調整，待做）。
