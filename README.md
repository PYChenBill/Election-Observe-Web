# 地方選舉預測地圖（前端原型）

純靜態網頁（D3 + TopoJSON）。歷史資料為中選會實際開票結果，2026 參選人為實際登記名冊；預測由你填在 `data/predictions.json`，沒填的地方以 2022 實際得票當基準。

## 檔案
- `index.html`：頁面與樣式
- `js/app.js`：互動地圖（全臺縣市 → 議員選區、席次圓點、對話框、側欄）
- `js/api.js`：資料存取層，`API.config.mode` 改為 `"http"` 即改接後端
- `js/live.js`：即時開票。每分鐘讀 `data/live.json`；網址加 `?sim=1` 改播模擬開票（見下方）
- `tools/live_fetch.py`：開票當晚在自己電腦上跑，抓中選會資料轉成 `data/live.json`，有變動才 push（見下方「開票當晚」）
- `data/live.json`：開票資料（投票日前為空，「開票」分頁顯示「開票尚未開始」）；`data/live.sample.json` 為格式範例
- `results.html`、`js/results.js`：2026 結果統計頁（縣市長當選政黨地圖 → 點縣市看各鄉鎮市區得票；側欄有選情摘要、投票概況、議員席次、與我的預測對照；可切換 2018／2022／2026）。網址 `results.html#2026/10017` 直接開到某年某縣市
- `data/results.json`、`data/towns.topo.json`：結果頁資料與鄉鎮市區界，由 `python3 tools/build_results.py <db.cec.gov.tw 鏡像> <taiwan-atlas towns-mercator-10t.json>` 產生。2026 縣市長與議員取自 `data/live.json`（開票結束後的最終資料），各鄉鎮市區得票與投票概況在 `data/results/cec_2026_mayor_towns.json`、依婦女保障名額當選者在 `data/results/cec_2026_council_quota.json`（皆於 11/30 自中選會開票網站擷取）
- `js/mock-api.js`：暫時後端。讀 `data/real/elections.json` 與 `data/predictions.json` 組出 API 回應；回傳格式即為正式 API 規格
- `data/candidates_2026/<縣市代碼>.txt`：2026 登記參選人（選區|姓名|政黨，縣市長以「市長」為選區），取自島民觀察室 formosaobservatory.com（中選會登記名冊，截至 2026-10-08），再扣除中選會 2026-10-16 資格審定未通過的 10 名議員參選人（見 `data/candidates_2026/REMOVED.md`）。目前議員 1,492 人、縣市長 81 人，與中選會審定通過人數相符
- `data/electors_2026.json`、`data/electors_2026.csv`：2026 各縣市與各議員選區選舉人數。含 2022 實際、2024 實際（依 2026 選區範圍重新加總）與 2026 估計；中選會 11/25 公告正式數字後填入 `official2026`。由 `tools/build_electors.py` 產生（方法寫在檔頭）
- `data/turnout_history.json`、`data/turnout_history.csv`：2014、2018、2022 投票率，含各縣市長（全縣市及各 2026 議員選區範圍內）與各 2026 議員選區（區域及原住民，依 2026 範圍以鄉鎮／村里重新加總）。由 `tools/build_turnout.py` 產生。2022 嘉義市長為 12/18 重行選舉（投票率 43.99%）；2014 竹北市中崙里尚未設立
- `data/predictions.json`：你的預測（見下方格式）
- `data/real/elections.json`：由中選會開票檔整理（2014/2018/2022 縣市長，含各選區彙整；2022 議員當選人；2026 選區與應選名額）
- `data/districts.topo.json`：2026 議員選區邊界，由內政部村里界圖（taiwan-atlas）依選區所屬村里合併
- `tools/seats_2026.json`：中選會 2026-08-20 公告（中選務字第1153150253號）各選區應選名額
- `tools/build_real_data.py`、`tools/build_districts_topo.js`：重新產生上面兩個資料檔（需先 clone github.com/kiang/db.cec.gov.tw，該 repo 鏡像中選會選舉資料庫開票檔）
- `tools/build_preview.py`：打包成單一檔 `dist/preview.html`（Artifact 預覽用）

