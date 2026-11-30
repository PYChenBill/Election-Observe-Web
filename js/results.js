/*
 * 結果統計頁
 * 全臺（縣市長當選政黨）→ 點擊縣市 → 各鄉鎮市區得票；側欄為選情摘要、投票概況、議員席次與我的預測對照
 * 資料：data/results.json（tools/build_results.py 產生）、data/towns.topo.json、data/predictions.json
 */
(function () {
  const W = 760, H = 940;
  const YEARS = ["2018", "2022", "2026"];
  const PARTIES = {
    KMT: { name: "中國國民黨", short: "國民黨", color: "#1F4FA8" },
    DPP: { name: "民主進步黨", short: "民進黨", color: "#1E8F4A" },
    TPP: { name: "台灣民眾黨", short: "民眾黨", color: "#25AFB0" },
    NPP: { name: "時代力量", short: "時力", color: "#E3B21F" },
    IND: { name: "無黨籍及其他", short: "無黨籍", color: "#8C95A0" }
  };
  const ORDER = ["KMT", "DPP", "TPP", "NPP", "IND"];

  const svg = d3.select("#map").attr("viewBox", `0 0 ${W} ${H}`);
  const tip = document.getElementById("tip");
  const panel = document.getElementById("panel");
  const crumb = document.getElementById("crumb");
  const gView = svg.append("g");
  const gCounties = gView.append("g");
  const gComp = gView.append("g");
  const gFlip = gView.append("g");
  const gTowns = gView.append("g");

  const state = { year: "2026", view: null, color: "result", data: null, pred: {}, neighbors: {} };
  let path, countyFeatures, townFeatures;

  const party = (k) => PARTIES[k] || PARTIES.IND;
  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
  const strength = (m) => 0.42 + Math.min(Math.max(m, 0), 20) / 20 * 0.58;
  const pct = (x, d = 1) => (x == null || isNaN(x) ? "–" : x.toFixed(d));
  const fmt = (n) => (n == null ? "–" : Math.round(n).toLocaleString("zh-TW"));
  const mg = (x) => pct(x, x < 0.1 ? 2 : 1);  // 領先幅度很小時多給一位小數
  const signed = (x, d = 1) => (x > 0 ? "+" : x < 0 ? "−" : "±") + Math.abs(x).toFixed(d);
  const dot = (k) => `<i class="pdot" style="background:${party(k).color}"></i>`;
  const prevOf = (y) => String(+y - 4);
  const officeOf = (c) => (c.name.endsWith("市") ? "市長" : "縣長");
  const titleOf = (c) => c.name + "長";  // 基隆市長、宜蘭縣長
  const isTouch = () => window.matchMedia("(hover: none)").matches;

  // ---------- 整理 ----------
  // 一組得票 {姓名: 票}（加上姓名→政黨）整理成依得票排序的名單
  function rank(votes, partyOf) {
    const total = Object.values(votes).reduce((a, b) => a + b, 0);
    const list = Object.entries(votes).map(([name, v]) => ({ name, votes: v, party: partyOf[name] || "IND", share: total ? v / total * 100 : 0 }))
      .sort((a, b) => b.votes - a.votes);
    return { list, total, leader: list[0], margin: list[0] ? list[0].share - (list[1] ? list[1].share : 0) : 0 };
  }
  const cache = {};
  function mayor(code, year) {
    const k = code + year;
    if (k in cache) return cache[k];
    const b = state.data.counties[code].mayor[year];
    if (!b) return (cache[k] = null);
    const partyOf = {};
    b.candidates.forEach((c) => (partyOf[c.name] = c.party));
    const votes = {};
    b.candidates.forEach((c) => (votes[c.name] = c.votes));
    const r = rank(votes, partyOf);
    r.partyOf = partyOf;
    r.electors = b.electors; r.voted = b.voted;
    r.turnout = b.electors ? b.voted / b.electors * 100 : null;
    r.towns = {};
    Object.entries(b.towns).forEach(([t, x]) => {
      const tr = rank(x.votes, partyOf);
      tr.electors = x.electors; tr.voted = x.voted;
      tr.turnout = x.electors ? x.voted / x.electors * 100 : null;
      r.towns[t] = tr;
    });
    return (cache[k] = r);
  }
  function flipped(code, year) {
    const a = mayor(code, year), b = mayor(code, prevOf(year));
    return !!(a && b && a.leader.party !== b.leader.party);
  }
  // 我的預測（只有 2026）
  function prediction(code) {
    const p = state.pred[code];
    if (!p || !p.mayor) return null;
    const shares = Object.entries(p.mayor).filter(([n]) => n !== "其他").sort((a, b) => b[1] - a[1]);
    if (!shares.length) return null;
    const m = mayor(code, "2026");
    const actual = Object.fromEntries(m.list.map((x) => [x.name, x.share]));
    const winner = shares[0][0];
    const pm = shares[0][1] - (shares[1] ? shares[1][1] : 0);
    return {
      shares: Object.fromEntries(shares), winner, hit: winner === m.leader.name,
      winnerErr: shares[0][1] - (actual[winner] ?? 0),
      marginErr: (actual[winner] ?? 0) - (shares[1] ? actual[shares[1][0]] ?? 0 : 0) - pm,
      turnout: p.mayorTurnout
    };
  }

  // ---------- 啟動 ----------
  async function init() {
    const noCache = { cache: "no-cache" };
    const [topo, data, pred] = await Promise.all([
      window.TOWNS_TOPO || fetch("data/towns.topo.json").then((r) => r.json()),
      window.RESULTS || fetch("data/results.json", noCache).then((r) => r.json()),
      window.PREDICTIONS || fetch("data/predictions.json", noCache).then((r) => (r.ok ? r.json() : {})).catch(() => ({}))
    ]);
    state.data = data;
    state.pred = pred || {};
    const all = topojson.feature(topo, topo.objects.counties);
    path = d3.geoPath(d3.geoIdentity().fitExtent([[16, 16], [W - 16, H - 16]], all));
    countyFeatures = all.features;
    townFeatures = topojson.feature(topo, topo.objects.towns).features;
    const nb = topojson.neighbors(topo.objects.counties.geometries);
    countyFeatures.forEach((f, i) => (state.neighbors[f.properties.c] = nb[i].map((j) => countyFeatures[j].properties.c)));
    gComp.append("path").attr("class", "comp").attr("d", path(topojson.mesh(topo, topo.objects.compBorders)));

    const t = new Date(data.updatedAt);
    document.getElementById("updated").textContent = isNaN(t) ? "" :
      `開票資料 ${t.toLocaleString("zh-TW", { timeZone: "Asia/Taipei", month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false })}`;

    document.querySelectorAll("#yearseg [data-year]").forEach((b) => b.addEventListener("click", () => setYear(b.dataset.year)));
    drawCounties();
    readHash(false);
    window.addEventListener("hashchange", () => readHash(true));
    document.addEventListener("keydown", (e) => { if (e.key === "Escape" && state.view) go(null); });
    svg.on("click", (e) => { if (e.target === svg.node()) hideTip(); });
  }

  // 網址：#2026/10017（年份/縣市代碼）
  function readHash(animate) {
    const [y, c] = decodeURIComponent(location.hash.slice(1)).split("/");
    const year = YEARS.includes(y) ? y : "2026";
    const code = c && state.data.counties[c] ? c : null;
    if (year !== state.year) { state.year = year; syncYearButtons(); }
    if (code) openCounty(code, animate); else if (state.view) closeCounty(); else { recolor(); renderNation(); setCrumb(); }
  }
  function go(code, year = state.year) {
    const h = "#" + year + (code ? "/" + code : "");
    if (location.hash !== h) location.hash = h; else readHash(true);
  }
  function setYear(y) {
    if (y === state.year) return;
    go(state.view, y);
  }
  function syncYearButtons() {
    document.querySelectorAll("#yearseg [data-year]").forEach((b) => b.setAttribute("aria-checked", String(b.dataset.year === state.year)));
    if (state.year !== "2026") state.color = "result";
  }

  // ---------- 地圖 ----------
  function countyFill(code) {
    const m = mayor(code, state.year);
    if (!m) return { fill: "var(--blank)", op: 1 };
    if (state.color === "pred" && state.year === "2026") {
      const p = prediction(code);
      if (!p) return { fill: "var(--blank)", op: 1 };
      return p.hit ? { fill: "var(--muted)", op: 0.3 } : { fill: "var(--stamp)", op: 0.85 };
    }
    return { fill: party(m.leader.party).color, op: strength(m.margin) };
  }
  function townFill(code, town) {
    const m = mayor(code, state.year);
    const t = m && m.towns[town];
    if (!t || !t.leader) return { fill: "var(--blank)", op: 1 };
    return { fill: party(t.leader.party).color, op: strength(t.margin) };
  }
  function paint(sel, f, ms = 0) {
    (ms ? sel.transition("fill").duration(ms) : sel).attr("fill", (d) => f(d).fill).attr("fill-opacity", (d) => f(d).op);
  }
  function recolor() {
    paint(gCounties.selectAll("path"), (d) => countyFill(d.properties.c), 300);
    paint(gTowns.selectAll("path"), (d) => townFill(d.properties.c, d.properties.t), 300);
    const flips = state.color === "result" ? countyFeatures.filter((f) => flipped(f.properties.c, state.year)) : [];
    gFlip.selectAll("path").data(flips, (d) => d.properties.c).join("path").attr("class", "flipmark").attr("d", path);
  }

  function drawCounties() {
    gCounties.selectAll("path").data(countyFeatures).join("path")
      .attr("class", "region county").attr("d", path).attr("tabindex", 0).attr("role", "button")
      .attr("aria-label", (d) => d.properties.n)
      .on("mouseenter focus", function (e, d) {
        d3.select(this).raise().classed("is-hover", true);
        highlightRow(d.properties.c, true);
        if (!isTouch()) showTip(countyTip(d.properties.c), e);
      })
      .on("mousemove", (e) => moveTip(e))
      .on("mouseleave blur", function (e, d) {
        d3.select(this).classed("is-hover", false);
        highlightRow(d.properties.c, false);
        hideTip();
      })
      .on("click keydown", (e, d) => {
        if (e.type === "keydown" && e.key !== "Enter" && e.key !== " ") return;
        e.preventDefault();
        if (isTouch() && state.view !== d.properties.c && !e.currentTarget.classList.contains("is-touched")) {
          gCounties.selectAll("path").classed("is-touched", false);
          e.currentTarget.classList.add("is-touched");
          showTip(countyTip(d.properties.c), e);
          return;
        }
        hideTip();
        go(d.properties.c);
      });
    recolor();
  }

  function openCounty(code, animate) {
    hideTip();
    const same = state.view === code;
    state.view = code;
    const f = countyFeatures.find((x) => x.properties.c === code);
    const [[x0, y0], [x1, y1]] = path.bounds(f);
    const k = Math.min(0.86 * W / (x1 - x0), 0.86 * H / (y1 - y0), 60);
    const t = { k, x: W / 2 - k * (x0 + x1) / 2, y: H / 2 - k * (y0 + y1) / 2 };
    svg.classed("is-zoomed", true);
    gCounties.selectAll("path").classed("is-current", (d) => d.properties.c === code)
      .classed("is-neighbor", (d) => state.neighbors[code].includes(d.properties.c)).classed("is-touched", false);

    if (!same) {
      gTowns.selectAll("path").remove();
      gTowns.selectAll("path").data(townFeatures.filter((x) => x.properties.c === code)).join("path")
        .attr("class", "region town").attr("d", path).attr("tabindex", 0)
        .attr("aria-label", (d) => d.properties.t)
        .style("opacity", 0)
        .on("mouseenter focus", function (e, d) {
          d3.select(this).raise().classed("is-hover", true);
          highlightRow(d.properties.t, true);
          showTip(townTip(code, d.properties.t), e);
        })
        .on("mousemove", (e) => moveTip(e))
        .on("mouseleave blur", function (e, d) {
          d3.select(this).classed("is-hover", false);
          highlightRow(d.properties.t, false);
          hideTip();
        })
        .on("click", (e, d) => showTip(townTip(code, d.properties.t), e));
    }
    recolor();
    renderCounty(code);
    setCrumb(code);
    zoomTo(t, animate && !same ? 750 : 0, () => gTowns.selectAll("path").transition("fade").duration(animate ? 260 : 0).style("opacity", 1));
  }
  function closeCounty() {
    state.view = null;
    hideTip();
    svg.classed("is-zoomed", false);
    gTowns.selectAll("path").interrupt("fade").transition("fade").duration(200).style("opacity", 0).remove();
    gCounties.selectAll("path").classed("is-current", false).classed("is-neighbor", false);
    zoomTo({ k: 1, x: 0, y: 0 }, 650);
    recolor();
    renderNation();
    setCrumb();
  }

  const zoom = d3.zoom().filter((e) => (e.type === "wheel" || e.type === "mousedown") && !e.button).scaleExtent([1, 24])
    .on("zoom", (e) => {
      gView.attr("transform", e.transform);
      svg.style("--lift", `${3.5 / e.transform.k}px`).style("--stroke", `${1 / e.transform.k}`);
      if (e.sourceEvent) hideTip();
    });
  svg.call(zoom).on("dblclick.zoom", null);
  function zoomTo(t, ms, cb) {
    zoom.scaleExtent(state.view ? [t.k * 0.6, t.k * 10] : [1, 24]);
    const target = d3.zoomIdentity.translate(t.x, t.y).scale(t.k);
    if (!ms) { svg.interrupt().call(zoom.transform, target); if (cb) cb(); return; }
    let done = false;
    const fin = () => { if (!done) { done = true; if (cb) cb(); } };
    svg.transition().duration(ms).ease(d3.easeCubicInOut).call(zoom.transform, target).on("end", fin).on("interrupt", fin);
  }

  function setCrumb(code) {
    crumb.innerHTML = code
      ? `<a href="#${state.year}">全臺</a><span aria-hidden="true">›</span><strong>${esc(state.data.counties[code].name)}</strong>`
      : `<strong>全臺 22 縣市</strong>`;
  }

  // ---------- 提示框 ----------
  function showTip(html, e) {
    tip.innerHTML = html;
    tip.hidden = false;
    moveTip(e);
  }
  function moveTip(e) {
    if (tip.hidden) return;
    let x, y;
    if (e && e.clientX != null) { x = e.clientX; y = e.clientY; }
    else if (e && e.target && e.target.getBoundingClientRect) { const r = e.target.getBoundingClientRect(); x = r.left + r.width / 2; y = r.top + r.height / 2; }
    else return;
    const w = tip.offsetWidth, h = tip.offsetHeight;
    let left = x + 16, top = y + 14;
    if (left + w > innerWidth - 8) left = x - w - 16;
    if (top + h > innerHeight - 8) top = Math.max(8, innerHeight - h - 8);
    tip.style.left = Math.max(8, left) + "px";
    tip.style.top = top + "px";
  }
  function hideTip() { tip.hidden = true; }

  function candRows(r, n = 4) {
    const rows = r.list.slice(0, n).map((x) =>
      `<tr><td>${dot(x.party)}${esc(x.name)}</td><td class="num">${fmt(x.votes)}</td><td class="num">${pct(x.share)}%</td></tr>`);
    if (r.list.length > n) {
      const rest = r.list.slice(n);
      rows.push(`<tr><td>其他 ${rest.length} 人</td><td class="num">${fmt(rest.reduce((a, b) => a + b.votes, 0))}</td><td class="num">${pct(rest.reduce((a, b) => a + b.share, 0))}%</td></tr>`);
    }
    return `<table>${rows.join("")}</table>`;
  }
  function countyTip(code) {
    const c = state.data.counties[code], m = mayor(code, state.year);
    if (!m) return `<h3>${esc(c.name)}</h3>`;
    const prev = mayor(code, prevOf(state.year));
    let foot = `投票率 ${pct(m.turnout)}%`;
    if (prev) foot += `　${prevOf(state.year)} 年由${party(prev.leader.party).short}${esc(prev.leader.name)}當選`;
    let pred = "";
    if (state.year === "2026") {
      const p = prediction(code);
      if (p) pred = `<p class="foot">我的預測：${esc(p.winner)} ${pct(p.shares[p.winner])}%　${p.hit ? "猜對" : "猜錯"}</p>`;
    }
    return `<h3>${esc(c.name)}${flipped(code, state.year) ? '<span class="flip">政黨輪替</span>' : ""}</h3>
      <p class="sub">${state.year} ${officeOf(c)}選舉 · 領先 ${mg(m.margin)} 個百分點</p>${candRows(m, 3)}<p class="foot">${foot}</p>${pred}`;
  }
  function townTip(code, town) {
    const m = mayor(code, state.year), t = m && m.towns[town];
    if (!t) return `<h3>${esc(town)}</h3><p class="sub">${state.year} 年沒有這個鄉鎮市區的資料</p>`;
    const prev = mayor(code, prevOf(state.year));
    const pt = prev && prev.towns[town];
    let foot = `投票率 ${pct(t.turnout)}%`;
    if (pt && pt.turnout != null) foot += `（${prevOf(state.year)} 年 ${pct(pt.turnout)}%）`;
    if (pt) foot += `<br>${prevOf(state.year)} 年領先：${party(pt.leader.party).short}${esc(pt.leader.name)} ${pct(pt.leader.share)}%`;
    return `<h3>${esc(town)}</h3><p class="sub">${esc(state.data.counties[code].name)} · ${state.year} ${officeOf(state.data.counties[code])}得票</p>
      ${candRows(t)}<p class="foot">${foot}</p>`;
  }
  function highlightRow(key, on) {
    panel.querySelectorAll(`[data-key="${CSS.escape(key)}"]`).forEach((el) => el.classList.toggle("is-hover", on));
  }
  function bindRows(onClick) {
    panel.querySelectorAll(".row[data-key]").forEach((el) => {
      const key = el.dataset.key;
      const sel = state.view ? gTowns.selectAll("path").filter((d) => d.properties.t === key) : gCounties.selectAll("path").filter((d) => d.properties.c === key);
      el.addEventListener("mouseenter", () => sel.raise().classed("is-hover", true));
      el.addEventListener("mouseleave", () => sel.classed("is-hover", false));
      if (onClick) el.addEventListener("click", () => onClick(key));
    });
  }

  // ---------- 側欄：全臺 ----------
  function partyCount(year) {
    const n = {};
    Object.keys(state.data.counties).forEach((code) => { const m = mayor(code, year); if (m) n[m.leader.party] = (n[m.leader.party] || 0) + 1; });
    return n;
  }
  function seatsTotal(key) {
    const n = {};
    Object.values(state.data.counties).forEach((c) => Object.entries(c.council[key] || {}).forEach(([p, v]) => (n[p] = (n[p] || 0) + v)));
    return n;
  }
  function turnoutTotal(year) {
    let e = 0, v = 0;
    Object.keys(state.data.counties).forEach((code) => { const m = mayor(code, year); if (m && m.electors) { e += m.electors; v += m.voted; } });
    return e ? { electors: e, voted: v, turnout: v / e * 100 } : null;
  }
  function tallyHtml(now, before) {
    return `<div class="tally">${ORDER.filter((k) => now[k] || (before && before[k])).map((k) => {
      const d = (now[k] || 0) - ((before && before[k]) || 0);
      return `<div class="tally-item" style="--c:${party(k).color}">${party(k).short}<span class="num">${now[k] || 0}${before ? `<small class="delta ${d > 0 ? "up" : ""}">${d ? signed(d, 0) : "±0"}</small>` : ""}</span></div>`;
    }).join("")}</div>`;
  }
  function seatSection(now, before, total, label) {
    const keys = ORDER.filter((k) => now[k] || (before && before[k]));
    return `<div class="seatbar" role="img" aria-label="${esc(label)}">${keys.map((k) => `<span style="flex:${now[k] || 0};background:${party(k).color}" title="${party(k).short} ${now[k] || 0} 席"></span>`).join("")}</div>
      <table class="kv"><thead><tr><th>政黨</th><th>${state.year}</th>${before ? `<th>${prevOf(state.year)}</th><th>增減</th>` : ""}<th>占比</th></tr></thead><tbody>
      ${keys.map((k) => {
        const d = (now[k] || 0) - ((before && before[k]) || 0);
        return `<tr><th>${dot(k)}${party(k).short}</th><td class="num">${now[k] || 0}</td>${before ? `<td class="num">${before[k] || 0}</td><td class="num ${d > 0 ? "up" : d < 0 ? "down" : ""}">${d ? signed(d, 0) : "±0"}</td>` : ""}<td class="num">${pct((now[k] || 0) / total * 100)}%</td></tr>`;
      }).join("")}</tbody></table>`;
  }

  function renderNation() {
    const y = state.year, py = prevOf(y);
    const codes = Object.keys(state.data.counties);
    const now = partyCount(y), before = partyCount(py);
    const flips = codes.filter((c) => flipped(c, y));
    const tt = turnoutTotal(y), ptt = turnoutTotal(py);
    let html = `<h2>${y} 縣市長選舉</h2><p class="eyebrow">全臺 22 縣市${y === "2026" ? " · 開票結束" : ""}</p>`;
    html += tallyHtml(now, Object.keys(before).length ? before : null);
    html += `<p class="muted">數字為各黨拿下的縣市數，小字為與 ${py} 年相比的增減。</p>`;

    if (y === "2026") {
      html += `<div class="subseg" role="radiogroup" aria-label="地圖上色"><span>地圖上色</span>
        <button type="button" role="radio" data-color="result" aria-checked="${state.color === "result"}">當選政黨</button>
        <button type="button" role="radio" data-color="pred" aria-checked="${state.color === "pred"}">預測對錯</button></div>`;
    }
    html += legendHtml();

    html += `<h3 class="sec">政黨輪替<span>${flips.length} 縣市</span></h3>`;
    html += flips.length ? `<ul class="rows">${flips.map((c) => {
      const a = mayor(c, y), b = mayor(c, py);
      return `<li><button class="row" data-key="${c}" type="button"><span class="row-name">${esc(state.data.counties[c].name)}</span>
        <span class="row-who" title="${py} 年 ${esc(b.leader.name)}（${party(b.leader.party).short}）">${dot(b.leader.party)}→&nbsp;${dot(a.leader.party)}<span>${esc(a.leader.name)}</span></span>
        <span class="num ink">${pct(a.leader.share)}%</span><span class="num">${mg(a.margin)}</span><span></span></button></li>`;
    }).join("")}</ul>` : `<p class="muted">${y} 年各縣市執政黨都和 ${py} 年相同。</p>`;

    if (y === "2026") html += predSection(codes);

    const seatsKey = { 2026: "seats2026", 2022: "seats2022" }[y];
    if (seatsKey) {
      const now2 = seatsTotal(seatsKey), before2 = y === "2026" ? seatsTotal("seats2022") : null;
      const total = Object.values(now2).reduce((a, b) => a + b, 0);
      html += `<h3 class="sec">縣市議員席次<span class="num">${total} 席</span></h3>` + seatSection(now2, before2, total, `${y} 年議員席次`);
      if (y === "2026") html += `<p class="muted">2026 年應選 ${total} 席，2022 年為 ${Object.values(before2).reduce((a, b) => a + b, 0)} 席（各縣市選區與名額有調整）。</p>`;
    }

    if (tt) {
      html += `<h3 class="sec">投票概況</h3><table class="kv"><thead><tr><th></th><th>${y}</th>${ptt ? `<th>${py}</th>` : ""}</tr></thead><tbody>
        <tr><th>選舉人數</th><td class="num">${fmt(tt.electors)}</td>${ptt ? `<td class="num">${fmt(ptt.electors)}</td>` : ""}</tr>
        <tr><th>投票數</th><td class="num">${fmt(tt.voted)}</td>${ptt ? `<td class="num">${fmt(ptt.voted)}</td>` : ""}</tr>
        <tr><th>投票率</th><td class="num">${pct(tt.turnout, 2)}%</td>${ptt ? `<td class="num">${pct(ptt.turnout, 2)}%</td>` : ""}</tr></tbody></table>
        <p class="muted">縣市長選舉 22 縣市合計。</p>`;
    }

    const sorted = codes.slice().sort((a, b) => (mayor(b, y)?.margin ?? 0) - (mayor(a, y)?.margin ?? 0));
    html += `<h3 class="sec">各縣市結果<span>依勝選幅度排序</span></h3>
      <div class="rows-head"><span>縣市</span><span>當選</span><span>得票率</span><span>領先</span><span>${y === "2026" ? "預測" : ""}</span></div>
      <ul class="rows">${sorted.map((c) => {
        const m = mayor(c, y);
        if (!m) return "";
        const p = y === "2026" ? prediction(c) : null;
        return `<li><button class="row" data-key="${c}" type="button"><span class="row-name">${esc(state.data.counties[c].name)}</span>
          <span class="row-who">${dot(m.leader.party)}<span>${esc(m.leader.name)}</span>${flipped(c, y) ? '<span class="flip">輪替</span>' : ""}</span>
          <span class="num ink">${pct(m.leader.share)}%</span><span class="num">${mg(m.margin)}</span>
          <span>${p ? `<span class="verdict ${p.hit ? "hit" : "miss"}">${p.hit ? "對" : "錯"}</span>` : ""}</span></button></li>`;
      }).join("")}</ul>`;

    panel.innerHTML = html;
    bindRows((c) => go(c));
    bindColorSeg();
  }

  function legendHtml() {
    if (state.color === "pred" && state.year === "2026") {
      return `<div class="legend"><span><i class="swatch" style="background:var(--muted);opacity:.3"></i>預測勝選者猜對</span>
        <span><i class="swatch" style="background:var(--stamp);opacity:.85"></i>猜錯</span></div>`;
    }
    const ramp = (k) => `<span class="ramp">${[0, 5, 10, 15, 20].map((m) => `<i style="background:${party(k).color};opacity:${strength(m)}"></i>`).join("")}</span>`;
    return `<div class="legend">${["KMT", "DPP", "IND"].map((k) => `<span>${ramp(k)}&nbsp;${party(k).short}</span>`).join("")}
      <p>顏色為當選者政黨，越深代表勝選幅度越大（0 到 20 個百分點以上）。<span style="color:var(--stamp)">紅框</span>為與上一屆不同黨執政的縣市。</p></div>`;
  }
  function bindColorSeg() {
    panel.querySelectorAll("[data-color]").forEach((b) => b.addEventListener("click", () => {
      state.color = b.dataset.color;
      recolor();
      if (state.view) renderCounty(state.view); else renderNation();
    }));
  }

  function predSection(codes) {
    const ps = codes.map((c) => [c, prediction(c)]).filter(([, p]) => p);
    if (!ps.length) return "";
    const hits = ps.filter(([, p]) => p.hit).length;
    const mae = ps.reduce((a, [, p]) => a + Math.abs(p.winnerErr), 0) / ps.length;
    const mme = ps.reduce((a, [, p]) => a + Math.abs(p.marginErr), 0) / ps.length;
    const misses = ps.filter(([, p]) => !p.hit);
    let html = `<h3 class="sec">我的預測對照<span>投票前封關的預測</span></h3>
      <div class="tally"><div class="tally-item" style="--c:var(--ink)">猜對縣市<span class="num">${hits}<small>/ ${ps.length}</small></span></div>
      <div class="tally-item" style="--c:var(--muted)">預測勝選者得票率誤差<span class="num">${pct(mae)}<small>百分點</small></span></div>
      <div class="tally-item" style="--c:var(--muted)">領先幅度誤差<span class="num">${pct(mme)}<small>百分點</small></span></div></div>
      <p class="muted">誤差為各縣市的平均絕對誤差。</p>`;
    if (misses.length) {
      html += `<div class="rows-head miss"><span>猜錯的縣市</span><span>我預測</span><span>實際當選</span><span>領先</span></div>
        <ul class="rows">${misses.map(([c, p]) => {
        const m = mayor(c, "2026");
        return `<li><button class="row miss" data-key="${c}" type="button"><span class="row-name">${esc(state.data.counties[c].name)}</span>
          <span class="row-who">${dot(m.partyOf[p.winner])}<span>${esc(p.winner)} ${pct(p.shares[p.winner])}%</span></span>
          <span class="row-who">${dot(m.leader.party)}<span>${esc(m.leader.name)} ${pct(m.leader.share)}%</span></span>
          <span class="num">${mg(m.margin)}</span></button></li>`;
      }).join("")}</ul>`;
    }
    return html;
  }

  // ---------- 側欄：縣市 ----------
  function summaryText(code) {
    const c = state.data.counties[code], y = state.year, py = prevOf(y);
    const m = mayor(code, y), prev = mayor(code, py);
    const w = m.leader, r = m.list[1];
    const towns = Object.entries(m.towns);
    const wonTowns = towns.filter(([, t]) => t.leader && t.leader.name === w.name);
    const lost = towns.filter(([, t]) => t.leader && t.leader.name !== w.name);
    const ps = (x) => `${party(x.party).short}${x.party === "IND" ? "" : ""}`;
    let s = `${y} 年${esc(titleOf(c))}由${ps(w)}<b>${esc(w.name)}</b>當選，得票率 ${pct(w.share)}%`;
    if (r) s += `，${ps(r)}${esc(r.name)}得到 ${pct(r.share)}%，${m.margin < 1 ? `兩人僅差 ${fmt(w.votes - r.votes)} 票` : `差距 ${pct(m.margin)} 個百分點`}`;
    s += "。";
    if (towns.length > 1) {
      if (!lost.length) s += `${towns.length} 個鄉鎮市區全部由${esc(w.name)}領先。`;
      else {
        const byLeader = {};
        lost.forEach(([t, x]) => (byLeader[x.leader.name] = byLeader[x.leader.name] || []).push(t));
        s += Object.entries(byLeader).map(([n, ts]) => `${esc(n)}在${ts.length <= 4 ? ts.map(esc).join("、") : ts.length + " 個鄉鎮市區"}領先`).join("，");
        s += `，其餘 ${wonTowns.length} 個由${esc(w.name)}拿下。`;
      }
    }
    if (prev) {
      const pw = prev.leader;
      const pTowns = Object.values(prev.towns);
      s += `${py} 年由${ps(pw)}${esc(pw.name)}以 ${pct(pw.share)}% 當選`;
      if (pTowns.length > 1) {
        const pWon = pTowns.filter((t) => t.leader && t.leader.name === pw.name).length;
        s += pWon === pTowns.length ? `，當年 ${pTowns.length} 個鄉鎮市區全部領先` : `，當年在 ${pTowns.length} 個鄉鎮市區中拿下 ${pWon} 個`;
      }
      s += pw.party !== w.party ? `；本屆<b>政黨輪替</b>。` : (pw.name === w.name ? "，本屆連任。" : "，本屆由同黨接棒。");
      if (m.electors && prev.electors) {
        const de = (m.electors / prev.electors - 1) * 100;
        s += `選舉人數比 ${py} 年${de >= 0 ? "增加" : "減少"} ${pct(Math.abs(de))}%，投票率從 ${pct(prev.turnout)}% ${m.turnout >= prev.turnout ? "升到" : "降到"} ${pct(m.turnout)}%。`;
      }
    }
    return s;
  }

  function renderCounty(code) {
    const c = state.data.counties[code], y = state.year, py = prevOf(y);
    const m = mayor(code, y);
    const p = y === "2026" ? prediction(code) : null;
    let html = `<button class="back" type="button">← 回到全臺</button>
      <h2>${esc(c.name)}</h2><p class="eyebrow">${y} ${officeOf(c)}選舉${y === "2026" ? " · 開票結束" : ""}</p>`;
    if (!m) { panel.innerHTML = html + `<p class="muted">沒有 ${y} 年資料。</p>`; panel.querySelector(".back").addEventListener("click", () => go(null)); return; }

    html += `<div class="winner">${dot(m.leader.party)}<b>${esc(m.leader.name)}</b><span class="num">${pct(m.leader.share)}%</span>
      <span class="stampbadge">當選</span>${flipped(code, y) ? '<span class="flip">政黨輪替</span>' : ""}</div>`;
    const maxShare = Math.max(m.list[0].share, ...(p ? Object.values(p.shares) : [0]));
    const shown = m.list.length > 6 ? m.list.slice(0, 5) : m.list;
    const rest = m.list.slice(shown.length);
    html += `<ul class="bars">${shown.map((x, i) => {
      const ps = p ? p.shares[x.name] : null;
      return `<li><span class="bar-label"><span class="ok">${i === 0 ? "✓" : ""}</span>${dot(x.party)}${esc(x.name)}</span>
        <span class="bar-track"><span class="bar-fill" style="width:${x.share / maxShare * 100}%;background:${party(x.party).color}"></span>${ps != null ? `<span class="pred-tick" style="left:${ps / maxShare * 100}%" title="我的預測 ${pct(ps)}%"></span>` : ""}</span>
        <span class="num">${pct(x.share)}%</span><span class="num votes">${fmt(x.votes)}</span></li>`;
    }).join("")}${rest.length ? `<li><span class="bar-label"><span class="ok"></span>其他 ${rest.length} 人</span><span></span>
      <span class="num">${pct(rest.reduce((a, b) => a + b.share, 0))}%</span><span class="num votes">${fmt(rest.reduce((a, b) => a + b.votes, 0))}</span></li>` : ""}</ul>`;
    if (p) html += `<p class="bar-note"><i></i>直線為我的預測得票率</p>`;

    html += `<h3 class="sec">選情摘要</h3><p class="summary">${summaryText(code)}</p>`;

    if (p) {
      const names = Array.from(new Set([...Object.keys(p.shares), ...m.list.slice(0, 3).map((x) => x.name)]));
      const act = Object.fromEntries(m.list.map((x) => [x.name, x]));
      html += `<h3 class="sec">我的預測對照<span class="verdict ${p.hit ? "hit" : "miss"}">${p.hit ? "猜對" : "猜錯"}</span></h3>
        <table class="kv"><thead><tr><th>候選人</th><th>預測</th><th>實際</th><th>差</th></tr></thead><tbody>
        ${names.map((n) => {
          const a = act[n] ? act[n].share : 0, f = p.shares[n];
          const d = f != null ? a - f : null;
          return `<tr><th>${dot(act[n] ? act[n].party : "IND")}${esc(n)}</th><td class="num">${f != null ? pct(f) + "%" : "–"}</td><td class="num">${pct(a)}%</td><td class="num ${d != null && Math.abs(d) >= 3 ? "up" : ""}">${d != null ? signed(d) : ""}</td></tr>`;
        }).join("")}
        ${p.turnout ? `<tr><th>投票率</th><td class="num">${pct(p.turnout)}%</td><td class="num">${pct(m.turnout)}%</td><td class="num">${signed(m.turnout - p.turnout)}</td></tr>` : ""}
        </tbody></table><p class="muted">「差」為實際減預測（百分點），相差 3 個百分點以上標紅。</p>`;
    }

    const prev = mayor(code, py);
    if (m.electors) {
      html += `<h3 class="sec">投票概況</h3><table class="kv"><thead><tr><th></th><th>${y}</th>${prev && prev.electors ? `<th>${py}</th>` : ""}</tr></thead><tbody>
        <tr><th>選舉人數</th><td class="num">${fmt(m.electors)}</td>${prev && prev.electors ? `<td class="num">${fmt(prev.electors)}</td>` : ""}</tr>
        <tr><th>投票數</th><td class="num">${fmt(m.voted)}</td>${prev && prev.electors ? `<td class="num">${fmt(prev.voted)}</td>` : ""}</tr>
        <tr><th>投票率</th><td class="num">${pct(m.turnout, 2)}%</td>${prev && prev.electors ? `<td class="num">${pct(prev.turnout, 2)}%</td>` : ""}</tr></tbody></table>`;
    }

    const seatsKey = { 2026: "seats2026", 2022: "seats2022" }[y];
    if (seatsKey) {
      const now = c.council[seatsKey], before = y === "2026" ? c.council.seats2022 : null;
      const total = Object.values(now).reduce((a, b) => a + b, 0);
      html += `<h3 class="sec">${esc(c.name)}議員席次<span class="num">${total} 席</span></h3>` + seatSection(now, before, total, `${c.name}議員席次`);
      if (y === "2026") {
        const ds = Object.entries(c.council.districts).sort((a, b) => +a[0] - +b[0]);
        html += `<details class="dlist"><summary>各選區當選人（${ds.length} 區）</summary><ul>${ds.map(([, d]) =>
          `<li><span>${esc(d.name.replace(/（/, " ").replace(/）/, ""))}<br><small>${d.seats} 席${d.towns.length ? " · " + d.towns.map(esc).join("、") : ""}</small></span>
          <span class="who-list">${d.elected.map(([n, k, q]) => `<span>${dot(k)}${esc(n)}${q ? "<em>婦</em>" : ""}</span>`).join("")}</span></li>`).join("")}</ul></details>`;
      }
    }

    const towns = Object.entries(m.towns).sort((a, b) => b[1].total - a[1].total);
    if (towns.length > 1) {
      html += `<h3 class="sec">各鄉鎮市區<span>依投票數排序</span></h3>
        <div class="rows-head"><span>鄉鎮市區</span><span>領先</span><span>得票率</span><span>領先</span><span>投票率</span></div>
        <ul class="rows">${towns.map(([t, x]) => `<li><div class="row town" data-key="${esc(t)}"><span class="row-name">${esc(t)}</span>
          <span class="row-who">${dot(x.leader.party)}<span>${esc(x.leader.name)}</span></span>
          <span class="num ink">${pct(x.leader.share)}%</span><span class="num">${pct(x.margin)}</span><span class="num">${pct(x.turnout)}</span></div></li>`).join("")}</ul>`;
    }

    panel.innerHTML = html;
    panel.querySelector(".back").addEventListener("click", () => go(null));
    bindRows(null);
  }

  init().catch((err) => {
    console.error(err);
    panel.innerHTML = `<p class="error">資料載入失敗：${esc(err.message)}</p>`;
  });
})();
