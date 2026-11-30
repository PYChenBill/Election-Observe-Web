#!/usr/bin/env python3
"""開票當晚在自己電腦上跑：抓中選會開票資料 → 轉成 data/live.json → 有變動才 commit + push。

只用 Python 標準函式庫，不用另外安裝套件。在 repo 根目錄執行：

    python3 tools/live_fetch.py --once --dry-run   # 抓一次、檢查、印出摘要，不寫檔不 push
    python3 tools/live_fetch.py                    # 正式：每 90 秒一輪，直到按 Ctrl+C
    python3 tools/live_fetch.py --interval 120     # 改成每 120 秒
    python3 tools/live_fetch.py --push-only        # 不抓，只把手動改好的 data/live.json push 上去（備案）

中選會開票網站的資料網址與格式每屆都可能不同，要等投票日網站上線後實際看過才能定案，
所以「抓取」和「轉換」集中在下面標了【中選會】的兩個函式（fetch_raw、convert），其他部分不用動。
網站讀的 live.json 格式見 README「即時開票資料格式」。
"""
import argparse
import datetime as dt
import html.parser
import json
import pathlib
import re
import subprocess
import sys
import time
import urllib.error
import urllib.request

ROOT = pathlib.Path(__file__).resolve().parent.parent
LIVE = ROOT / "data" / "live.json"
REAL = ROOT / "data" / "real" / "elections.json"
TZ = dt.timezone(dt.timedelta(hours=8))
UA = "Mozilla/5.0 (personal election map; polling every 90s)"

# 【中選會】2026 開票網站 https://vote.cec.gov.tw/2026-local/zh-TW/indexP.html
# 網站不是讀 JSON，而是每分鐘重抓一個個 HTML 表格片段（每個選區一頁），網址規則（取自網站的
# assets/def/tree-compiled.2026-local.min.json）：
#   縣市長：TC/{縣市代碼}000000000000.html            例：TC/63000000000000000.html
#   議員：  T1/{縣市代碼}{選區編號兩位}0000000000.html  例：T1/63000010000000000.html
#           原住民選區改用 T2（平地）或 T3（山地）       例：T2/63000070000000000.html
# 表格欄位：號次、姓名、性別、得票數、得票率%、推薦之政黨；表頭有「已送投票所數/總投票所數: a/b」。
# 當選標記：.electmark 欄位，◎ 當選、● 婦女保障名額當選、- 被婦女保障名額排除（未當選）。
SOURCES = {
    "base": "https://vote.cec.gov.tw/2026-local/zh-TW/",
    "mayor": "TC/{c}000000000000.html",
    "council": "{p}/{c}{y:02d}0000000000.html",
}
# 原住民選區的網址前綴（T2 平地、T3 山地），其餘議員選區為 T1
INDIGENOUS_PREFIX = {
    "10002": {11: "T2", 12: "T3", 13: "T3"}, "10004": {12: "T2", 13: "T3", 14: "T3"},
    "10005": {7: "T2", 8: "T3"}, "10007": {9: "T2", 10: "T3"}, "10008": {6: "T2", 7: "T3", 8: "T3"},
    "10009": {7: "T2", 8: "T3"}, "10010": {7: "T3"},
    "10013": {8: "T2", 9: "T3", 10: "T3", 11: "T3", 12: "T3", 13: "T3", 14: "T3", 15: "T3", 16: "T3"},
    "10014": {7: "T2", 8: "T2", 9: "T2", 10: "T2", 11: "T2", 12: "T3", 13: "T3", 14: "T3", 15: "T3", 16: "T3"},
    "10015": {5: "T2", 6: "T2", 7: "T2", 8: "T3", 9: "T3", 10: "T3"}, "10017": {8: "T2", 9: "T3"},
    "10018": {6: "T2", 7: "T3"}, "63000": {7: "T2", 8: "T3"}, "64000": {12: "T2", 13: "T3", 14: "T3", 15: "T3"},
    "65000": {12: "T2", 13: "T3"}, "66000": {15: "T2", 16: "T3", 17: "T3"}, "67000": {12: "T2", 13: "T3"},
    "68000": {13: "T2", 14: "T3"},
}
# 對中選會客氣一點：每個請求之間至少間隔 REQUEST_GAP 秒。全部 22 縣市長 + 221 議員選區共 243 頁，
# 第一輪全抓（約 6 分鐘）；之後每輪抓全部縣市長，議員只抓最久沒更新的 COUNCIL_PER_ROUND 區；
# 已開完且當選人數足額的選區不再抓。有帶 ETag，資料沒變時中選會回 304，不會重傳內容。
REQUEST_GAP = 1.5
COUNCIL_PER_ROUND = 60

