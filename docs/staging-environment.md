# 測試環境（staging）— 「影子程式」

建立日：2026-12-29。目的：新功能先在這裡完整測試，累積幾項後再一次上線到正式環境；**測試資料全是假的，不碰任何真實會員、交易、發票**。

## 它長什麼樣子（與正式環境完全獨立）
| 項目 | 正式環境 | 測試環境 |
|---|---|---|
| 資料庫 | Firebase 專案 `redrock-dev-a35c1` | Firebase 專案 **`redrock-staging-a35c`**（獨立、空的，只有假資料＋複製來的非個資設定） |
| 後端 | Railway `production` 環境的 `redrock-api`（連 git `main`） | Railway **`staging` 環境**的 `redrock-api-staging`（連 git **`staging`** 分支，推送即自動部署）<br>網址 `https://redrock-api-staging-staging.up.railway.app` |
| 會員端 | `app.redrocktaiwan.com` | `https://redrock-staging-member.web.app` |
| 員工端 | `staff.redrocktaiwan.com` | `https://redrock-staging-staff.web.app` |
| 金流 | 街口／LINE Pay 正式金鑰 | **mock 假付款**（`NODE_ENV=staging` 才有）；LINE Pay sandbox、街口測試金鑰之後可只填在測試環境 |
| 寄信 | Resend | **關閉**（沒有 `RESEND_API_KEY`，信件全部跳過，不會寄給任何真人） |
| 計分系統同步 | 開 | 關（`COMP_DB_MODE=legacy`、無舊計分專案金鑰） |
| 其他關閉項 | — | 發票機（`invoicePrintingEnabled:false`）、裝置綁定、Email 驗證 |

測試站頁面最上方有橘色「⚠ STAGING（測試環境，資料皆為假資料）」提示條；正式站沒有。

## 日常流程
1. 開發／修改：在 git **`staging`** 分支（前後端兩個 repo 都有）。**切到 `main` 才是正式環境的內容**——正式上線一律從 `main` 部署，部署前先 `git branch --show-current` 確認。
2. 後端：`git push origin staging` → Railway 自動部署到測試環境。
3. 前端：`sh scripts/deploy-staging.sh`（建置到獨立資料夾 `dist-*-stg`，不會覆蓋正式用的 `dist-*`，部署到測試站台）。
4. 在測試站驗收。
5. 累積幾項、驗收完 → 把 `staging` 合併到 `main`（`git checkout main && git merge staging`），再走原本的正式部署流程（推送 `main`＝Railway 自動部署；前端本機 build＋`firebase deploy`）。
6. 緊急修正：直接在 `main` 修、部署正式環境，再把 `main` 合併回 `staging` 保持同步。

建議每一批控制在一週內、功能相關的數項；累積太久會讓單次上線風險變大、出問題難找原因。

## 測試帳號與資料
- 帳號與密碼在本機檔案 `redrock-api/staging-accounts.local.txt`（git-ignored，**只存在 Mac mini**，不放進任何文件或對話）。含：管理員、新竹館長、新竹教練（兼職）、士林正職、兩館的館別電腦、成人／學生／外籍／家長會員＋家庭成員孩子。
- 重建或補資料：`SRC_KEY=<正式金鑰> DST_KEY=<staging 金鑰> node scripts/seedStaging.js [--commit]`（預設只預覽；寫入目標必須是專案 ID 含 `staging` 的專案，否則中止；從正式環境只讀取非個資設定，金流金鑰一律不複製）。重跑會覆蓋同 ID 的設定與帳號（密碼重新產生）。
- 兩把金鑰在 `~/Documents/RedRock/憑證/`（staging 的在 `staging/`），不進版控。
- 測試用卡號清冊：優惠卡 `D24-9001`、`D24-9002`，黑卡 `AT21-9001`、`AT21-9002`。

## ⚠️ 注意事項（避免踩雷）
- **Railway CLI 在 `railway environment staging` 之後會「連到測試環境」**，之後的 `railway redeploy`／`railway variable set` 都會打到測試環境。用完要 `railway environment production` 切回，並 `railway service redrock-api`。腳本裡盡量用 `-e production -s redrock-api` 或 `-e staging -s redrock-api-staging` 明確指定。
- 測試站的 `systemSettings/paymentMethods` 是全開（街口、LINE Pay、所有線上流程）；正式站是關的。兩邊設定不會互相同步。
- 測試資料庫的結構會漸漸落後正式環境（欄位、設定）；需要時重跑 seed。測試站**不是**正式資料的備份。
- 測試環境的後端同樣有背景排程（補查街口付款、延遲監測、每日分期通知…），但不會寄信；延遲監測的通知只會發給測試站的管理員帳號。
- 費用：Railway 依用量計費、Firebase 免費方案（Spark）；測試站流量極小，額外成本很低，請定期看帳單。
- 若要在測試站測**真正的金流**：LINE Pay sandbox 金鑰、街口測試金鑰填到測試站該館的 `gyms/{gymId}.paymentSettings`；`PAYMENT_PROVIDERS` 設成 `linepay,jkopay`；金流商白名單 IP 仍是轉送主機 `167.71.223.110`（要在測試後端也設 `PAYMENT_PROXY_URL`）。**正式金鑰不要放進測試環境。**
