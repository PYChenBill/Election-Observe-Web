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
import json
import pathlib
import subprocess
import sys
import time
import urllib.request

ROOT = pathlib.Path(__file__).resolve().parent.parent
LIVE = ROOT / "data" / "live.json"
REAL = ROOT / "data" / "real" / "elections.json"
TZ = dt.timezone(dt.timedelta(hours=8))
UA = "Mozilla/5.0 (personal election map; polling every 90s)"

# 【中選會】開票網站背景讀取的資料網址，投票日網站上線後填入（可以有多個，例如縣市長一個、議員一個）
SOURCES = {
    # "mayor": "https://.../縣市長.json",
    # "council": "https://.../議員.json",
}


def fetch_raw():
    """【中選會】把 SOURCES 每個網址抓下來，回傳 {名稱: 解析後的 JSON}。"""
    if not SOURCES:
        raise SystemExit("還沒設定中選會資料網址：請在 tools/live_fetch.py 的 SOURCES 填入網址。")
    raw = {}
    for name, url in SOURCES.items():
        req = urllib.request.Request(url, headers={"User-Agent": UA, "Accept": "application/json"})
        with urllib.request.urlopen(req, timeout=30) as r:
            raw[name] = json.loads(r.read().decode("utf-8-sig"))
    return raw


def convert(raw, real):
    """【中選會】把中選會資料轉成 live.json 的 mayor / council 兩塊。

    回傳 (mayor, council)：
      mayor   = {縣市代碼: {"reported": 已開票所數, "stations": 總票所數, "votes": {姓名: 票數}, "elected": 姓名或 None}}
      council = {縣市代碼: {"選區編號": {"reported": …, "stations": …, "votes": {…}, "elected": [姓名, …]}}}
    縣市代碼、選區編號與 data/real/elections.json 相同；real 可用來把中選會的地區代碼或名稱對回來。
    """
    raise NotImplementedError("轉換程式要等看到中選會今年的資料格式後再補上。")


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
    return subprocess.run(["git", *args], cwd=ROOT, capture_output=True, text=True)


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