_cache = {}     # key -> {"etag": …, "data": 解析結果, "at": 抓取時間}
_done = set()   # 已開完且當選足額的 key


class _TableParser(html.parser.HTMLParser):
    """解析中選會候選人得票數片段：表頭文字、表格各列、每列是否有當選標記。"""

    def __init__(self):
        super().__init__()
        self.text, self.heads, self.rows = [], [], []
        self._cell = None
        self._row = None
        self._mark = False
        self._in_mark = 0

    def handle_starttag(self, tag, attrs):
        a = dict(attrs)
        cls = a.get("class") or ""
        if tag == "tr":
            self._row, self._mark = [], False
        elif tag in ("td", "th"):
            self._cell = []
        void = tag in ("img", "br", "hr", "input", "meta", "link", "wbr", "source")
        if not void and (self._in_mark or "electmark" in cls.split()):
            self._in_mark += 1
        if self._row is not None and (
                (void and "electmark" in cls.split())
                or (tag == "img" and ("elect" in cls or "當選" in (a.get("alt") or "") or "elect" in (a.get("src") or "")))):
            self._mark = True

    def handle_startendtag(self, tag, attrs):
        self.handle_starttag(tag, attrs)

    def handle_endtag(self, tag):
        if self._in_mark and tag not in ("img", "br", "hr", "input", "meta", "link", "wbr", "source"):
            self._in_mark -= 1
        if tag in ("td", "th") and self._cell is not None and self._row is not None:
            self._row.append(" ".join("".join(self._cell).split()))
            self._cell = None
        elif tag == "tr" and self._row is not None:
            if self._row:
                (self.heads if not self.heads else self.rows).append((self._row, self._mark))
            self._row = None

    def handle_data(self, data):
        self.text.append(data)
        if self._cell is not None and not self._in_mark:  # 當選符號不算進姓名
            self._cell.append(data)
        # 中選會註記：◎ 當選、● 依婦女保障名額當選、- 因婦女保障名額未當選（不算當選）
        if self._in_mark and self._row is not None and any(ch in data for ch in "◎●"):
            self._mark = True


def _num(s):
    s = (s or "").replace(",", "").strip()
    return int(s) if s.isdigit() else 0


def parse_page(text):
    """回傳 {"reported", "stations", "seats", "cands": [(姓名, 票數, 當選)]}。"""
    p = _TableParser()
    p.feed(text)
    whole = "".join(p.text)
    m = re.search(r"已送投票所數\s*/\s*總投票所數\s*[:：]\s*([\d,]+)\s*/\s*([\d,]+)", whole)
    if not m:
        raise ValueError("找不到「已送投票所數/總投票所數」")
    seats = re.search(r"應選人數\s*[:：]\s*(\d+)", whole)
    if not p.heads:
        raise ValueError("找不到候選人表格")
    head = p.heads[0][0]
    i_name, i_votes = head.index("姓名"), head.index("得票數")
    i_elect = next((i for i, h in enumerate(head) if "當選" in h), None)
    cands = []
    for row, mark in p.rows:
        if len(row) <= max(i_name, i_votes):
            continue
        elected = mark or (i_elect is not None and i_elect < len(row) and row[i_elect].strip() != "")
        cands.append((row[i_name], _num(row[i_votes]), bool(elected)))
    return {"reported": _num(m.group(1)), "stations": _num(m.group(2)),
            "seats": int(seats.group(1)) if seats else None, "cands": cands}


def _targets(real):
    """所有要抓的頁面：[(key, 網址)]，key = ("mayor", 縣市代碼) 或 ("council", 縣市代碼, 選區編號)。"""
    out = []
    for code in sorted(real["counties"]):
        out.append((("mayor", code), SOURCES["base"] + SOURCES["mayor"].format(c=code)))
    for code, c in sorted(real["counties"].items()):
        for d in c["districts"] + c["indigenous"]:
            no = int(d["no"])
            pre = INDIGENOUS_PREFIX.get(code, {}).get(no, "T1")
            out.append((("council", code, no), SOURCES["base"] + SOURCES["council"].format(p=pre, c=code, y=no)))
    return out