本機執行：在此資料夾 `python3 -m http.server`，開 http://localhost:8000 。

## API 規格（後端需提供）
- `GET /api/meta` → `{ election, voteDate, updatedAt, parties: { KMT: {name, short, color}, ... }, isMock }`
- `GET /api/counties` → `[{ id, name, totalSeats, seatForecast: {KMT: n,...}, seatPredicted: {KMT: n,...}（只計有預測的選區）, mayor: { candidates:[{name, party, share, incumbent}], leader, margin } }]`
- `GET /api/counties/:id` → 上述欄位，再加
  - `districts: [{ id, no, name, towns:[鄉鎮市區], seats, hasGeometry, incumbents:[{name, party, votes, share}], result2022:[{name, party, votes, share, elected}]（2022 當選人＋落選前 2 名）, party2022:{KMT: %}, party2022Votes:{KMT: 票數}, candidates:[{name, party, incumbent, share, elected}], mayorHistory:[{year, turnout, voted, electors, results:[{name, party, share, votes}]}], forecast:{ leader, margin, partyShares:{KMT: %,...} } }]`
  - `indigenous`: 同 districts 格式，`hasGeometry: false`

`id` 目前用邊界檔的縣市名稱（例如 `台北市`），`towns` 需與邊界檔的 `TOWNNAME` 相同。

## 預測檔格式（data/predictions.json）
```json
{
  "63000": {
    "mayor": { "蔣萬安": 52.0, "沈伯洋": 45.0 },
    "mayorByDistrict": { "1": { "蔣萬安": 48.0, "沈伯洋": 49.5 } },
    "districts": { "1": { "林延鳳": 9.5, "黃瀞瑩": 9.0 } }
  }
}
```
縣市層級可另加 `mayorTurnout`（預測投票率 %）、`mayorElectors`（選舉人數，目前用 `data/electors_2026.json` 的 2026 估計值）、`mayorVoted`（= 選舉人 × 投票率）與 `mayorVotes`（各候選人預估票數 = 投票數 × 得票率）；有填時縣市提示框會顯示投票率與預估票數。`mayor` 可用 `"其他"` 代表其餘候選人合計。

`mayorByDistrict` 是各議員選區的縣市長預測得票率，預測地圖的選區底色依它的領先者與幅度上色（沒填的選區為白色）；`districts` 是議員預測。鍵為縣市代碼與選區編號，值為候選人預測得票率（%），姓名須與登記名冊相同。有填的選區依得票率排序標出當選，沒填的選區以 2022 政黨得票當基準。

## 已知限制
- 2026 候選人已依 10/16 資格審定更新；號次 10/23 抽籤，11/12、11/17 中選會公告候選人名單後應再核對一次。
- 參選人的「現任」標記是與 2022 當選人比對姓名而得。
- 現任議員 = 2022 年當選人，未反映之後的補選、出缺或退黨。新竹縣 2026 年把竹北市拆成兩區，兩區都列出 2022 竹北選區的議員。
- 各選區歷次縣市長結果是把鄉鎮（以村里切分的選區則用村里）開票數加總而得；2014 竹北市中崙里當時尚未設立，對不上屬正常。
- 2022 嘉義市長採 12/18 重行選舉結果。
- 地圖模式用標題旁的分段按鈕切換「開票／預測／歷史」；「開票」在沒有資料時顯示「開票尚未開始」，`data/live.json` 一有資料就自動切過去。「預測」（預設）只有在 data/predictions.json 填了預測的縣市／選區才依預測領先陣營與幅度上色，其餘白色；「歷史紀錄」以該區 2022 縣市長得票領先者上色。深淺代表領先幅度（0–20 個百分點）。

## 網站發布（GitHub Pages）
網址：https://pychenbill.github.io/Election-Observe-Web/ ，由 `main` 分支根目錄直接發布（`.nojekyll` 讓 GitHub 不做 Jekyll 處理）。

