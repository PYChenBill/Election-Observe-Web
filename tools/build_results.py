"""產生「結果統計」頁用的 data/results.json 與 data/towns.topo.json。

資料來源
- 2026 縣市長：data/live.json（開票結束後的最終資料，中選會開票網站）
  + data/results/cec_2026_mayor_towns.json（中選會開票網站各鄉鎮市區得票與選舉概況）
- 2026 議員：data/live.json 的 council（各選區得票與當選人），政黨取自 data/real/elections.json 的登記名冊；
  依婦女保障名額當選者見 data/results/cec_2026_council_quota.json
- 2022 議員席次：同上開票檔（T1/T2/T3）的當選註記（* 當選、! 婦女保障名額當選）
- 2018、2022 縣市長各鄉鎮市區得票：中選會選舉資料庫開票檔（kiang/db.cec.gov.tw 鏡像），沿用 tools/build_real_data.py 的讀檔方式
- 鄉鎮市區界：npm 套件 taiwan-atlas 的 towns-mercator-10t.json（與 districts.topo.json 同一投影）

用法：python3 tools/build_results.py <db.cec.gov.tw repo 路徑> <towns-mercator-10t.json>
"""
import collections
import csv
import json
import pathlib
import sys

ROOT = pathlib.Path(__file__).resolve().parent.parent
mirror, towns_topo = sys.argv[1], sys.argv[2]

# 借用 build_real_data.py 的 Election 類別與工具函式（去掉最後一行 main()）
_src = (ROOT / "tools/build_real_data.py").read_text(encoding="utf-8").rsplit("\nmain()", 1)[0]
_ns = {"__file__": str(ROOT / "tools/build_real_data.py")}
_argv, sys.argv = sys.argv, [sys.argv[0], mirror]
exec(compile(_src, "build_real_data.py", "exec"), _ns)
sys.argv = _argv
Election, town_base, PARTY_KEY, VD, rows = _ns["Election"], _ns["town_base"], _ns["PARTY_KEY"], _ns["VD"], _ns["rows"]

real = json.load(open(ROOT / "data/real/elections.json", encoding="utf-8"))
live = json.load(open(ROOT / "data/live.json", encoding="utf-8"))
cec26 = json.load(open(ROOT / "data/results/cec_2026_mayor_towns.json", encoding="utf-8"))


def base(name):
    return town_base(name)


def year_block(cands, county_votes, towns, turnout_all, turnout_towns, town_names):
    """cands: [{name, party}]；county_votes: {name: votes}；towns: {town: {name: votes}}；turnout: [選舉人, 投票]。"""
    byb = {base(t): t for t in town_names}
    out_towns = {}
    for t, v in towns.items():
        t26 = byb.get(t) or byb.get(base(t))
        if not t26:
            print("對不到鄉鎮", t, file=sys.stderr)
            continue
        rec = out_towns.setdefault(t26, {"votes": collections.Counter()})
        rec["votes"].update(v)
        if t in turnout_towns:
            e, vt = turnout_towns[t]
            rec["electors"] = rec.get("electors", 0) + e
            rec["voted"] = rec.get("voted", 0) + vt
    for rec in out_towns.values():
        rec["votes"] = dict(rec["votes"])
    blk = {
        "candidates": sorted(({"name": c["name"], "party": c["party"], "votes": county_votes.get(c["name"], 0)} for c in cands),
                             key=lambda x: -x["votes"]),
        "towns": out_towns,
    }
    if turnout_all:
        blk["electors"], blk["voted"] = turnout_all
    return blk


def from_election(el, county, town_names):
    cand = {}
    for (p, c, a, no), v in el.cands.items():
        if p + c == county:
            cand[no] = v
    if not cand:
        return None
    county_t = el.tally(county, "county")
    tot = collections.Counter()
    for cnt in county_t.values():
        tot.update(cnt)
    town_t = el.tally(county, "town")
    tt = el.turnout(county, "town")
    ta = el.turnout(county, "county").get("all")
    cands = [{"name": v["name"], "party": v["party"]} for v in cand.values()]
    return year_block(
        cands,
        {cand[no]["name"]: n for no, n in tot.items()},
        {t: {cand[no]["name"]: n for no, n in cnt.items()} for t, cnt in town_t.items()},
        [ta[1], ta[0]] if ta else None,
        {t: [e, v] for t, (v, e) in tt.items()},
        town_names,
    )


def chiayi_2022(town_names):
    d = VD / "2022年_嘉義市長重行選舉"
    cands = list(csv.DictReader(open(d / "cand.csv", encoding="utf-8-sig")))
    towns = collections.defaultdict(collections.Counter)
    tt = collections.defaultdict(lambda: [0, 0])
    for r in csv.DictReader(open(d / "prof.csv", encoding="utf-8-sig")):
        num = lambda k: int(next(v for kk, v in r.items() if kk.startswith(k)).replace(",", "") or 0)
        for c in cands:
            towns[r["行政區別"]][c["名字"]] += int(r[f"號次{c['號次']}"].replace(",", "") or 0)
        tt[r["行政區別"]][0] += num("選舉人數")
        tt[r["行政區別"]][1] += num("投票數C")
    tot = collections.Counter()
    for v in towns.values():
        tot.update(v)
    party = lambda n: PARTY_KEY.get(n, "IND")
    return year_block([{"name": c["名字"], "party": party(c["政黨名稱"])} for c in cands], dict(tot), towns,
                      [sum(x[0] for x in tt.values()), sum(x[1] for x in tt.values())], tt, town_names)