def _get(key, url):
    old = _cache.get(key)
    headers = {"User-Agent": UA, "Accept": "text/html"}
    if old and old.get("etag"):
        headers["If-None-Match"] = old["etag"]
    req = urllib.request.Request(url, headers=headers)
    try:
        with urllib.request.urlopen(req, timeout=20) as r:
            data = parse_page(r.read().decode("utf-8-sig"))
            _cache[key] = {"etag": r.headers.get("ETag"), "data": data, "at": time.time()}
    except urllib.error.HTTPError as e:
        if e.code == 304 and old:
            old["at"] = time.time()
            return
        raise


def fetch_raw():
    """【中選會】抓各選區開票頁並解析，回傳 {key: 解析結果}（含之前幾輪抓過的快取）。"""
    real = json.loads(REAL.read_text(encoding="utf-8"))
    todo = [(k, u) for k, u in _targets(real) if k not in _done]
    mayor = [t for t in todo if t[0][0] == "mayor"]
    council = [t for t in todo if t[0][0] == "council"]
    if all(k in _cache for k, _ in council):  # 第一輪以後，議員只抓最久沒更新的一批
        council = sorted(council, key=lambda t: _cache[t[0]]["at"])[:COUNCIL_PER_ROUND]
    fails = []
    for i, (key, url) in enumerate(mayor + council):
        if i:
            time.sleep(REQUEST_GAP)
        try:
            _get(key, url)
        except Exception as e:  # 單頁失敗不影響其他頁，用上一輪的資料
            fails.append(f"{url}（{e!r}）")
    for f in fails[:5]:
        print("抓取失敗：", f)
    if len(fails) > 5:
        print(f"…另有 {len(fails) - 5} 頁失敗")
    if not _cache:
        raise RuntimeError("中選會資料一頁都沒抓到")
    return {k: v["data"] for k, v in _cache.items()}


# 比對姓名時忽略空白、間隔號、撇號（原住民姓名寫法不一），並統一常見異體字（中選會網頁出現過「黄」）
_NORM = str.maketrans({**{c: None for c in "·・•．.･∙⋅‧'’ʼ‘`´-‐－"},
                       "黄": "黃", "温": "溫", "吕": "呂", "麦": "麥", "郑": "鄭"})


def _norm(s):
    return "".join(s.split()).translate(_NORM).casefold()


def _match(name, roster):
    """把中選會姓名對到名冊姓名（處理原住民姓名的間隔號、空白、附加羅馬拼音）；對不到就原樣回傳。"""
    if name in roster:
        return name
    n = _norm(name)
    hit = [r for r in roster if _norm(r) == n]
    if len(hit) == 1:
        return hit[0]
    hit = [r for r in roster if n.startswith(_norm(r)) or _norm(r).startswith(n)]
    return hit[0] if len(hit) == 1 else name


def convert(raw, real):
    """【中選會】把中選會資料轉成 live.json 的 mayor / council 兩塊。

    回傳 (mayor, council)：
      mayor   = {縣市代碼: {"reported": 已開票所數, "stations": 總票所數, "votes": {姓名: 票數}, "elected": 姓名或 None}}
      council = {縣市代碼: {"選區編號": {"reported": …, "stations": …, "votes": {…}, "elected": [姓名, …]}}}
    縣市代碼、選區編號與 data/real/elections.json 相同；real 可用來把中選會的地區代碼或名稱對回來。
    """
    counties = real["counties"]
    mayor, council = {}, {}
    for key, d in sorted(raw.items()):
        c = counties[key[1]]
        if key[0] == "mayor":
            roster = [x["name"] for x in c["mayorCandidates"]]
        else:
            dist = next(x for x in c["districts"] + c["indigenous"] if int(x["no"]) == key[2])
            roster = [x["name"] for x in dist["candidates"]]
        votes, elected = {}, []
        for name, v, e in d["cands"]:
            n = _match(name, roster)
            votes[n] = v
            if e:
                elected.append(n)
        u = {"reported": d["reported"], "stations": d["stations"], "votes": votes}
        if key[0] == "mayor":
            u["elected"] = elected[0] if elected else None
            mayor[key[1]] = u
        else:
            u["elected"] = elected
            council.setdefault(key[1], {})[str(key[2])] = u
        if d["stations"] and d["reported"] >= d["stations"] and len(elected) >= (d["seats"] or 1):
            _done.add(key)
    return mayor, council


# ---------- 以下不用改 ----------