更新預測：把模型結果寫成上方格式後，在 repo 根目錄執行
```
tools/publish_predictions.sh 你的預測檔.json
```
腳本會檢查 JSON、複製成 `data/predictions.json`、commit 並 push，約 1–3 分鐘後網站更新。若已直接改好 `data/predictions.json`，不帶參數執行即可。Windows 請在 Git Bash 執行。

## 即時開票資料格式（data/live.json）
開票當晚由你的電腦每 1–2 分鐘把中選會資料轉成以下格式，覆寫 `data/live.json` 後 push。網站每 60 秒重新讀一次（網址帶時間參數，避開 GitHub Pages 的快取）。

```json
{
  "schema": 1,
  "source": "cec",
  "updatedAt": "2026-11-28T19:00:00+08:00",
  "mayor": {
    "63000": { "reported": 1146, "stations": 1556, "votes": { "蔣萬安": 543572, "沈伯洋": 508328 }, "elected": null }
  },
  "council": {
    "63000": { "1": { "reported": 224, "stations": 320, "votes": { "鍾佩玲": 19722 }, "elected": ["鍾佩玲"] } }
  }
}
```
- 鍵與 `data/predictions.json` 相同：縣市代碼、議員選區編號（原住民選區用它自己的編號，例如臺北市 7、8）。
- `reported` / `stations`：已開票所數 / 總投開票所數，用來畫開票進度。
- `votes`：候選人目前得票，姓名須與登記名冊相同；沒列到的候選人當 0 票。
- `elected`：當選確定。縣市長為姓名（尚未確定為 `null`），議員為姓名陣列。網站只依這個欄位打 ✓，不自行推算。
- `source` 為 `"simulation"` 時頁面會標示「模擬資料」。完整範例見 `data/live.sample.json`。

模擬：網址加 `?sim=1`（例如 https://pychenbill.github.io/Election-Observe-Web/?sim=1 ）會出現播放列，以我的預測為中心加上隨機誤差產生一場模擬開票（16:00 → 22:00），可播放、暫停、拖曳時間、調速度。`?sim=2`、`?sim=3` 換另一組亂數；`&t=0.5` 從中途開始、`&paused` 不自動播放。模擬只在瀏覽器裡算，不會寫入任何檔案。`python3 tools/build_preview.py --sim` 產生可直接播放的單檔預覽 `dist/preview_live.html`。

開票模式的地圖著色可在側欄切換：「目前領先」（深淺＝開票進度，當選確定最深）或「與預測差距」（縣市：比我的預測表現更好的陣營，深淺＝領先幅度差距，滿 10 個百分點最深；議員選區：比預測多拿最多席的政黨）。議員尚未填入預測時，議員「預測」席次以 2022 政黨得票推估的基準比較。

## 開票當晚（本機執行）
需要：Git、Python 3（不用裝其他套件），以及能 push 到這個 repo 的 GitHub 登入。

1. 用 VS Code（或任何方式）把 repo clone 到電腦，開終端機進到 repo 根目錄，先 `git pull`。
2. 中選會開票網站上線後，把它背景讀的資料網址填進 `tools/live_fetch.py` 的 `SOURCES`，並補上 `convert()`。
3. 先試：`python3 tools/live_fetch.py --once --dry-run`（Windows 用 `py tools/live_fetch.py --once --dry-run`），確認縣市與票數對得上、沒有警告。
4. 正式：`python3 tools/live_fetch.py`，每 90 秒抓一次，票數有變才 commit + push 到 main，按 Ctrl+C 停止。電腦要保持開機、不要休眠。
5. 備案：中選會抓不到時，直接手動編輯 `data/live.json`（格式見上），再執行 `python3 tools/live_fetch.py --push-only`。

每次 push 後 GitHub Pages 約 1 分鐘重新部署，網頁每 60 秒檢查一次，所以觀眾看到的資料大約落後 2–3 分鐘。
