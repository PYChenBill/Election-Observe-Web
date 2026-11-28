/*
 * 互動地圖
 * 全臺（縣市）→ 點擊縣市 → 議員選區 + 應選席次圓點
 */
(function () {
  const W = 760, H = 940;
  const svg = d3.select("#map").attr("viewBox", `0 0 ${W} ${H}`);
  const tip = document.getElementById("tip");
  const panel = document.getElementById("panel");
  const crumb = document.getElementById("crumb");

  const state = { meta: null, counties: [], byId: {}, detail: {}, view: null, fillDots: false, transform: { k: 1, x: 0, y: 0 },
    pinned: null, neighbors: {}, mode: "forecast",
    live: null, liveCache: {}, liveColor: "leader", liveReady: false };
  let unpinTimer = null;

  let topo, projection, path, countyFeatures, districtGeo = {};
  const gView = svg.append("g").attr("class", "viewport");
  const gCounties = gView.append("g").attr("class", "layer-counties");
  const gComp = gView.append("g").attr("class", "layer-comp");
  const gDistricts = gView.append("g").attr("class", "layer-districts");
  const gDots = svg.append("g").attr("class", "layer-dots");

  const party = (k) => state.meta.parties[k] || state.meta.parties.IND;
  const strength = (margin) => 0.42 + Math.min(Math.max(margin, 0), 20) / 20 * 0.58;
  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
  const BLANK = "var(--blank)";
  const forecastMode = () => state.mode === "forecast";
  const liveMode = () => state.mode === "live";

  // ---------- 開票資料 ----------
  // 每一筆新資料清空快取；縣市長、議員選區的整理結果在同一筆資料內重複使用
  function liveMayor(c) {
    if (!state.live) return null;
    const k = "m" + c.id;
    if (!(k in state.liveCache)) state.liveCache[k] = Live.summarizeMayor(c, state.live.mayor[c.id]);
    return state.liveCache[k];
  }
  function liveDistrict(d, countyId) {
    if (!state.live) return null;
    const k = "d" + d.id;
    if (!(k in state.liveCache)) state.liveCache[k] = Live.summarizeDistrict(d, ((state.live.council || {})[countyId] || {})[d.no]);
    return state.liveCache[k];
  }
  const countyOfDistrict = (d) => d.id.split("-")[0];
  // 開票中：深淺代表開票進度，當選確定為最深
  const progressOpacity = (s) => (s.done || s.winner ? 1 : 0.16 + 0.6 * s.progress);
  const gapOpacity = (g) => 0.25 + Math.min(Math.abs(g), 10) / 10 * 0.75;
  function liveCountyFill(c) {
    const s = liveMayor(c);
    if (!s || !s.leader) return null;
    if (state.liveColor === "gap") return s.gap == null ? null : { leader: s.gapParty, opacity: gapOpacity(s.gap) };
    return { leader: s.leader.party, opacity: progressOpacity(s) };
  }
  // 議員選區：領先（含已當選）席次最多的政黨；差異模式看哪一黨比預測多拿最多席
  function districtSeatsNow(s) {
    const n = {};
    [s.electedSeats, s.leadSeats].forEach((o) => Object.entries(o).forEach(([k, v]) => (n[k] = (n[k] || 0) + v)));
    return n;
  }
  function liveDistrictFill(d) {
    const s = liveDistrict(d, countyOfDistrict(d));
    if (!s || !s.total) return null;
    const now = districtSeatsNow(s);
    if (state.liveColor === "gap") {
      let best = null, diff = 0;
      Object.keys(state.meta.parties).forEach((k) => { const x = (now[k] || 0) - (d.seatsByParty[k] || 0); if (x > diff) { diff = x; best = k; } });
      return best ? { leader: best, opacity: 0.35 + Math.min(diff / Math.max(2, d.seats / 3), 1) * 0.65 } : null;
    }
    const top = Object.entries(now).sort((a, b) => b[1] - a[1] || (a[0] === s.list[0].party ? -1 : 1))[0];
    return { leader: top ? top[0] : s.list[0].party, opacity: progressOpacity(s) };
  }

  // 底色：預測頁只有填了預測的地方上色，其餘白底；歷史頁看最近一次縣市長選舉；開票頁看開票資料
  function countyFill(c) {
    if (liveMode()) return liveCountyFill(c);
    if (forecastMode()) return c.mayor.basis === "prediction" ? { leader: c.mayor.leader, margin: c.mayor.margin } : null;
    const h = c.mayorHistory[c.mayorHistory.length - 1];
    return { leader: h.results[0].party, margin: h.results[0].share - (h.results[1] ? h.results[1].share : 0) };
  }
  function districtFill(d) {
    if (liveMode()) return liveDistrictFill(d);
    if (forecastMode()) return d.mayorForecast ? { leader: d.mayorForecast.leader, margin: d.mayorForecast.margin } : null;
    return districtMayor(d);
  }
  function applyFill(sel, fillOf, ms) {
    sel.classed("is-blank", (x) => !fillOf(x));
    (ms ? sel.transition().duration(ms) : sel).attr("fill", (x) => { const f = fillOf(x); return f ? party(f.leader).color : BLANK; })
      .attr("fill-opacity", (x) => { const f = fillOf(x); return f ? (f.opacity ?? strength(f.margin)) : 1; });
  }
  const seatsOf = (c) => (forecastMode() ? c.seatPredicted || {} : c.seatForecast);
  const dotSeats = (d) => (forecastMode() && d.forecast.basis !== "prediction" ? {} : d.seatsByParty);
  const isTouch = () => window.matchMedia("(hover: none)").matches;

  // ---------- 啟動 ----------
  async function init() {
    topo = window.DISTRICTS_TOPO || (await (await fetch("data/districts.topo.json")).json());
    projection = d3.geoIdentity().fitExtent([[16, 16], [W - 16, H - 16]], topojson.feature(topo, topo.objects.counties));
    path = d3.geoPath(projection);
    countyFeatures = topojson.feature(topo, topo.objects.counties).features;
    const nb = topojson.neighbors(topo.objects.counties.geometries);
    countyFeatures.forEach((f, i) => (state.neighbors[f.properties.COUNTYCODE] = nb[i].map((j) => countyFeatures[j].properties.COUNTYCODE)));
    topojson.feature(topo, topo.objects.districts).features.forEach((f) => {
      const g = f.geometry;
      districtGeo[f.properties.id] = g.type === "Polygon" ? { type: "MultiPolygon", coordinates: [g.coordinates] } : g;
    });

    const [meta, counties] = await Promise.all([API.getMeta(), API.getCounties()]);
    state.meta = meta;
    state.counties = counties;
    counties.forEach((c) => (state.byId[c.id] = c));
    updateSyncLabel();
    setInterval(updateSyncLabel, 15000);
    document.getElementById("mockflag").hidden = !!meta.hasPredictions;
    document.querySelectorAll("#modeseg [data-mode]").forEach((b) => b.addEventListener("click", () => setMode(b.dataset.mode)));

    drawCounties();
    gComp.append("path").attr("class", "comp").attr("d", path(topojson.mesh(topo, topo.objects.compBorders)));
    renderNationPanel();

    const fromHash = countyFromHash();
    if (fromHash) openCounty(fromHash, false); else setCrumb();
    window.addEventListener("hashchange", () => {
      const c = countyFromHash();
      if (c && c !== state.view) openCounty(c, true);
      if (!c && state.view) closeCounty();
    });
    document.addEventListener("keydown", (e) => {
      if (e.key !== "Escape") return;
      if (!tip.hidden && state.pinned) hideTip(); else { hideTip(); if (state.view) closeCounty(); }
    });
    svg.on("click", (e) => { if (e.target === svg.node()) hideTip(); });
    Live.start(onLiveFrame).catch((err) => console.error(err));
  }

  // 新的開票資料：第一次收到時打開「開票」分頁並切過去，之後只更新顏色、圓點與側欄
  // 標題列右側：有開票資料時顯示「資料同步」時間（開票資料最後寫入的時間，台灣時間）與距今幾分鐘
  function updateSyncLabel() {
    const el = document.getElementById("updated");
    const t = state.live && state.live.updatedAt ? new Date(state.live.updatedAt) : null;
    document.getElementById("livesrc").hidden = !(t && !isNaN(t) && state.live.source !== "simulation");
    if (!t || isNaN(t)) { el.textContent = `資料更新 ${state.meta.updatedAt}`; el.className = ""; el.title = ""; return; }
    const hms = state.live.updatedAt.slice(11, 19);
    const mins = Math.max(0, Math.floor((Date.now() - t) / 60000));
    el.className = "sync" + (mins >= 5 ? " is-stale" : "");
    el.title = "開票資料最後一次從中選會同步的時間（台灣時間）；網頁每分鐘自動檢查一次";
    el.innerHTML = `<i class="livedot" aria-hidden="true"></i>資料同步 <b class="num">${hms}</b>${mins < 1 ? "（剛剛）" : `（${mins} 分鐘前）`}${state.live.source === "simulation" ? "・模擬" : ""}`;
  }

  async function onLiveFrame(frame) {
    state.live = frame;
    state.liveCache = {};
    updateSyncLabel();
    if (!state.liveReady) {
      // 議員席次總表需要每個縣市的選區與候選人
      await Promise.all(state.counties.map(async (c) => (state.detail[c.id] ||= await API.getCounty(c.id))));
      state.liveReady = true;
      document.querySelector('#modeseg [data-mode="live"]').hidden = false;
      setMode("live");
      return;
    }
    if (!liveMode()) return;
    applyFill(gCounties.selectAll("path"), (d) => countyFill(state.byId[d.properties.COUNTYCODE]), 600);
    applyFill(gDistricts.selectAll("path"), (s) => districtFill(s.d), 600);
    refreshDots();
    const top = panel.scrollTop;
    if (state.view) renderCountyPanel(state.detail[state.view]); else renderNationPanel();
    panel.scrollTop = top;
  }

  function countyFromHash() {
    const m = location.hash.match(/^#county-([A-Z])$/);
    if (!m) return null;
    const f = countyFeatures.find((f) => f.properties.COUNTYID === m[1]);
    return f ? f.properties.COUNTYCODE : null;
  }

  // ---------- 全臺縣市 ----------
  function drawCounties() {
    gCounties.selectAll("path")
      .data(countyFeatures, (d) => d.properties.COUNTYCODE)
      .join("path")
      .attr("class", "region county")
      .attr("d", path)
      .attr("tabindex", 0)
      .attr("role", "button")
      .attr("aria-label", (d) => `${state.byId[d.properties.COUNTYCODE].name}，點擊查看議員選區`)
      .call((sel) => applyFill(sel, (d) => countyFill(state.byId[d.properties.COUNTYCODE])))
      .on("mouseenter focus", function (e, d) {
        const code = d.properties.COUNTYCODE;
        if (state.view === code) return;
        d3.select(this).raise().classed("is-hover", true);
        if (state.view) {  // 縣市層：旁邊的縣市可點擊切換
          const show = () => showTip(switchTip(state.byId[code]), e, false, true);
          if (!isTouch() && !requestUnpin(show)) show();
          return;
        }
        highlightRow(code, true);
        if (isTouch() || state.pinned === code) return;
        const show = () => showTip(countyTip(state.byId[code]), e);
        if (!requestUnpin(show)) show();
      })
      .on("mousemove", (e) => { if (!isTouch()) moveTip(e); })
      .on("mouseleave blur", function (e, d) {
        clearTimeout(unpinTimer);
        d3.select(this).classed("is-hover", false);
        highlightRow(d.properties.COUNTYCODE, false);
        if (!state.pinned) hideTip();
      })
      .on("click", (e, d) => { if (state.view !== d.properties.COUNTYCODE) go(d.properties.COUNTYCODE); })
      .on("keydown", (e, d) => { if (e.key === "Enter" && state.view !== d.properties.COUNTYCODE) go(d.properties.COUNTYCODE); });
  }

  function setMode(mode) {
    state.mode = mode;
    document.querySelectorAll("#modeseg [data-mode]").forEach((b) => b.setAttribute("aria-checked", String(b.dataset.mode === mode)));
    document.getElementById("mockflag").hidden = mode !== "forecast" || !!state.meta.hasPredictions;
    hideTip();
    applyFill(gCounties.selectAll("path"), (d) => countyFill(state.byId[d.properties.COUNTYCODE]), 300);
    applyFill(gDistricts.selectAll("path"), (s) => districtFill(s.d), 300);
    if (state.view) {
      const c = state.detail[state.view];
      renderCountyPanel(c);
      drawDots(c.districts.filter((d) => districtGeo[d.id]).map((d) => ({ d, geo: districtGeo[d.id] })), state.transform);
    } else renderNationPanel();
  }

  function go(name) {
    const f = countyFeatures.find((f) => f.properties.COUNTYCODE === name);
    location.hash = `county-${f.properties.COUNTYID}`;
  }

  // ---------- 縣市 → 議員選區 ----------
  async function openCounty(name, animate = true) {
    hideTip();
    state.view = name;
    const detail = state.detail[name] || (state.detail[name] = await API.getCounty(name));
    if (state.view !== name) return;

    const feature = countyFeatures.find((f) => f.properties.COUNTYCODE === name);
    const [[x0, y0], [x1, y1]] = path.bounds(feature);
    const pad = 0.86;
    const k = Math.min(pad * W / (x1 - x0), pad * H / (y1 - y0), 60);
    const t = { k, x: W / 2 - k * (x0 + x1) / 2, y: H / 2 - k * (y0 + y1) / 2 };

    svg.classed("is-zoomed", true);
    gCounties.selectAll("path").classed("is-hover", false)
      .classed("is-current", (d) => d.properties.COUNTYCODE === name)
      .classed("is-neighbor", (d) => state.neighbors[name].includes(d.properties.COUNTYCODE))
      .attr("aria-label", (d) => `${state.byId[d.properties.COUNTYCODE].name}，點擊切換`);
    gDots.selectAll("*").remove();

    const shapes = detail.districts.filter((d) => districtGeo[d.id]).map((d) => ({ d, geo: districtGeo[d.id] }));

    gDistricts.selectAll("path").remove();
    gDistricts.selectAll("path")
      .data(shapes)
      .join("path")
      .attr("class", "region district")
      .attr("d", (s) => path(s.geo))
      .attr("tabindex", 0)
      .attr("aria-label", (s) => `${s.d.name}，應選 ${s.d.seats} 席`)
      .call((sel) => applyFill(sel, (s) => districtFill(s.d)))
      .style("opacity", 0)
      .on("mouseenter focus", function (e, s) {
        d3.select(this).raise().classed("is-hover", true);
        highlightRow(s.d.id, true);
        liftDots(s.d.id, true);
        if (isTouch() || state.pinned === s.d.id) return;
        // 已有常駐明細時，滑到別的選區稍停才恢復 hover，避免移向明細框途中經過其他選區就被換掉
        if (!requestUnpin(() => showTip(districtTip(s.d, detail), e))) showTip(districtTip(s.d, detail), e);
      })
      .on("mousemove", (e) => { lastMouse = e; if (!isTouch()) moveTip(e); })
      .on("mouseleave blur", function (e, s) {
        clearTimeout(unpinTimer);
        d3.select(this).classed("is-hover", false);
        highlightRow(s.d.id, false);
        liftDots(s.d.id, false);
        if (!isTouch() && !state.pinned) hideTip();
      })
      .on("click", (e, s) => {
        if (isTouch()) { showTip(districtTip(s.d, detail), e, true); return; }
        if (state.pinned === s.d.id) { hideTip(); showTip(districtTip(s.d, detail), e); return; }  // 再點一次取消常駐
        if (tip.hidden) showTip(districtTip(s.d, detail), e);
        pinTip(s.d.id);
      });

    renderCountyPanel(detail);
    setCrumb(detail);

    zoomTo(t, animate ? 750 : 0, () => {
      if (state.view !== name) return;
      gDistricts.selectAll("path").transition().duration(animate ? 280 : 0).style("opacity", 1);
      drawDots(shapes, t);
    });
  }

  function closeCounty() {
    state.view = null;
    hideTip();
    gDots.selectAll("*").remove();
    gDistricts.selectAll("path").transition().duration(200).style("opacity", 0).remove();
    svg.classed("is-zoomed", false);
    gCounties.selectAll("path").classed("is-current", false).classed("is-neighbor", false)
      .attr("aria-label", (d) => `${state.byId[d.properties.COUNTYCODE].name}，點擊查看議員選區`);
    zoomTo({ k: 1, x: 0, y: 0 }, 650);
    renderNationPanel();
    setCrumb();
    if (location.hash) history.pushState("", document.title, location.pathname + location.search);
  }

  // 滑鼠滾輪縮放、拖曳平移（兩層都可用）；觸控裝置維持原本的頁面捲動
  const zoom = d3.zoom()
    .filter((e) => (e.type === "wheel" || e.type === "mousedown") && !e.button)
    .scaleExtent([1, 24])
    .on("zoom", (e) => {
      const t = e.transform;
      state.transform = { k: t.k, x: t.x, y: t.y };
      gView.attr("transform", t);
      svg.style("--lift", `${3.5 / t.k}px`).style("--stroke", `${1 / t.k}`);
      positionDots(state.transform);
      if (e.sourceEvent && !tip.hidden && !state.pinned) hideTip();
    });
  svg.call(zoom).on("dblclick.zoom", null);

  function zoomTo(t, ms, cb) {
    // 縣市層可縮小到基準的 0.6 倍、放大到 10 倍；全臺層 1–24 倍
    zoom.scaleExtent(state.view ? [t.k * 0.6, t.k * 10] : [1, 24]);
    const target = d3.zoomIdentity.translate(t.x, t.y).scale(t.k);
    if (!ms) { svg.interrupt().call(zoom.transform, target); if (cb) cb(); return; }
    let done = false;
    const finish = () => { if (!done && cb) { done = true; cb(); } };
    svg.transition().duration(ms).ease(d3.easeCubicInOut).call(zoom.transform, target)
      .on("end", finish).on("interrupt", finish);
  }

  // ---------- 應選席次圓點 ----------
  function interiorPoint(geo) {
    // 取面積最大的多邊形，以格點近似「離邊界最遠」的內部點
    let best = null, bestArea = -1;
    for (const poly of geo.coordinates) {
      const ring = poly[0].map((p) => projection(p));
      const a = Math.abs(d3.polygonArea(ring));
      if (a > bestArea) { bestArea = a; best = ring; }
    }
    const [x0, x1] = d3.extent(best, (p) => p[0]);
    const [y0, y1] = d3.extent(best, (p) => p[1]);
    let pt = d3.polygonCentroid(best), score = -1;
    const N = 24;
    for (let i = 1; i < N; i++) for (let j = 1; j < N; j++) {
      const p = [x0 + (x1 - x0) * i / N, y0 + (y1 - y0) * j / N];
      if (!d3.polygonContains(best, p)) continue;
      let m = Infinity;
      for (let q = 0; q < best.length; q += 2) m = Math.min(m, (best[q][0] - p[0]) ** 2 + (best[q][1] - p[1]) ** 2);
      if (m > score) { score = m; pt = p; }
    }
    return pt;
  }

  function drawDots(shapes, t) {
    gDots.selectAll("*").remove();
    dotNodes = [];
    const r = 5.5, gap = 3.5, step = r * 2 + gap;
    // 每個選區一組圓點，放在選區內部；市區選區很小時用碰撞力把圓點組推開並拉一條引線
    const nodes = shapes.map(({ d, geo }) => {
      const [px, py] = interiorPoint(geo);
      const cols = Math.min(d.seats, Math.ceil(Math.sqrt(d.seats * 1.8)));
      const rows = Math.ceil(d.seats / cols);
      const ax = px * t.k + t.x, ay = py * t.k + t.y;
      return { d, cols, rows, ax, ay, x: ax, y: ay, rad: Math.hypot(cols * step, rows * step) / 2 + 2 };
    });
    const sim = d3.forceSimulation(nodes)
      .force("x", d3.forceX((n) => n.ax).strength(0.3))
      .force("y", d3.forceY((n) => n.ay).strength(0.3))
      .force("collide", d3.forceCollide((n) => n.rad).iterations(3))
      .stop();
    for (let i = 0; i < 220; i++) sim.tick();
    nodes.forEach((n) => { n.x = Math.max(n.rad, Math.min(W - n.rad, n.x)); n.y = Math.max(n.rad, Math.min(H - n.rad, n.y)); });
    // 換回地圖座標，縮放時圓點大小不變、位置跟著地圖走
    nodes.forEach((n) => {
      n.mx = (n.x - t.x) / t.k; n.my = (n.y - t.y) / t.k;
      n.amx = (n.ax - t.x) / t.k; n.amy = (n.ay - t.y) / t.k;
      if (Math.hypot(n.x - n.ax, n.y - n.ay) > n.rad * 0.6) {
        n.line = gDots.append("line").attr("class", "seat-leader").attr("data-id", n.d.id);
        n.anchor = gDots.append("circle").attr("class", "seat-anchor").attr("r", 2);
      }
    });
    dotNodes = nodes;
    nodes.forEach(({ d, cols, rows }) => {
      const g = gDots.append("g").attr("class", "seat-group").attr("data-id", d.id);
      nodes.find((n) => n.d === d).g = g;
      g.append("rect").attr("class", "seat-plate")
        .attr("x", -cols * step / 2 - 3).attr("y", -rows * step / 2 - 3)
        .attr("width", cols * step + 6).attr("height", rows * step + 6).attr("rx", r + 3);
      for (let i = 0; i < d.seats; i++) {
        const row = Math.floor(i / cols);
        const inRow = row === rows - 1 ? d.seats - row * cols : cols;
        const col = i - row * cols;
        g.append("circle").attr("class", "seat")
          .attr("r", r)
          .attr("cx", (col - (inRow - 1) / 2) * step)
          .attr("cy", (row - (rows - 1) / 2) * step);
      }
    });
    refreshDots();
    positionDots(state.transform);
    gDots.style("opacity", 0).transition().duration(250).style("opacity", 1);
  }

  let dotNodes = [];
  function positionDots(t) {
    dotNodes.forEach((n) => {
      const x = n.mx * t.k + t.x, y = n.my * t.k + t.y, ax = n.amx * t.k + t.x, ay = n.amy * t.k + t.y;
      if (n.g) n.g.attr("transform", `translate(${x},${y})`);
      if (n.line) n.line.attr("x1", ax).attr("y1", ay).attr("x2", x).attr("y2", y);
      if (n.anchor) n.anchor.attr("cx", ax).attr("cy", ay);
    });
  }

  function liftDots(id, on) { gDots.selectAll(`.seat-group[data-id="${id}"]`).classed("is-hover", on); }

  // 每個席次圓點代表的政黨：開票中依序放已當選（實心）、領先中（淡色虛線）；其他模式依預測或基準
  const PARTY_ORDER = ["DPP", "NPP", "TPP", "IND", "KMT"];
  function seatList(d) {
    if (!liveMode()) return Object.keys(state.meta.parties).flatMap((k) => Array(dotSeats(d)[k] || 0).fill({ party: k }));
    const s = liveDistrict(d, countyOfDistrict(d));
    if (!s) return [];
    return [...PARTY_ORDER.flatMap((k) => Array(s.electedSeats[k] || 0).fill({ party: k, kind: "won" })),
      ...PARTY_ORDER.flatMap((k) => Array(s.leadSeats[k] || 0).fill({ party: k, kind: "lead" }))];
  }
  function refreshDots() {
    const live = liveMode();
    dotNodes.forEach((n) => {
      const list = seatList(n.d);
      n.g.selectAll("circle.seat").each(function (_, i) {
        const x = list[i], color = x ? party(x.party).color : "";
        this.dataset.color = color;
        d3.select(this).classed("is-lead", live && !!x && x.kind === "lead")
          .style("fill", (live || state.fillDots) && x ? color : null);
      });
    });
  }

  function setFillDots(on) {
    state.fillDots = on;
    gDots.selectAll("circle.seat").style("fill", function () { return on && this.dataset.color ? this.dataset.color : null; });
  }

  // ---------- 對話框 ----------
  let lastMouse = null;
  function showTip(html, e, sheet, small) {
    clearTimeout(unpinTimer);
    state.pinned = null;
    tip.classList.remove("is-pinned");
    tip.innerHTML = html;
    tip.scrollTop = 0;
    tip.hidden = false;
    tip.classList.toggle("is-sheet", !!sheet);
    tip.classList.toggle("is-small", !!small);
    if (!sheet) moveTip(e);
    else tip.style.left = tip.style.top = "";
  }
  // 明細常駐：對話框停在原位，可捲動、可 hover 圖表
  function pinTip(id) {
    state.pinned = id;
    tip.classList.add("is-pinned");
  }
  // 常駐中移到別處：稍停 260ms 才換回 hover；回傳是否已排程
  function requestUnpin(then) {
    if (!state.pinned) return false;
    clearTimeout(unpinTimer);
    unpinTimer = setTimeout(() => {
      state.pinned = null;
      tip.classList.remove("is-pinned");
      if (then) then(); else tip.hidden = true;
      if (lastMouse) moveTip(lastMouse);
    }, 260);
    return true;
  }
  function moveTip(e) {
    if (e) lastMouse = e;
    if (tip.hidden || tip.classList.contains("is-sheet") || tip.classList.contains("is-pinned")) return;
    const pad = 14, w = tip.offsetWidth, h = tip.offsetHeight;
    let x = e.clientX + 18, y = e.clientY + 18;
    if (x + w + pad > window.innerWidth) x = e.clientX - w - 18;
    if (y + h + pad > window.innerHeight) y = Math.max(pad, window.innerHeight - h - pad);
    tip.style.left = `${Math.max(pad, x)}px`;
    tip.style.top = `${y}px`;
  }
  function hideTip() {
    clearTimeout(unpinTimer);
    state.pinned = null;
    tip.classList.remove("is-pinned");
    tip.hidden = true;
    miniTip.hidden = true;
  }
  tip.addEventListener("mouseenter", () => clearTimeout(unpinTimer));

  // 對話框內的小提示（圓餅圖、歷次縣市長）
  const miniTip = document.createElement("div");
  miniTip.className = "minitip";
  miniTip.hidden = true;
  document.body.appendChild(miniTip);
  tip.addEventListener("pointerover", (e) => {
    const el = e.target.closest("[data-mt]");
    tip.querySelectorAll(".is-on").forEach((x) => x.classList.remove("is-on"));
    if (!el) { miniTip.hidden = true; return; }
    miniTip.innerHTML = el.dataset.mt;
    miniTip.hidden = false;
    if (el.dataset.key) tip.querySelectorAll(`[data-key="${el.dataset.key}"]`).forEach((x) => x.classList.add("is-on"));
    placeMini(e);
  });
  tip.addEventListener("pointermove", (e) => { if (!miniTip.hidden) placeMini(e); });
  tip.addEventListener("pointerleave", () => {
    miniTip.hidden = true;
    tip.querySelectorAll(".is-on").forEach((x) => x.classList.remove("is-on"));
  });
  function placeMini(e) {
    const w = miniTip.offsetWidth, h = miniTip.offsetHeight;
    let x = e.clientX + 14, y = e.clientY - h - 10;
    if (x + w > window.innerWidth - 8) x = e.clientX - w - 14;
    if (y < 8) y = e.clientY + 16;
    miniTip.style.left = `${x}px`;
    miniTip.style.top = `${y}px`;
  }
  tip.addEventListener("click", (e) => {
    if (e.target.closest("[data-close]")) hideTip();
    const g = e.target.closest("[data-go]");
    if (g) { hideTip(); go(g.dataset.go); }
  });

  // 候選人號次（2026-10 抽籤）；尚無號次時不顯示
  function ballot(c) { return c.number ? `<span class="ballot num" title="號次 ${c.number}">${c.number}</span>` : ""; }

  function partyDot(k) { return `<i class="pdot" style="background:${party(k).color}"></i>`; }

  // 選區底色：該區最近一次縣市長選舉的領先者與領先幅度
  function districtMayor(d) {
    const h = d.mayorHistory && d.mayorHistory[d.mayorHistory.length - 1];
    if (!h || h.results.length < 1) return { leader: d.forecast.leader, margin: d.forecast.margin };
    return { leader: h.results[0].party, margin: h.results[0].share - (h.results[1] ? h.results[1].share : 0) };
  }

  function countyTip(c) {
    const m = c.mayor;
    return `
      <button class="tip-close" type="button" data-close aria-label="關閉">×</button>
      <header class="tip-head"><h3>${esc(c.name)}</h3><span class="tip-sub">2026 縣市長 · ${m.candidates.length} 位候選人</span></header>
      ${liveMode() ? liveMayorBlock(c) : mayorList(m)}
      <p class="tip-pin"><span class="tip-pin-off">點右側清單可固定明細</span><span class="tip-pin-on">明細已固定，滑到地圖縣市或按 × 關閉</span></p>
      <section>
        <h4>歷次縣市長選舉 <span class="h4-note">中選會開票結果</span></h4>
        ${histTable(c.mayorHistory)}
      </section>
      <section>
        <h4>議員${seatLabel(c)}</h4>
        ${liveMode() && state.live ? liveHemicycle(c) : hemicycle(seatsOf(c), c.totalSeats)}
        <p class="tip-foot">議員應選 ${c.totalSeats} 席 · ${c.candidateCount} 位候選人</p>
      </section>
      <p class="tip-hint"><span class="tip-pin-off">點擊地圖查看議員選區</span><button type="button" class="tip-go tip-pin-on" data-go="${esc(c.id)}">查看議員選區 →</button></p>`;
  }

  function histTable(hist) {
    return `<table class="hist"><thead><tr><th>年</th><th class="num" style="text-align:right">投票率</th><th colspan="2"></th></tr></thead><tbody>${hist.map((h) => `
          <tr data-mt="${esc(histMini(h))}"><th class="num">${h.year}</th>
            <td class="num turnout">${h.turnout != null ? h.turnout.toFixed(1) + "%" : "—"}</td>
            <td><div class="stack thin">${h.results.map((r) => `<span style="flex:${r.share};background:${party(r.party).color}"></span>`).join("")}</div></td>
            <td class="hist-win">${partyDot(h.results[0].party)}${esc(h.results[0].name)} <span class="num">${h.results[0].share.toFixed(1)}%</span></td></tr>`).join("")}
        </tbody></table>`;
  }

  // 半圓議席圖：依席次基準（或預測）上色，滑過顯示政黨席次
  // lead：開票中「領先」的席次，畫成淡色接在同黨當選席次後面
  function hemicycle(sf, total, lead = null) {
    const ld = lead || {};
    const keys = ["DPP", "NPP", "TPP", "IND", "KMT"].filter((k) => sf[k] || ld[k]);
    const seats = keys.flatMap((k) => [...Array(sf[k] || 0).fill(k), ...Array(ld[k] || 0).fill("~" + k)]);
    while (seats.length < total) seats.push(null);
    const rows = total <= 12 ? 2 : total <= 30 ? 3 : total <= 48 ? 4 : 5;
    const R = 92, r0 = R * 0.42, W2 = R * 2 + 12;
    const radii = d3.range(rows).map((i) => r0 + (R - r0) * (rows === 1 ? 1 : i / (rows - 1)));
    const sum = d3.sum(radii);
    const counts = radii.map((rr) => Math.round(total * rr / sum));
    counts[rows - 1] += total - d3.sum(counts);
    const pos = [];
    radii.forEach((rr, i) => {
      const n = counts[i];
      for (let j = 0; j < n; j++) {
        const a = Math.PI - (n === 1 ? Math.PI / 2 : (j / (n - 1)) * Math.PI);
        pos.push({ a, x: rr * Math.cos(a), y: -rr * Math.sin(a) });
      }
    });
    pos.sort((p, q) => q.a - p.a);  // 由左到右分配，同黨聚在一起
    const gapMin = Math.min(...radii.map((rr, i) => (Math.PI * rr) / Math.max(1, counts[i] - 1)), (R - r0) / Math.max(1, rows - 1));
    const dr = Math.max(2.2, Math.min(7, gapMin * 0.42));
    const pk = (k) => (k && k[0] === "~" ? k.slice(1) : k);
    const cnt = (k) => (lead ? `當選 <span class="num">${sf[k] || 0}</span>・領先 <span class="num">${ld[k] || 0}</span> 席` : `<span class="num">${sf[k]}</span> 席`);
    const mini = (k) => esc(k ? `${partyDot(pk(k))}<b>${esc(party(pk(k)).name)}</b>　${cnt(pk(k))}` : `${lead ? "未開出" : "未分配"} <span class="num">${total - d3.sum(keys, (x) => (sf[x] || 0) + (ld[x] || 0))}</span> 席`);
    return `<div class="hemi-wrap"><svg class="hemi" viewBox="${-W2 / 2} ${-R - dr - 2} ${W2} ${R + 2 * dr + 6}" role="img" aria-label="議席圖 ${esc(seatSummary(sf))}">
      ${pos.map((p, i) => `<circle cx="${p.x.toFixed(1)}" cy="${p.y.toFixed(1)}" r="${dr.toFixed(1)}" fill="${seats[i] ? party(pk(seats[i])).color : "none"}" class="${seats[i] ? (seats[i][0] === "~" ? "lead" : "") : "empty"}" data-key="${pk(seats[i]) || "none"}" data-mt="${mini(seats[i])}"></circle>`).join("")}
      <text x="0" y="-4" text-anchor="middle" class="hemi-total">${total}</text>
    </svg>
    <p class="hemi-legend">${keys.map((k) => `<span data-key="${k}" data-mt="${mini(k)}">${partyDot(k)}${party(k).short} <b class="num">${sf[k] || 0}</b>${lead && ld[k] ? `<small class="num">+${ld[k]}</small>` : ""}</span>`).join("")}</p></div>`;
  }

  function switchTip(c) {
    return `<header class="tip-head"><h3>${esc(c.name)}</h3><span class="tip-sub">議員應選 ${c.totalSeats} 席</span></header>
      <p class="tip-hint">點擊切換到${esc(c.name)}</p>`;
  }

  function districtTip(d, county) {
    const where = d.hasGeometry ? placeText(d) : (d.scope ? `${d.scope}之原住民選民` : "全縣市原住民選民") + "（無地理範圍）";
    const pred = d.forecast.basis === "prediction";
    const maxShare = Math.max(...d.candidates.map((c) => c.share || 0));
    const shares = sortedEntries(d.forecast.partyShares);
    return `
      <button class="tip-close" type="button" data-close aria-label="關閉">×</button>
      <header class="tip-head">
        <h3>${esc(county.name)} ${esc(d.name)}</h3>
        <span class="tip-sub">${esc(where)} · 應選 <b>${d.seats}</b> 席</span>
      </header>
      <p class="tip-pin"><span class="tip-pin-off">點擊選區可固定明細</span><span class="tip-pin-on">明細已固定，滑到其他選區或按 × 關閉</span></p>
      ${liveMode() ? `<section><h4>開票中 <span class="h4-note">應選 ${d.seats} 席</span></h4>${liveDistrictBlock(d)}</section>` : ""}
      <section>
        <h4>現任議員 <span class="h4-note">2022 年得票，含落選前 2 名</span></h4>
        ${peopleList(d.result2022 || d.incumbents)}
        ${d.incumbentsNote ? `<p class="tip-note">${esc(d.incumbentsNote)}</p>` : ""}
      </section>
      <section>
        <h4>2026 候選人 <span class="h4-note">${d.candidates.length} 人爭取 ${d.seats} 席${pred ? "　✓ 我的預測當選" : ""}</span></h4>
        ${pred
          ? `<ol class="bars">${d.candidates.map((c) => barRow(`${c.elected ? '<b class="ok">✓</b>' : '<b class="ok"></b>'}${ballot(c)}${esc(c.name)}${c.incumbent ? "<em>現任</em>" : ""}`, c.party, c.share, maxShare)).join("")}</ol>`
          : candList(d.candidates)}
      </section>
      <section>
        <h4>${pred ? "我的預測：政黨得票" : "基準：2022 議員選舉政黨得票"} <span class="h4-note">${pred ? "" : "尚未填入預測"}</span></h4>
        ${shares.length ? pieChart(shares, pred ? null : d.party2022Votes) : `<p class="tip-note">此選區 2022 年未設立，沒有基準資料</p>`}
      </section>
      ${d.mayorForecast ? `<section>
        <h4>我的預測：本區縣市長得票 <span class="h4-note">領先 ${d.mayorForecast.margin.toFixed(1)} 個百分點</span></h4>
        <ol class="bars">${d.mayorForecast.candidates.map((x) => barRow(ballot(x) + esc(x.name), x.party, x.share)).join("")}</ol>
      </section>` : ""}
      <section>
        <h4>本區歷次縣市長選舉 <span class="h4-note">中選會開票結果</span></h4>
        ${d.mayorHistory && d.mayorHistory.length ? histTable(d.mayorHistory) : `<p class="tip-note">原住民選區沒有地理範圍，無法對應各區縣市長開票結果</p>`}
      </section>`;
  }

  function peopleList(list) {
    if (!list.length) return `<p class="tip-note">無資料</p>`;
    return `<ol class="people">${list.map((p) => `
      <li class="${p.elected === false ? "lost" : ""}" title="${esc(p.partyName)}">
        <span class="who">${partyDot(p.party)}<b>${esc(p.name)}</b>${p.elected === false ? "<em>落選</em>" : ""}<small>${esc(party(p.party).short)}</small></span>
        <span class="num votes">${p.votes.toLocaleString()} 票</span>
        <span class="num">${p.share != null ? p.share.toFixed(2) + "%" : "—"}</span>
      </li>`).join("")}</ol>`;
  }

  function pieChart(shares, votes) {
    const size = 92, r = size / 2 - 3;
    const arcs = d3.pie().sort(null).value((x) => x[1])(shares);
    const arc = d3.arc().innerRadius(r * 0.5).outerRadius(r).padAngle(0.012);
    const mini = (k, v) => esc(`${partyDot(k)}<b>${esc(party(k).name)}</b><br>得票率 <span class="num">${v.toFixed(2)}%</span>`
      + (votes && votes[k] != null ? `<br>得票數 <span class="num">${votes[k].toLocaleString()}</span>` : ""));
    return `<div class="pie-wrap">
      <svg class="pie" width="${size}" height="${size}" viewBox="${-size / 2} ${-size / 2} ${size} ${size}" role="img" aria-label="政黨得票圓餅圖">
        ${arcs.map((a) => `<path d="${arc(a)}" fill="${party(a.data[0]).color}" data-key="${a.data[0]}" data-mt="${mini(a.data[0], a.data[1])}"></path>`).join("")}
      </svg>
      <ul class="pie-legend">${shares.map(([k, v]) => `<li data-key="${k}" data-mt="${mini(k, v)}"><span>${partyDot(k)}${party(k).short}</span>
        <span class="num">${v.toFixed(1)}%</span><span class="num votes">${votes && votes[k] != null ? votes[k].toLocaleString() + " 票" : ""}</span></li>`).join("")}</ul>
    </div>`;
  }

  function histMini(h) {
    return `<b>${h.year} 縣市長</b>${h.turnout != null ? `　投票率 ${h.turnout.toFixed(2)}%` : ""}`
      + `<table>${h.results.map((r) => `<tr><td>${partyDot(r.party)}${esc(r.name)}</td><td class="num">${r.share.toFixed(2)}%</td><td class="num">${r.votes.toLocaleString()} 票</td></tr>`).join("")}</table>`;
  }

  function sortedEntries(o) { return Object.entries(o || {}).sort((a, b) => b[1] - a[1]); }

  function candList(list) {
    return `<ul class="cands">${list.map((c) => `<li title="${esc(c.partyName)}${c.number ? ` · ${c.number} 號` : ""}">${ballot(c)}${partyDot(c.party)}${esc(c.name)}${c.incumbent ? "<em>現任</em>" : ""}</li>`).join("")}</ul>`;
  }

  function mayorList(m) {
    const fmt = (n) => n.toLocaleString("zh-TW");
    const hasVotes = m.voted != null;
    const v = (n) => (hasVotes ? n ?? null : undefined);
    const other = m.otherShare != null ? barRow("其他候選人", "IND", m.otherShare, 100, v(m.otherVotes)) : "";
    const turnout = m.turnout != null
      ? `<p class="tip-foot">預測投票率 ${m.turnout.toFixed(1)}%${m.electors ? `，選舉人約 ${fmt(m.electors)}、投票約 ${fmt(m.voted)} 人（選舉人為 2026 估計值）` : ""}</p>` : "";
    return m.basis === "prediction"
      ? `<ol class="bars${hasVotes ? " with-votes" : ""}">${m.candidates.filter((x) => x.share != null || m.otherShare == null).map((x) => barRow(ballot(x) + esc(x.name) + (x.incumbent ? "<em>現任</em>" : ""), x.party, x.share ?? 0, 100, v(x.votes))).join("")}${other}</ol>${turnout}`
      : `<ul class="cands mayor">${m.candidates.map((x) => `<li>${ballot(x)}${partyDot(x.party)}${esc(x.name)}<small>${esc(x.partyName)}</small>${x.incumbent ? "<em>現任</em>" : ""}</li>`).join("")}</ul>`;
  }

  // 開票模式：縣市議席圖改用開票結果（實心當選、淡色領先）
  function liveHemicycle(c) {
    const t = councilTally([c]);
    return hemicycle(t.won, c.totalSeats, t.lead) + `<p class="tip-note">實心＝當選，淡色＝目前領先，數字後的 +n 為領先席次</p>`;
  }

  function seatLabel(c) {
    if (liveMode() && state.live) return "席次（開票結果）";
    return forecastMode() ? "席次預測" : "席次基準（依 2022 政黨得票推估）";
  }

  function placeText(d) {
    const v = d.villages && d.villages.length;
    return d.towns.map((t) => (v ? `${t}（部分，${v} 里）` : t)).join("、");
  }

  function lastMayor(hist) {
    const h = hist && hist[hist.length - 1];
    if (!h) return "";
    return `<p class="tip-foot">${h.year} 實際：${h.results.slice(0, 2).map((r) =>
      `${partyDot(r.party)}${esc(r.name)} <span class="num">${r.share.toFixed(1)}%</span>`).join("　")}</p>`;
  }

  function barRow(label, p, share, max = 100, votes) {
    return `<li><span class="bar-label">${label}</span>
      <span class="bar-track"><span class="bar-fill" style="width:${(share / max) * 100}%;background:${party(p).color}"></span></span>
      <span class="num">${share.toFixed(1)}%</span>${votes !== undefined ? `<span class="num pred-votes">${votes != null ? votes.toLocaleString("zh-TW") + " 票" : ""}</span>` : ""}</li>`;
  }

  function seatSummary(sf) {
    return Object.keys(state.meta.parties).filter((k) => sf[k])
      .map((k) => `${party(k).short} ${sf[k]}`).join("、");
  }


  // ---------- 開票：共用小元件 ----------
  const signed = (x, digits = 1) => `${x >= 0 ? "+" : "−"}${Math.abs(x).toFixed(digits)}`;
  const liveClock = () => (state.live && state.live.updatedAt ? state.live.updatedAt.slice(11, 16) : "");
  function progressBar(s, unitLabel = "所") {
    const pct = s.progress * 100;
    return `<div class="prog" role="progressbar" aria-valuenow="${pct.toFixed(0)}" aria-valuemin="0" aria-valuemax="100"><span style="width:${pct}%"></span></div>
      <p class="prog-note"><span class="num">${s.reported.toLocaleString()} / ${s.stations.toLocaleString()}</span> ${unitLabel}已開（<span class="num">${pct.toFixed(1)}%</span>）${liveClock() ? ` · 資料同步 <span class="num">${liveClock()}</span>` : ""}</p>`;
  }
  // 開票長條：實心為目前得票率，細線為我的預測得票率
  function liveBarRow(c, max, predShare, tag = "") {
    return `<li><span class="bar-label">${c.elected ? '<b class="ok">✓</b>' : tag ? '<b class="ok lead" title="領先">○</b>' : '<b class="ok"></b>'}${ballot(c)}${esc(c.name)}</span>
      <span class="bar-track"><span class="bar-fill" style="width:${(c.share / max) * 100}%;background:${party(c.party).color}"></span>${predShare != null ? `<i class="pred-tick" style="left:${Math.min(predShare / max, 1) * 100}%" title="我的預測 ${predShare.toFixed(1)}%"></i>` : ""}</span>
      <span class="num">${c.share.toFixed(1)}%</span><span class="num pred-votes">${c.votes.toLocaleString("zh-TW")} 票</span></li>`;
  }
  function liveMayorBlock(c) {
    const s = liveMayor(c);
    if (!s || !s.total) return `<p class="tip-note">尚未開出票數</p>${s ? progressBar(s) : ""}`;
    const pred = {};
    if (c.mayor.basis === "prediction") c.mayor.candidates.forEach((x) => (pred[x.name] = x.share));
    const max = Math.max(60, ...s.list.map((x) => x.share), ...Object.values(pred).filter((v) => v != null));
    const shown = s.list.filter((x, i) => i < 3 || x.share >= 1);
    return `${progressBar(s)}
      <ol class="bars with-votes">${shown.map((x) => liveBarRow(x, max, pred[x.name])).join("")}</ol>
      ${s.list.length > shown.length ? `<p class="tip-note">另 ${s.list.length - shown.length} 位候選人得票率不到 1%</p>` : ""}
      ${s.pred ? `<p class="gapline">${s.flipped ? '<span class="flip">與預測不同</span>' : ""}我預測 ${partyDot(s.pred.party)}${esc(s.pred.name)} ${s.pred.share.toFixed(1)}%，
        目前得票率 <b class="num ${gapClass(s.shareGap)}">${signed(s.shareGap)}</b>、領先幅度 <b class="num ${gapClass(s.gap)}">${signed(s.gap)}</b> 個百分點</p>` : ""}
      <p class="tip-note">細線為我的預測得票率${s.winner ? "；✓ 為當選確定" : ""}</p>`;
  }
  function liveDistrictBlock(d) {
    const s = liveDistrict(d, countyOfDistrict(d));
    if (!s || !s.total) return `<p class="tip-note">尚未開出票數</p>`;
    const pred = d.forecast.basis === "prediction" ? Object.fromEntries(d.candidates.map((x) => [x.name, x.share])) : {};
    const max = Math.max(...s.list.map((x) => x.share), 1);
    return `${progressBar(s)}
      <ol class="bars with-votes">${s.list.map((x) => liveBarRow(x, max, pred[x.name], !x.elected && x.leading)).join("")}</ol>
      <p class="tip-note">✓ 當選（開票完畢依得票排名） · ○ 領先（目前排名在應選名額內） · 席次基準：${seatSummary(d.seatsByParty) || "—"}</p>`;
  }
  const gapClass = (g) => (Math.abs(g) < 2 ? "gap0" : Math.abs(g) < 5 ? "gap1" : "gap2");

  // 政黨記分板：當選、領先、預測
  function scoreBoard(rows, totalLabel) {
    const keys = PARTY_ORDER.filter((k) => rows.won[k] || rows.lead[k] || rows.pred[k]);
    const sum = (o) => keys.reduce((a, k) => a + (o[k] || 0), 0);
    const total = rows.total;
    const seg = (o, cls) => keys.map((k) => (o[k] ? `<span class="${cls}" style="flex:${o[k]};background:${party(k).color}" title="${party(k).short} ${o[k]}"></span>` : "")).join("");
    return `<div class="seatbar-wrap">
      <div class="seatbar-row"><span>開票</span><div class="seatbar">${seg(rows.won, "won")}${seg(rows.lead, "lead")}<span style="flex:${Math.max(0, total - sum(rows.won) - sum(rows.lead))}" class="rest"></span></div></div>
      <div class="seatbar-row"><span>預測</span><div class="seatbar">${seg(rows.pred, "won")}<span style="flex:${Math.max(0, total - sum(rows.pred))}" class="rest"></span></div></div>
      </div>
      <table class="score"><thead><tr><th>${totalLabel}</th><th>當選</th><th>領先</th><th>預測</th><th>差</th></tr></thead><tbody>
      ${keys.map((k) => { const d = (rows.won[k] || 0) + (rows.lead[k] || 0) - (rows.pred[k] || 0);
        return `<tr><th>${partyDot(k)}${party(k).short}</th><td class="num"><b>${rows.won[k] || 0}</b></td><td class="num">${rows.lead[k] || 0}</td><td class="num">${rows.pred[k] || 0}</td>
          <td class="num ${d ? (d > 0 ? "up" : "down") : ""}">${d ? (d > 0 ? "+" : "−") + Math.abs(d) : "±0"}</td></tr>`; }).join("")}
      </tbody></table>`;
  }
  function councilTally(counties) {
    const won = {}, lead = {}, pred = {};
    let total = 0;
    counties.forEach((c) => {
      const det = state.detail[c.id];
      total += c.totalSeats;
      Object.entries(c.seatForecast || {}).forEach(([k, v]) => (pred[k] = (pred[k] || 0) + v));
      if (!det) return;
      [...det.districts, ...det.indigenous].forEach((d) => {
        const s = liveDistrict(d, c.id);
        if (!s) return;
        Object.entries(s.electedSeats).forEach(([k, v]) => (won[k] = (won[k] || 0) + v));
        Object.entries(s.leadSeats).forEach(([k, v]) => (lead[k] = (lead[k] || 0) + v));
      });
    });
    return { won, lead, pred, total };
  }
  function liveColorSwitch() {
    return `<div class="subseg" role="radiogroup" aria-label="地圖著色">
      <span>地圖著色</span>
      <button type="button" role="radio" data-lc="leader" aria-checked="${state.liveColor === "leader"}">目前領先</button>
      <button type="button" role="radio" data-lc="gap" aria-checked="${state.liveColor === "gap"}">與預測差距</button></div>`;
  }
  function bindLiveColor() {
    panel.querySelectorAll("[data-lc]").forEach((b) => b.addEventListener("click", () => {
      state.liveColor = b.dataset.lc;
      applyFill(gCounties.selectAll("path"), (d) => countyFill(state.byId[d.properties.COUNTYCODE]), 300);
      applyFill(gDistricts.selectAll("path"), (x) => districtFill(x.d), 300);
      if (state.view) renderCountyPanel(state.detail[state.view]); else renderNationPanel();
    }));
  }
  function liveTag() {
    return state.live && state.live.source === "simulation" ? `<span class="mock">模擬資料</span>` : "";
  }

  // 還沒有開票資料：開票分頁照常可點，顯示等待中
  function liveWaitingHtml() {
    return `<p class="eyebrow">${esc(state.meta.election)} · 投票日 ${state.meta.voteDate.replace(/-/g, "/")}</p>
      <h2>開票尚未開始</h2>
      <p class="muted">投票時間 8:00 至 16:00，16:00 起各投開票所開始計票。這一頁每分鐘自動檢查一次，有開票資料後地圖會自動切到開票，不用重新整理。</p>
      <p class="muted">想先看開票時的樣子，可以在網址後面加 <code>?sim=1</code> 播放模擬開票。</p>`;
  }

  function liveNationPanel(sorted, groupOf) {
    if (!state.live) { panel.innerHTML = liveWaitingHtml(); return; }
    const mWon = {}, mLead = {}, mPred = {};
    sorted.forEach((c) => {
      const s = liveMayor(c);
      if (c.mayor.basis === "prediction") mPred[c.mayor.leader] = (mPred[c.mayor.leader] || 0) + 1;
      if (s && s.winner) mWon[s.winner.party] = (mWon[s.winner.party] || 0) + 1;
      else if (s && s.leader) mLead[s.leader.party] = (mLead[s.leader.party] || 0) + 1;
    });
    const council = councilTally(sorted);
    panel.innerHTML = `
      <p class="eyebrow">${esc(state.meta.election)} · 開票中${liveClock() ? ` · 資料同步 ${liveClock()}` : ""} ${liveTag()}</p>
      <h2>2026 開票結果</h2>
      <h3 class="sec">縣市長（${sorted.length} 席）</h3>
      ${scoreBoard({ won: mWon, lead: mLead, pred: mPred, total: sorted.length }, "政黨")}
      <h3 class="sec">議員（全國 ${council.total} 席）</h3>
      ${scoreBoard(council, "政黨")}
      <p class="muted">議員尚未填入預測，「預測」暫以 2022 政黨得票推估的基準席次比較。</p>
      <h3 class="sec">各縣市長：開票 vs 我的預測</h3>
      ${liveColorSwitch()}
      ${legendHtml()}
      <div class="crow-head lrow"><span></span><span>開票</span><span style="text-align:left">目前領先</span><span>得票率</span><span>與預測</span></div>
      <ul class="rows">${sorted.map((c, i) => {
        const s = liveMayor(c);
        const newGroup = i > 0 && groupOf(c.id) !== groupOf(sorted[i - 1].id);
        const pct = s ? s.progress * 100 : 0;
        const gap = s && s.gap != null && s.total
          ? (s.flipped ? `<span class="flip">翻盤</span>` : `<span class="${gapClass(s.gap)}" title="領先幅度與預測差距（百分點）">${signed(s.gap)}</span>`) : "—";
        return `
        <li class="${newGroup ? "grp" : ""}"><button type="button" class="row lrow" data-row="${esc(c.id)}">
          <span class="row-name">${esc(c.name)}</span>
          <span class="lprog" title="開票 ${pct.toFixed(1)}%"><i style="width:${pct}%"></i><small class="num">${pct.toFixed(0)}%</small></span>
          ${s && s.leader ? `<span class="row-who">${s.winner ? '<b class="ok">✓</b>' : ""}${partyDot(s.leader.party)}${esc(s.leader.name)}</span>
          <span class="num">${s.leader.share.toFixed(1)}%</span>` : `<span class="row-who">尚未開票</span><span></span>`}
          <span class="num row-margin">${gap}</span>
        </button></li>`;
      }).join("")}</ul>
      <p class="muted">「與預測」：我預測的勝方，實際領先幅度比預測多（+）或少（−）幾個百分點；勝方與預測不同時標「翻盤」。</p>`;
    bindLiveColor();
  }

  // ---------- 側欄 ----------
  function legendHtml() {
    return `<div class="legend">
      ${["KMT", "DPP", "TPP", "NPP", "IND"].map((k) => `<span>${partyDot(k)}${party(k).short}</span>`).join("")}
      <p>${liveMode()
        ? (state.liveColor === "gap"
          ? "底色為比我的預測表現更好的陣營；縣市看領先幅度差距，滿 10 個百分點為最深。議員選區看比預測多拿最多席的政黨，與預測相同為白色。"
          : "底色為目前領先陣營，顏色越深代表開票越多，當選確定為最深。議員選區看目前領先（含當選）席次最多的政黨。")
        : forecastMode()
        ? (state.meta.hasPredictions ? "底色為預測領先陣營，顏色越深領先越多；尚未預測的地區為白色。" : "尚未填入預測，地圖先以白色呈現。切換到「歷史紀錄」可看歷屆實際結果。")
        : "底色為 2022 縣市長實際得票領先政黨（縣市與議員選區都看該區 2022 縣市長得票）；顏色越深，領先越多。"}</p></div>`;
  }

  function renderNationPanel() {
    const led = {};
    let unpredicted = 0;
    state.counties.forEach((c) => {
      const f = countyFill(c);
      if (f) led[f.leader] = (led[f.leader] || 0) + 1; else unpredicted++;
    });
    const fm = forecastMode();
    // 直轄市 → 省轄市 → 其他縣市（由北到南、由西到東，離島最後）
    const order = ["63000", "65000", "68000", "66000", "67000", "64000", "10017", "10018", "10020",
      "10004", "10005", "10007", "10008", "10009", "10010", "10013", "10002", "10015", "10014", "10016", "09020", "09007"];
    const rank = (id) => (order.includes(id) ? order.indexOf(id) : 99);
    const sorted = [...state.counties].sort((a, b) => rank(a.id) - rank(b.id));
    const groupOf = (id) => (rank(id) < 6 ? "直轄市" : rank(id) < 9 ? "省轄市" : "縣");
    if (liveMode()) { liveNationPanel(sorted, groupOf); bindNationRows(); return; }
    panel.innerHTML = `
      <p class="eyebrow">${esc(state.meta.election)} · 投票日 ${state.meta.voteDate.replace(/-/g, "/")}</p>
      <h2>${fm ? "2026 縣市長預測" : "縣市長歷史紀錄"}</h2>
      <div class="tally">${Object.keys(state.meta.parties).filter((k) => led[k]).map((k) =>
        `<div class="tally-item" style="--c:${party(k).color}"><span class="num">${led[k]}</span>${party(k).short}</div>`).join("")}${unpredicted
        ? `<div class="tally-item" style="--c:var(--line)"><span class="num">${unpredicted}</span>尚未預測</div>` : ""}</div>
      ${legendHtml()}
      ${fm ? `<div class="crow-head f"><span></span><span style="text-align:left">預測領先</span><span>得票率</span><span>領先</span></div>`
        : `<div class="crow-head"><span></span><span>年</span><span>投票率</span><span>當選者</span><span>得票率</span><span>領先</span></div>`}
      <ul class="rows">${sorted.map((c, i) => {
        const h = c.mayorHistory[c.mayorHistory.length - 1];
        const pred = c.mayor.basis !== "2022";
        const w = pred ? null : h.results[0];
        const newGroup = i > 0 && groupOf(c.id) !== groupOf(sorted[i - 1].id);
        if (fm) {
          const top = pred ? c.mayor.candidates.find((x) => x.name === c.mayor.leaderName) : null;
          return `
        <li class="${newGroup ? "grp" : ""}"><button type="button" class="row crow-f" data-row="${esc(c.id)}">
          <span class="row-name">${esc(c.name)}</span>
          ${pred ? `<span class="row-who">${partyDot(c.mayor.leader)}${esc(c.mayor.leaderName)}</span>
          <span class="num">${top && top.share != null ? top.share.toFixed(1) + "%" : "—"}</span>
          <span class="num row-margin">+${c.mayor.margin.toFixed(1)}</span>` : `<span class="none">尚未預測</span>`}
        </button></li>`;
        }
        const hw = h.results[0];
        return `
        <li class="${newGroup ? "grp" : ""}"><button type="button" class="row crow" data-row="${esc(c.id)}">
          <span class="row-name">${esc(c.name)}</span>
          <span class="num">${h.year}</span>
          <span class="num">${h.turnout != null ? h.turnout.toFixed(1) + "%" : "—"}</span>
          <span class="row-who">${partyDot(hw.party)}${esc(hw.name)}</span>
          <span class="num">${hw.share.toFixed(1)}%</span>
          <span class="num row-margin">+${(hw.share - (h.results[1] ? h.results[1].share : 0)).toFixed(1)}</span>
        </button></li>`;
      }).join("")}</ul>`;
    bindNationRows();
  }

  function bindNationRows() {
    panel.querySelectorAll("[data-row]").forEach((b) => {
      const id = b.dataset.row;
      b.addEventListener("click", () => {
        if (isTouch()) { showTip(countyTip(state.byId[id]), null, true); return; }
        if (state.pinned !== id) { showTip(countyTip(state.byId[id]), { clientX: 0, clientY: 0 }); place(); }
        pinTip(id);
      });
      const place = () => {
        const r = b.getBoundingClientRect();
        tip.style.left = `${Math.max(14, r.left - tip.offsetWidth - 12)}px`;
        tip.style.top = `${Math.max(14, Math.min(r.top - 40, window.innerHeight - tip.offsetHeight - 14))}px`;
      };
      b.addEventListener("mouseenter", () => {
        setMapHover(".county", (d) => d.properties.COUNTYCODE === id, true);
        if (isTouch() || state.pinned === id) return;
        const show = () => { showTip(countyTip(state.byId[id]), { clientX: 0, clientY: 0 }); place(); };
        if (!requestUnpin(show)) show();
      });
      b.addEventListener("mouseleave", () => {
        clearTimeout(unpinTimer);
        setMapHover(".county", () => true, false);
        if (!state.pinned) hideTip();
      });
    });
  }

  function renderCountyPanel(c) {
    const all = [...c.districts, ...c.indigenous];
    if (liveMode()) { liveCountyPanel(c, all); bindCountyRows(c, all); return; }
    const sf = seatsOf(c);
    const seatDots = Object.keys(state.meta.parties).flatMap((k) => Array(sf[k] || 0).fill(k));
    while (seatDots.length < c.totalSeats) seatDots.push(null);
    panel.innerHTML = `
      <button type="button" class="back" id="back">← 回到全臺</button>
      <h2>${esc(c.name)}</h2>
      <p class="eyebrow">議員應選 ${c.totalSeats} 席 · ${all.length} 個選區</p>
      <h3 class="sec">2026 縣市長候選人</h3>
      ${mayorList(c.mayor)}
      ${lastMayor(c.mayorHistory)}
      <h3 class="sec">議員${seatLabel(c)}</h3>
      <div class="seatstrip" aria-label="${seatSummary(sf)}">${seatDots.map((k) => k ? `<i style="background:${party(k).color}"></i>` : `<i class="empty"></i>`).join("")}</div>
      <p class="muted">${seatSummary(sf) || "尚未預測"}</p>
      <label class="toggle"><input type="checkbox" id="fill-dots" ${state.fillDots ? "checked" : ""}> 地圖圓點依${forecastMode() ? "席次預測" : "席次基準"}填入政黨顏色</label>
      ${legendHtml()}
      <h3 class="sec">議員選區</h3>
      <ul class="rows">${all.map((d) => `
        <li><button type="button" class="row" data-row="${esc(d.id)}">
          <span class="row-name">${esc(d.name)}<small>${esc(d.hasGeometry ? placeText(d) : (d.scope || "全縣市") + "（無地理範圍）")}</small></span>
          <span class="row-who">${partyDot(d.forecast.leader)}${party(d.forecast.leader).short}</span>
          <span class="num row-margin">${d.seats} 席</span>
        </button></li>`).join("")}</ul>`;
    panel.querySelector("#fill-dots").addEventListener("change", (e) => setFillDots(e.target.checked));
    bindCountyRows(c, all);
  }

  function bindCountyRows(c, all) {
    panel.querySelector("#back").addEventListener("click", closeCounty);
    panel.querySelectorAll("[data-row]").forEach((b) => {
      const d = all.find((x) => x.id === b.dataset.row);
      b.addEventListener("mouseenter", () => { setMapHover(".district", (s) => s.d.id === d.id, true); liftDots(d.id, true); });
      b.addEventListener("mouseleave", () => { setMapHover(".district", () => true, false); liftDots(d.id, false); });
      b.addEventListener("click", (e) => {
        const r = b.getBoundingClientRect();
        showTip(districtTip(d, c), { clientX: r.left - 10 - 340, clientY: r.top }, isTouch());
        if (!isTouch()) {
          tip.style.left = `${Math.max(14, r.left - tip.offsetWidth - 12)}px`;
          pinTip(d.id);
        }
      });
    });
  }

  function liveCountyPanel(c, all) {
    if (!state.live) {
      panel.innerHTML = `<button type="button" class="back" id="back">← 回到全臺</button><h2>${esc(c.name)}</h2>${liveWaitingHtml().replace(/<h2>.*?<\/h2>/, "<h3 class=\"sec\">開票尚未開始</h3>")}`;
      return;
    }
    const council = councilTally([state.byId[c.id]]);
    const strip = (s) => [
      ...PARTY_ORDER.flatMap((k) => Array(s.electedSeats[k] || 0).fill(`<i style="background:${party(k).color}"></i>`)),
      ...PARTY_ORDER.flatMap((k) => Array(s.leadSeats[k] || 0).fill(`<i class="lead" style="background:${party(k).color}"></i>`))];
    panel.innerHTML = `
      <button type="button" class="back" id="back">← 回到全臺</button>
      <h2>${esc(c.name)}</h2>
      <p class="eyebrow">開票中${liveClock() ? ` · 資料同步 ${liveClock()}` : ""} ${liveTag()}</p>
      <h3 class="sec">縣市長開票</h3>
      ${liveMayorBlock(state.byId[c.id])}
      <h3 class="sec">議員席次（應選 ${c.totalSeats} 席）</h3>
      ${scoreBoard(council, "政黨")}
      <p class="muted">實心＝當選確定，淡色＝目前領先。「預測」為${c.seatBasis === "2022" ? "依 2022 政黨得票推估的基準席次" : "我的預測（未填的選區以 2022 基準）"}。</p>
      ${liveColorSwitch()}
      ${legendHtml()}
      <h3 class="sec">議員選區</h3>
      <ul class="rows">${all.map((d) => {
        const s = liveDistrict(d, c.id);
        const pct = s ? s.progress * 100 : 0;
        const dots = s ? strip(s) : [];
        while (dots.length < d.seats) dots.push('<i class="empty"></i>');
        return `
        <li><button type="button" class="row drow" data-row="${esc(d.id)}">
          <span class="row-name">${esc(d.name)}<small>${esc(d.hasGeometry ? placeText(d) : (d.scope || "全縣市") + "（無地理範圍）")}</small></span>
          <span class="seatstrip mini">${dots.join("")}</span>
          <span class="lprog" title="開票 ${pct.toFixed(1)}%"><i style="width:${pct}%"></i><small class="num">${pct.toFixed(0)}%</small></span>
        </button></li>`; }).join("")}</ul>`;
    bindLiveColor();
  }

  function setMapHover(sel, match, on) {
    svg.selectAll(sel).each(function (d) {
      if (on && match(d)) d3.select(this).raise().classed("is-hover", true);
      else if (!on) d3.select(this).classed("is-hover", false);
    });
  }
  function highlightRow(id, on) {
    const el = panel.querySelector(`[data-row="${CSS.escape(id)}"]`);
    if (el) el.classList.toggle("is-hover", on);
  }

  function setCrumb(c) {
    crumb.innerHTML = c
      ? `<a href="#" id="crumb-home">全臺</a><span aria-hidden="true">›</span><strong>${esc(c.name)}</strong><span class="crumb-note">議員選區</span>`
      : `<strong>全臺</strong><span class="crumb-note">點選縣市查看議員選區</span>`;
    const home = document.getElementById("crumb-home");
    if (home) home.addEventListener("click", (e) => { e.preventDefault(); closeCounty(); });
  }

  init().catch((err) => {
    panel.innerHTML = `<p class="error">地圖載入失敗：${esc(err.message)}。請重新整理頁面。</p>`;
    console.error(err);
  });
})();