def validate(live, real):
    """檢查縣市代碼、選區編號、候選人姓名都對得上，回傳警告清單。"""
    warns = []
    counties = real["counties"]
    for code, m in live["mayor"].items():
        c = counties.get(code)
        if not c:
            warns.append(f"縣市長：未知縣市代碼 {code}")
            continue
        names = {x["name"] for x in c["mayorCandidates"]}
        for n in m.get("votes", {}):
            if n not in names:
                warns.append(f"縣市長 {c['name']}：名冊沒有「{n}」")
    for code, ds in live["council"].items():
        c = counties.get(code)
        if not c:
            warns.append(f"議員：未知縣市代碼 {code}")
            continue
        byno = {str(d["no"]): d for d in c["districts"] + c["indigenous"]}
        for no, u in ds.items():
            d = byno.get(str(no))
            if not d:
                warns.append(f"議員 {c['name']}：未知選區 {no}")
                continue
            names = {x["name"] for x in d["candidates"]}
            for n in u.get("votes", {}):
                if n not in names:
                    warns.append(f"議員 {c['name']} {d['name']}：名冊沒有「{n}」")
    return warns


def summary(live, real):
    counties = real["counties"]
    rows = []
    for code, m in sorted(live["mayor"].items()):
        v = m.get("votes", {})
        top = max(v, key=v.get) if v else "—"
        pct = 100 * m.get("reported", 0) / max(1, m.get("stations", 1))
        rows.append(f"  {counties.get(code, {}).get('name', code)} {pct:5.1f}%  領先 {top}{'（當選）' if m.get('elected') else ''}")
    return "\n".join(rows)


def git(*args):
    # git 的輸出是 UTF-8；Windows 中文版預設用 cp950 解碼會出錯，所以明確指定
    return subprocess.run(["git", *args], cwd=ROOT, capture_output=True, text=True, encoding="utf-8", errors="replace")


def push(message):
    """commit data/live.json 並 push；遠端有新 commit 時先 rebase。"""
    if not git("status", "--porcelain", "--", str(LIVE)).stdout.strip():
        return False
    git("add", str(LIVE))
    r = git("commit", "-m", message, "--", str(LIVE))
    if r.returncode:
        print("commit 失敗：", r.stderr.strip())
        return False
    for attempt in range(3):
        r = git("push", "origin", "HEAD:main")
        if not r.returncode:
            return True
        print("push 失敗，先拉遠端再試：", r.stderr.strip().splitlines()[-1:])
        git("pull", "--rebase", "origin", "main")
        time.sleep(3 * (attempt + 1))
    return False


def same_content(a, b):
    strip = lambda x: {k: v for k, v in x.items() if k != "updatedAt"}
    return strip(a) == strip(b)


def run_once(real, dry_run):
    mayor, council = convert(fetch_raw(), real)
    live = {"schema": 1, "source": "cec", "updatedAt": dt.datetime.now(TZ).isoformat(timespec="seconds"),
            "mayor": mayor, "council": council}
    for w in validate(live, real)[:20]:
        print("警告：", w)
    print(summary(live, real))
    old = json.loads(LIVE.read_text(encoding="utf-8")) if LIVE.exists() else {}
    if same_content(live, old):
        print("票數沒有變動，不 push")
        return
    if dry_run:
        print("（--dry-run：不寫檔、不 push）")
        return
    LIVE.write_text(json.dumps(live, ensure_ascii=False, separators=(",", ":")) + "\n", encoding="utf-8")
    ok = push(f"開票資料 {live['updatedAt'][11:16]}")
    print("已 push" if ok else "push 沒有成功，下一輪再試")


def main():
    ap = argparse.ArgumentParser(description="抓中選會開票資料並更新 data/live.json")
    ap.add_argument("--interval", type=int, default=90, help="每輪間隔秒數（預設 90）")
    ap.add_argument("--once", action="store_true", help="只跑一輪")
    ap.add_argument("--dry-run", action="store_true", help="不寫檔、不 push")
    ap.add_argument("--push-only", action="store_true", help="不抓資料，只 push 手動改好的 data/live.json")
    a = ap.parse_args()

    if a.push_only:
        json.loads(LIVE.read_text(encoding="utf-8"))  # 先確認是合法 JSON
        print("已 push" if push("開票資料（手動更新）") else "沒有變動或 push 失敗")
        return

    real = json.loads(REAL.read_text(encoding="utf-8"))
    while True:
        print(f"\n[{dt.datetime.now(TZ):%H:%M:%S}] 抓取中…")
        try:
            run_once(real, a.dry_run)
        except NotImplementedError as e:
            sys.exit(str(e))
        except Exception as e:  # 網路斷線、中選會網站忙碌等，下一輪再試
            print("這一輪失敗：", repr(e))
        if a.once:
            break
        time.sleep(a.interval)


if __name__ == "__main__":
    main()