def main():
    el = {
        2018: Election(VD / "2018-107年地方公職人員選舉/直轄市市長", VD / "2018-107年地方公職人員選舉/縣市市長"),
        2022: Election(VD / "2022-111年地方公職人員選舉/C1/prv", VD / "2022-111年地方公職人員選舉/C1/city"),
    }
    y22 = VD / "2022-111年地方公職人員選舉"
    # 2022 議員當選人：elcand 第 15 欄「*」當選、「!」依婦女保障名額當選
    council22 = []
    for d in (y22 / t / lv for t in ("T1", "T2", "T3") for lv in ("prv", "city")):
        pname = {r[0]: r[1] for r in rows(d / "elpaty.csv")}
        for r in rows(d / "elcand.csv"):
            if r[14] in ("*", "!"):
                council22.append((r[0] + r[1], PARTY_KEY.get(pname.get(r[7], ""), "IND")))
    quota = json.load(open(ROOT / "data/results/cec_2026_council_quota.json", encoding="utf-8"))["quota"]
    out = {}
    for code, c in real["counties"].items():
        town_names = list(cec26["towns"][code])
        years = {}
        for y in (2018, 2022):
            years[y] = chiayi_2022(town_names) if (y == 2022 and code == "10020") else from_election(el[y], code, town_names)
        # 2026
        lm = live["mayor"][code]
        party = {m["name"]: m["party"] for m in c["mayorCandidates"]}
        sc = cec26["turnout"][code]
        years[2026] = year_block(
            [{"name": n, "party": party.get(n, "IND")} for n in lm["votes"]], lm["votes"], cec26["towns"][code],
            sc["總計"][:2], {t: v[:2] for t, v in sc.items() if t != "總計"}, town_names)
        years[2026]["elected"] = lm.get("elected")
        # 2014 只放縣市層級（用來判斷 2018 是否政黨輪替）
        h14 = next((x for x in c["mayorHistory"] if x["year"] == 2014), None)
        if h14:
            years[2014] = {"candidates": [{"name": x["name"], "party": x["party"], "votes": x["votes"]} for x in h14["results"]],
                           "towns": {}}
        for y, b in years.items():
            if not b:
                continue
            # 2014/2018/2022 縣市層級選舉人數與投票數以 elections.json 為準（嘉義市 2022 為重行選舉）
            h = next((x for x in c["mayorHistory"] if x["year"] == y), None)
            if h and h.get("electors"):
                b["electors"], b["voted"] = h["electors"], h["voted"]

        # 議員席次（2026 依 live.json 當選人；2022 依 elections.json 2022 當選人）
        roster = {}
        for d in c["districts"] + c["indigenous"]:
            for x in d.get("candidates", []):
                roster[(d["no"], x["name"])] = x["party"]
        seats26 = collections.Counter()
        votes26 = collections.Counter()
        districts = {}
        for no, r in live["council"].get(code, {}).items():
            el_names = r.get("elected") or []
            for n in el_names:
                seats26[roster.get((int(no), n), "IND")] += 1
            for n, v in r["votes"].items():
                votes26[roster.get((int(no), n), "IND")] += v
            q = set(quota.get(code, {}).get(no, []))
            dd = next(x for x in c["districts"] + c["indigenous"] if x["no"] == int(no))
            districts[no] = {"name": dd["name"], "seats": dd["seats"], "towns": dd.get("towns", []), "elected": [[n, roster.get((int(no), n), "IND")] + ([1] if n in q else []) for n in el_names]}
        seats22 = collections.Counter(party for cc, party in council22 if cc == code)
        out[code] = {
            "name": c["name"], "totalSeats": c["totalSeats"],
            "mayor": {str(y): b for y, b in sorted(years.items()) if b},
            "council": {"seats2026": dict(seats26), "votes2026": dict(votes26), "seats2022": dict(seats22), "districts": districts},
        }

    res = {
        "schema": 1,
        "source": {
            "2026": "中選會 2026 開票網站（vote.cec.gov.tw/2026-local）開票結束後資料：縣市長、議員得票與當選人來自 data/live.json，"
                    "各鄉鎮市區得票與投票概況來自 data/results/cec_2026_mayor_towns.json",
            "past": "2018、2022 縣市長：中選會選舉資料庫開票檔（kiang/db.cec.gov.tw 鏡像）；2022 嘉義市長為 12/18 重行選舉",
        },
        "updatedAt": live["updatedAt"],
        "counties": out,
    }
    dest = ROOT / "data/results.json"
    dest.write_text(json.dumps(res, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    print(dest, dest.stat().st_size)

    # 鄉鎮市區界：只留需要的欄位
    topo = json.load(open(towns_topo, encoding="utf-8"))
    for g in topo["objects"]["towns"]["geometries"]:
        p = g["properties"]
        g["properties"] = {"c": p["COUNTYCODE"], "t": p["TOWNNAME"]}
    for g in topo["objects"]["counties"]["geometries"]:
        p = g["properties"]
        g["properties"] = {"c": p["COUNTYCODE"], "n": p["COUNTYNAME"]}
    topo["objects"].pop("nation", None)
    dest = ROOT / "data/towns.topo.json"
    dest.write_text(json.dumps(topo, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    print(dest, dest.stat().st_size)


main()
