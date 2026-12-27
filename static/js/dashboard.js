/* Garmin health dashboard: fetches /api/dashboard (and /api/records for the Running and
   Cycling tabs) and renders tiles, charts and tables. */
(function () {
  "use strict";

  const state = { days: 14, endDate: null, data: null, charts: [], full: null };
  // Static build (GitHub Pages): data comes from a pre-built JSON file instead of the API.
  const STATIC_SRC = document.body.dataset.staticSrc || null;

  // Keep the last `days` days of a full (28-day) payload, for the static site's range switch.
  function sliceDays(full, days) {
    return { ...full, days, trend: full.trend.slice(-days) };
  }
  const $ = (sel, root = document) => root.querySelector(sel);
  const el = (tag, cls, text) => {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  };

  // ------------------------------------------------------------------ formatting
  const nf0 = new Intl.NumberFormat(undefined, { maximumFractionDigits: 0 });
  const nf1 = new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 });
  const fmtInt = (v) => (v == null ? "–" : nf0.format(v));
  const fmtHM = (sec) => {
    if (sec == null) return "–";
    const h = Math.floor(sec / 3600), m = Math.round((sec % 3600) / 60);
    return `${h}h ${String(m).padStart(2, "0")}m`;
  };
  const hours = (sec) => (sec == null ? null : Math.round((sec / 3600) * 100) / 100);
  const parseDay = (iso) => new Date(iso + "T12:00:00Z");
  const fmtDay = (iso, opts = { weekday: "short", day: "numeric", month: "short" }) =>
    parseDay(iso).toLocaleDateString(undefined, { ...opts, timeZone: "UTC" });
  const shortDay = (iso) => fmtDay(iso, { day: "numeric", month: "short" });
  const humanize = (key) => key ? String(key).toLowerCase().replace(/_\d+$/, "").replace(/_/g, " ").replace(/^\w/, (c) => c.toUpperCase()) : "";
  const units = () => (state.data && state.data.profile.unitSystem) || "metric";
  const fmtDist = (m) => {
    if (!m) return "–";
    return units() === "imperial" ? `${nf1.format(m / 1609.344)} mi` : `${nf1.format(m / 1000)} km`;
  };
  const tz = () => (state.data && state.data.profile.timeZone) || undefined;
  const fmtClock = (ms, zone) => new Date(ms).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit", timeZone: zone });

  // ------------------------------------------------------------------ colours
  const css = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  const palette = () => ({
    s1: css("--series-1"), s2: css("--series-2"), s3: css("--series-3"), s4: css("--series-4"),
    muted: css("--muted-series"), grid: css("--grid"), axis: css("--axis"),
    text: css("--text-secondary"), ink: css("--text-primary"), surface: css("--surface-1"),
    accentWash: css("--accent-wash"),
  });
  const wash = (hex, a) => {
    const n = parseInt(hex.replace("#", ""), 16);
    return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, ${a})`;
  };

  // ------------------------------------------------------------------ data load
  async function load(refresh = false) {
    const params = new URLSearchParams({ days: state.days });
    if (state.endDate) params.set("date", state.endDate);
    if (refresh) params.set("refresh", "1");
    $("#tiles").setAttribute("aria-busy", "true");
    if (!state.data) renderSkeleton();
    $("#error").hidden = true;
    try {
      if (STATIC_SRC) {
        if (!state.full || refresh) {
          const res = await fetch(`${STATIC_SRC}?t=${Date.now()}`, { headers: { Accept: "application/json" } });
          if (!res.ok) throw new Error(`Request failed (${res.status})`);
          state.full = await res.json();
        }
        state.data = sliceDays(state.full, state.days);
        render();
        return;
      }
      const res = await fetch(`/api/dashboard?${params}`, { headers: { Accept: "application/json" } });
      const body = await res.json().catch(() => ({}));
      if (res.status === 401 && body.reauth) { window.location.href = "/login"; return; }
      if (!res.ok) throw new Error(body.error || `Request failed (${res.status})`);
      state.data = body;
      render();
    } catch (err) {
      const box = $("#error");
      box.replaceChildren(el("span", "status-icon", "!"), el("span", null, `Couldn't load your Garmin data: ${err.message}`));
      box.hidden = false;
    } finally {
      $("#tiles").setAttribute("aria-busy", "false");
    }
  }

  function renderSkeleton() {
    const tiles = $("#tiles");
    tiles.replaceChildren(...Array.from({ length: 8 }, () => el("div", "skeleton")));
  }

  // ------------------------------------------------------------------ render
  function render() {
    const d = state.data;
    state.charts.forEach((c) => c.destroy());
    state.charts = [];

    $("#who").textContent = d.profile.displayName ? `· ${d.profile.displayName}` : "";
    $("#asof").textContent = `Showing ${fmtDay(d.anchorDate, { weekday: "long", day: "numeric", month: "long", year: "numeric" })}`;
    $("#fetched").textContent = `${STATIC_SRC ? "Updated" : "Fetched"} ${new Date(d.fetchedAt).toLocaleString()}.`;
    document.querySelectorAll(".day-label").forEach((n) => { n.textContent = `· ${shortDay(d.anchorDate)}`; });
    if ($("#end-date") && !$("#end-date").value) $("#end-date").value = d.requestedDate;

    const banner = $("#banner");
    if (d.anchorDate < d.requestedDate) {
      const lag = Math.round((parseDay(d.requestedDate) - parseDay(d.anchorDate)) / 86400000);
      banner.replaceChildren(el("span", "status-icon", "!"), el("span", null,
        STATIC_SRC
          ? `The latest synced data is from ${fmtDay(d.anchorDate)}, ${lag} day${lag === 1 ? "" : "s"} before this page was last updated. The page picks up new data a few hours after your watch syncs.`
          : `Your latest synced data is from ${fmtDay(d.anchorDate)}, ${lag} day${lag === 1 ? "" : "s"} before the date you picked. Sync your watch in the Garmin Connect app to see newer data.`));
      banner.hidden = false;
    } else banner.hidden = true;

    renderTiles(d);
    renderCharts(d);
    renderStressBreakdown(d);
    renderActivities(d);
    // Records / 5 years may have rendered before the profile (and its units) arrived.
    if (rec.data && ["running", "cycling"].includes(currentTab())) renderRecords(currentTab(), rec.data);
    if (yrs.data && currentTab() === "years") renderYears(yrs.data);
  }

  // ------------------------------------------------------------------ tiles
  function avgBefore(key) {
    const t = state.data.trend.filter((r) => r.date < state.data.anchorDate && r[key] != null);
    return t.length ? t.reduce((s, r) => s + r[key], 0) / t.length : null;
  }

  function deltaNode(value, key, upIsGood, unit = "") {
    const avg = avgBefore(key);
    if (value == null || avg == null) return null;
    const diff = value - avg;
    if (Math.abs(diff) < 0.5) return el("span", "tile-sub", `About the same as your ${state.days}-day average`);
    const good = (diff > 0) === upIsGood;
    const n = el("span", "tile-sub");
    const s = el("span", good ? "delta-good" : "delta-bad", `${diff > 0 ? "▲" : "▼"} ${nf0.format(Math.abs(diff))}${unit}`);
    n.append(s, ` vs ${state.days}-day avg (${nf0.format(avg)}${unit})`);
    return n;
  }

  function tile({ label, value, unit, sub, extra, spark }) {
    const t = el("div", "tile");
    t.append(el("div", "tile-label", label));
    const v = el("div", "tile-value", value);
    if (unit && value !== "–") v.append(el("span", "tile-unit", unit));
    t.append(v);
    (Array.isArray(sub) ? sub : [sub]).filter(Boolean).forEach((s) => t.append(typeof s === "string" ? el("div", "tile-sub", s) : s));
    if (extra) t.append(extra);
    if (spark) {
      const box = el("div", "tile-spark");
      const c = el("canvas");
      c.setAttribute("role", "img");
      c.setAttribute("aria-label", `${label} trend over ${state.days} days`);
      box.append(c);
      t.append(box);
      requestAnimationFrame(() => sparkline(c, spark));
    }
    return t;
  }

  function meter(fraction) {
    const m = el("div", "meter");
    m.setAttribute("role", "presentation");
    const f = el("span");
    f.style.width = `${Math.max(0, Math.min(1, fraction)) * 100}%`;
    m.append(f);
    return m;
  }

  const HRV_STATUS = { BALANCED: "good", UNBALANCED: "warning", LOW: "serious", POOR: "critical" };

  function renderTiles(d) {
    const t = d.today || {}, s = d.sleep, h = d.hrv, trend = d.trend;
    const series = (k) => trend.map((r) => r[k]);
    const tiles = [];

    tiles.push(tile({
      label: "Sleep score", value: s && s.score != null ? fmtInt(s.score) : "–",
      sub: s ? [`${fmtHM(s.totalSec)} asleep${s.quality ? " · " + humanize(s.quality) : ""}`,
               s.date && s.date !== d.anchorDate ? `Last sleep: ${fmtDay(s.date)}` : null,
               deltaNode(s.score, "sleepScore", true)] : "No sleep recorded",
      spark: series("sleepScore"),
    }));

    let hrvSub = "No HRV reading";
    if (h) {
      const pill = el("span", `pill ${HRV_STATUS[h.status] || ""}`, humanize(h.status) || "No status");
      const line = el("div", "tile-sub");
      line.append(pill, h.baselineLow ? `  ·  baseline ${h.baselineLow}–${h.baselineHigh} ms` : "");
      hrvSub = [line, h.date && h.date !== d.anchorDate ? `Last reading: ${fmtDay(h.date)}` : null, h.weeklyAvg ? `7-day average ${h.weeklyAvg} ms` : null];
    }
    tiles.push(tile({ label: "HRV (overnight)", value: fmtInt(h && h.lastNightAvg), unit: "ms", sub: hrvSub, spark: series("hrv") }));

    tiles.push(tile({
      label: "Resting heart rate", value: fmtInt(t.restingHR), unit: "bpm",
      sub: [deltaNode(t.restingHR, "restingHR", false, " bpm"), t.minHR ? `Range ${t.minHR}–${t.maxHR} bpm` : null],
      spark: series("restingHR"),
    }));

    tiles.push(tile({
      label: "Body Battery", value: fmtInt(t.bodyBatteryHigh), unit: "peak",
      sub: t.bodyBatteryHigh != null ? [`Low ${fmtInt(t.bodyBatteryLow)} · +${fmtInt(t.bodyBatteryCharged)} charged / −${fmtInt(t.bodyBatteryDrained)} drained`] : "No Body Battery data",
      extra: t.bodyBatteryHigh != null ? meter(t.bodyBatteryHigh / 100) : null,
      spark: series("bodyBatteryHigh"),
    }));

    tiles.push(tile({
      label: "Average stress", value: fmtInt(t.stressAvg),
      sub: [t.stressAvg != null ? stressWord(t.stressAvg) : "No stress data", deltaNode(t.stressAvg, "stressAvg", false)],
      spark: series("stressAvg"),
    }));

    tiles.push(tile({
      label: "Steps", value: fmtInt(t.steps),
      sub: t.steps != null ? [`${t.stepGoal ? Math.round((t.steps / t.stepGoal) * 100) + "% of " + fmtInt(t.stepGoal) + " goal · " : ""}${fmtDist(t.distanceM)}`] : "No step data",
      extra: t.stepGoal ? meter(t.steps / t.stepGoal) : null,
      spark: series("steps"),
    }));

    const weekly = d.weeklyIntensityMinutes, goal = t.intensityGoalWeekly || 150;
    tiles.push(tile({
      label: "Intensity minutes (7 days)", value: fmtInt(weekly), unit: `/ ${goal}`,
      sub: `${Math.round((weekly / goal) * 100)}% of weekly goal · ${fmtInt(t.activeKcal)} active kcal`,
      extra: meter(weekly / goal),
      spark: series("intensityMinutes"),
    }));

    const v = d.vo2max, fa = d.fitnessAge;
    tiles.push(tile({
      label: "VO2 max (running)", value: v && v.running != null ? nf1.format(v.running) : "–",
      sub: [
        fa && fa.fitnessAge != null ? `Fitness age ${nf1.format(fa.fitnessAge)}${fa.chronologicalAge ? ` (actual ${fa.chronologicalAge})` : ""}` : null,
        v && v.cycling ? `Cycling ${nf1.format(v.cycling)}${v.cyclingDate ? ` (${shortDay(v.cyclingDate)})` : ""}` : null,
        v && v.runningDate ? `Updated ${shortDay(v.runningDate)}` : "No VO2 max estimate",
      ],
    }));

    if (d.weight) {
      const w = d.weight, imperial = units() === "imperial";
      const val = imperial ? w.kg * 2.20462 : w.kg;
      tiles.push(tile({
        label: "Weight", value: nf1.format(val), unit: imperial ? "lb" : "kg",
        sub: [`Last weigh-in ${shortDay(w.date)}`, w.bodyFat ? `Body fat ${nf1.format(w.bodyFat)}%` : null],
      }));
    }

    if (t.respirationAvg != null) {
      tiles.push(tile({
        label: "Respiration", value: nf1.format(t.respirationAvg), unit: "brpm",
        sub: [s && s.avgRespiration ? `Asleep ${nf1.format(s.avgRespiration)} brpm` : "Waking average", t.spo2Avg ? `SpO2 avg ${t.spo2Avg}%` : null],
      }));
    }

    $("#tiles").replaceChildren(...tiles);
  }

  const stressWord = (v) => (v <= 25 ? "Resting" : v <= 50 ? "Low" : v <= 75 ? "Medium" : "High");

  function sparkline(canvas, values) {
    if (!window.Chart || !values.some((v) => v != null)) return;
    const p = palette();
    const lastIdx = values.reduce((acc, v, i) => (v != null ? i : acc), -1);
    state.charts.push(new Chart(canvas, {
      type: "line",
      data: {
        labels: values.map((_, i) => i),
        datasets: [{
          data: values, borderColor: p.muted, borderWidth: 2, spanGaps: true, tension: 0.3,
          pointRadius: values.map((_, i) => (i === lastIdx ? 4 : 0)),
          pointBackgroundColor: p.s1, pointBorderColor: p.surface, pointBorderWidth: 2,
        }],
      },
      options: {
        responsive: true, maintainAspectRatio: false, animation: false,
        layout: { padding: 5 },
        plugins: { legend: { display: false }, tooltip: { enabled: false } },
        scales: { x: { display: false }, y: { display: false } },
        events: [],
      },
    }));
  }

  // ------------------------------------------------------------------ charts
  function baseOptions(p, { yTitle, yMin, yMax, stacked = false, tooltipLabel, xTicks } = {}) {
    return {
      responsive: true, maintainAspectRatio: false, animation: { duration: 250 },
      interaction: { mode: "index", intersect: false },
      plugins: {
        legend: { display: false },
        tooltip: {
          backgroundColor: p.surface, titleColor: p.ink, bodyColor: p.ink, borderColor: p.axis, borderWidth: 1,
          padding: 10, boxPadding: 4, usePointStyle: true,
          callbacks: tooltipLabel ? { label: tooltipLabel } : {},
        },
      },
      scales: {
        x: {
          stacked, grid: { display: false }, border: { color: p.axis },
          ticks: { color: p.text, maxRotation: 0, autoSkipPadding: 12, ...(xTicks || {}) },
        },
        y: {
          stacked, min: yMin, max: yMax, beginAtZero: yMin === undefined ? undefined : false,
          grid: { color: p.grid }, border: { display: false },
          ticks: { color: p.text, maxTicksLimit: 5, callback: (v) => nf0.format(v) },
          title: yTitle ? { display: false, text: yTitle } : undefined,
        },
      },
    };
  }

  const bar = (label, data, color, extra = {}) => ({
    type: "bar", label, data, backgroundColor: color, borderRadius: { topLeft: 4, topRight: 4 }, borderSkipped: "bottom",
    maxBarThickness: 24, borderWidth: 0, ...extra,
  });
  const line = (label, data, color, extra = {}) => ({
    type: "line", label, data, borderColor: color, backgroundColor: color, borderWidth: 2, tension: 0.25,
    pointRadius: 0, pointHoverRadius: 5, pointHitRadius: 10, pointBorderColor: "#0000", spanGaps: true,
    borderCapStyle: "round", borderJoinStyle: "round", ...extra,
  });

  function mountChart(card, { config, legend, table, emptyText }) {
    card.querySelectorAll(".card-body, .view-toggle").forEach((n) => n.remove());
    const body = el("div", "card-body");
    card.append(body);
    const hasData = config.data.datasets.some((ds) => ds.data.some((v) => v != null && !(Array.isArray(v) && v[0] == null)));
    if (!hasData) {
      const box = el("div", "chart-box");
      box.append(el("div", "empty", emptyText || "No data for this period"));
      body.append(box);
      return;
    }
    if (legend && legend.length > 1) {
      const lg = el("div", "legend");
      legend.forEach(({ label, color, kind }) => {
        const s = el("span"), i = el("i", kind === "line" ? "line" : "");
        i.style.setProperty("--c", color);
        s.append(i, label);
        lg.append(s);
      });
      body.append(lg);
    }
    const box = el("div", "chart-box");
    const canvas = el("canvas");
    canvas.setAttribute("role", "img");
    canvas.setAttribute("aria-label", `${card.querySelector("h3").textContent}. Use the Table button for the values.`);
    box.append(canvas);
    body.append(box);

    // Table view: the same numbers, for screen readers and exact values.
    const tableBox = el("div", "data-table table-wrap");
    tableBox.hidden = true;
    tableBox.append(buildTable(table.columns, table.rows));
    body.append(tableBox);
    const toggle = el("button", "btn btn-ghost view-toggle", "Table");
    toggle.type = "button";
    toggle.setAttribute("aria-pressed", "false");
    toggle.addEventListener("click", () => {
      const showTable = tableBox.hidden;
      tableBox.hidden = !showTable;
      box.hidden = showTable;
      toggle.textContent = showTable ? "Chart" : "Table";
      toggle.setAttribute("aria-pressed", String(showTable));
    });
    card.querySelector("header").append(toggle);
    state.charts.push(new Chart(canvas, config));
  }

  function buildTable(columns, rows) {
    const t = el("table"), thead = el("thead"), tr = el("tr");
    columns.forEach((c, i) => tr.append(el("th", i ? "num" : "", c)));
    thead.append(tr);
    const tb = el("tbody");
    rows.forEach((r) => {
      const row = el("tr");
      r.forEach((v, i) => row.append(el("td", i ? "num" : "", v == null || v === "" ? "–" : String(v))));
      tb.append(row);
    });
    t.append(thead, tb);
    return t;
  }

  function renderCharts(d) {
    const p = palette();
    const tr = d.trend;
    const labels = tr.map((r) => shortDay(r.date));
    const card = (name) => document.querySelector(`[data-chart="${name}"]`);

    // Sleep stages (stacked, hours). Slot order: deep, light, REM, awake.
    const stages = [["Deep", "deepSec", p.s1], ["Light", "lightSec", p.s2], ["REM", "remSec", p.s3], ["Awake", "awakeSec", p.s4]];
    const sleepOpts = baseOptions(p, {
      stacked: true,
      tooltipLabel: (ctx) => ` ${ctx.dataset.label}: ${fmtHM(tr[ctx.dataIndex][stages[ctx.datasetIndex][1]])}`,
    });
    sleepOpts.plugins.tooltip.callbacks.footer = (items) => {
      const r = tr[items[0].dataIndex];
      return r.sleepSec ? `Asleep ${fmtHM(r.sleepSec)}${r.sleepScore != null ? ` · score ${r.sleepScore}` : ""}` : "";
    };
    sleepOpts.scales.y.ticks.callback = (v) => `${v}h`;
    mountChart(card("sleep"), {
      config: {
        type: "bar",
        data: {
          labels,
          datasets: stages.map(([label, key, color], i) => bar(label, tr.map((r) => hours(r[key])), color, {
            // 2px surface gap between stacked segments; only the top segment is rounded.
            borderColor: p.surface, borderWidth: { top: i === stages.length - 1 ? 0 : 2 },
            borderRadius: i === stages.length - 1 ? { topLeft: 4, topRight: 4 } : 0, borderSkipped: false,
          })),
        },
        options: sleepOpts,
      },
      legend: stages.map(([label, , color]) => ({ label, color })),
      table: {
        columns: ["Night", "Asleep", "Score", "Deep", "Light", "REM", "Awake"],
        rows: tr.map((r) => [fmtDay(r.date), r.sleepSec ? fmtHM(r.sleepSec) : null, r.sleepScore, fmtHM(r.deepSec), fmtHM(r.lightSec), fmtHM(r.remSec), fmtHM(r.awakeSec)]),
      },
      emptyText: "No sleep recorded in this period",
    });

    // HRV with baseline band.
    const h = d.hrv;
    const hrvSets = [line("Overnight HRV", tr.map((r) => r.hrv), p.s1, { pointRadius: 3, pointBackgroundColor: p.s1, pointBorderColor: p.surface, pointBorderWidth: 2 })];
    const legend = [{ label: "Overnight HRV", color: p.s1, kind: "line" }];
    if (h && h.baselineLow) {
      hrvSets.push(line("Baseline low", tr.map(() => h.baselineLow), "#0000", { pointRadius: 0, pointHoverRadius: 0, fill: false }));
      hrvSets.push(line("Baseline high", tr.map(() => h.baselineHigh), "#0000", {
        pointRadius: 0, pointHoverRadius: 0, fill: "-1", backgroundColor: wash(p.s1, 0.10),
      }));
      legend.push({ label: `Baseline ${h.baselineLow}–${h.baselineHigh} ms`, color: wash(p.s1, 0.25) });
    }
    const hrvOpts = baseOptions(p, { tooltipLabel: (ctx) => (ctx.datasetIndex === 0 ? ` HRV: ${ctx.parsed.y} ms` : null) });
    hrvOpts.plugins.tooltip.filter = (item) => item.datasetIndex === 0;
    mountChart(card("hrv"), {
      config: { type: "line", data: { labels, datasets: hrvSets }, options: hrvOpts },
      legend,
      table: { columns: ["Night", "HRV (ms)"], rows: tr.map((r) => [fmtDay(r.date), r.hrv]) },
      emptyText: "No HRV readings. HRV needs a compatible watch worn overnight.",
    });

    // Resting HR.
    mountChart(card("rhr"), {
      config: {
        type: "line",
        data: { labels, datasets: [line("Resting HR", tr.map((r) => r.restingHR), p.s1, { pointRadius: 3, pointBackgroundColor: p.s1, pointBorderColor: p.surface, pointBorderWidth: 2 })] },
        options: baseOptions(p, { tooltipLabel: (ctx) => ` ${ctx.parsed.y} bpm` }),
      },
      table: { columns: ["Day", "Resting HR (bpm)"], rows: tr.map((r) => [fmtDay(r.date), r.restingHR]) },
    });

    // Steps vs goal.
    mountChart(card("steps"), {
      config: {
        type: "bar",
        data: {
          labels,
          datasets: [
            bar("Steps", tr.map((r) => r.steps), p.s1),
            line("Goal", tr.map((r) => r.stepGoal), p.text, { borderWidth: 1.5, stepped: "middle", tension: 0 }),
          ],
        },
        options: baseOptions(p, { tooltipLabel: (ctx) => ` ${ctx.dataset.label}: ${fmtInt(ctx.parsed.y)}` }),
      },
      legend: [{ label: "Steps", color: p.s1 }, { label: "Goal", color: p.text, kind: "line" }],
      table: { columns: ["Day", "Steps", "Goal"], rows: tr.map((r) => [fmtDay(r.date), fmtInt(r.steps), fmtInt(r.stepGoal)]) },
    });

    // Body battery: floating bars low -> high.
    mountChart(card("battery"), {
      config: {
        type: "bar",
        data: { labels, datasets: [bar("Body Battery", tr.map((r) => (r.bodyBatteryHigh != null ? [r.bodyBatteryLow, r.bodyBatteryHigh] : null)), p.s1, { borderRadius: 4, borderSkipped: false })] },
        options: baseOptions(p, {
          yMin: 0, yMax: 100,
          tooltipLabel: (ctx) => { const r = tr[ctx.dataIndex]; return ` Low ${r.bodyBatteryLow} · High ${r.bodyBatteryHigh}`; },
        }),
      },
      table: { columns: ["Day", "Low", "High"], rows: tr.map((r) => [fmtDay(r.date), r.bodyBatteryLow, r.bodyBatteryHigh]) },
    });

    // Stress.
    mountChart(card("stress"), {
      config: {
        type: "bar",
        data: { labels, datasets: [bar("Average stress", tr.map((r) => r.stressAvg), p.s1)] },
        options: baseOptions(p, { yMin: 0, tooltipLabel: (ctx) => ` Average ${ctx.parsed.y} (${stressWord(ctx.parsed.y)})` }),
      },
      table: { columns: ["Day", "Average stress"], rows: tr.map((r) => [fmtDay(r.date), r.stressAvg]) },
    });

    // Intensity minutes.
    mountChart(card("intensity"), {
      config: {
        type: "bar",
        data: { labels, datasets: [bar("Intensity minutes", tr.map((r) => r.intensityMinutes), p.s1)] },
        options: baseOptions(p, { tooltipLabel: (ctx) => ` ${ctx.parsed.y} min` }),
      },
      table: { columns: ["Day", "Intensity minutes"], rows: tr.map((r) => [fmtDay(r.date), r.intensityMinutes]) },
    });

    // Intraday heart rate & body battery (x = epoch ms, shown in the profile's time zone).
    const intraday = (name, points, label, unit, yMin, yMax, withPoints) => {
      const opts = baseOptions(p, { yMin, yMax, tooltipLabel: (ctx) => ` ${ctx.parsed.y} ${unit}` });
      opts.scales.x = {
        type: "linear", grid: { display: false }, border: { color: p.axis },
        min: points.length ? points[0][0] : undefined, max: points.length ? points[points.length - 1][0] : undefined,
        ticks: { color: p.text, maxTicksLimit: 7, maxRotation: 0, callback: (v) => fmtClock(v, tz()) },
      };
      opts.plugins.tooltip.callbacks.title = (items) => fmtClock(items[0].parsed.x, tz());
      mountChart(card(name), {
        config: {
          type: "line",
          data: { datasets: [line(label, points.map(([x, y]) => ({ x, y })), p.s1, {
            fill: "origin", backgroundColor: wash(p.s1, 0.10), spanGaps: withPoints ? true : 15 * 60 * 1000, tension: 0.2,
            ...(withPoints ? { pointRadius: 4, pointBackgroundColor: p.s1, pointBorderColor: p.surface, pointBorderWidth: 2 } : {}),
          })] },
          options: opts,
        },
        table: { columns: ["Time", `${label} (${unit})`], rows: points.filter((_, i) => points.length < 60 || i % 15 === 0).map(([x, y]) => [fmtClock(x, tz()), y]) },
        emptyText: `No ${label.toLowerCase()} data for ${shortDay(d.anchorDate)}`,
      });
    };
    const hr = d.intraday.heartRate.filter((pt) => pt[1] != null);
    intraday("hrday", hr, "Heart rate", "bpm", undefined, undefined, false);
    const bb = d.intraday.bodyBattery.filter((pt) => pt[1] != null);
    intraday("bbday", bb, "Body Battery", "", 0, 100, bb.length < 30);

    // VO2 max trend: running and cycling as separate series on one date axis.
    const run = (d.vo2max && d.vo2max.series) || [], cyc = (d.vo2max && d.vo2max.cyclingSeries) || [];
    const vDates = [...new Set([...run, ...cyc].map((x) => x.date))].sort();
    const pick = (arr) => { const m = new Map(arr.map((x) => [x.date, x.value])); return vDates.map((dt) => (m.has(dt) ? m.get(dt) : null)); };
    const dot = (c) => ({ pointRadius: 3, pointBackgroundColor: c, pointBorderColor: p.surface, pointBorderWidth: 2, tension: 0 });
    const vo2Sets = [line("Running", pick(run), p.s1, dot(p.s1))];
    if (cyc.length) vo2Sets.push(line("Cycling", pick(cyc), p.s2, dot(p.s2)));
    const vo2Opts = baseOptions(p, { tooltipLabel: (ctx) => (ctx.parsed.y == null ? null : ` ${ctx.dataset.label}: ${nf1.format(ctx.parsed.y)}`) });
    vo2Opts.scales.y.ticks.callback = (v) => nf1.format(v);
    vo2Opts.scales.y.grace = 1;
    vo2Opts.plugins.tooltip.filter = (item) => item.parsed.y != null;
    mountChart(card("vo2"), {
      config: { type: "line", data: { labels: vDates.map(shortDay), datasets: vo2Sets }, options: vo2Opts },
      legend: [{ label: "Running", color: p.s1, kind: "line" }, ...(cyc.length ? [{ label: "Cycling", color: p.s2, kind: "line" }] : [])],
      table: { columns: ["Date", "Running", "Cycling"], rows: vDates.map((dt, i) => [fmtDay(dt), vo2Sets[0].data[i], vo2Sets[1] ? vo2Sets[1].data[i] : null]) },
      emptyText: "No VO2 max estimates. Record outdoor runs or rides with heart rate to get one.",
    });
  }

  // ------------------------------------------------------------------ stress breakdown (segmented bar)
  function renderStressBreakdown(d) {
    const body = $("#stress-breakdown .card-body");
    const sd = d.today && d.today.stressDurations;
    if (!sd) { body.replaceChildren(el("div", "empty", "No stress data for this day")); return; }
    const p = palette();
    const parts = [["Rest", sd.rest, p.s1, false], ["Low", sd.low, p.s2, false], ["Medium", sd.medium, p.s3, false], ["High", sd.high, p.s4, true]];
    const total = parts.reduce((s, x) => s + (x[1] || 0), 0) || 1;
    const bar = el("div", "segbar");
    bar.setAttribute("role", "img");
    bar.setAttribute("aria-label", parts.map(([n, v]) => `${n} ${Math.round(((v || 0) / total) * 100)}%`).join(", "));
    parts.forEach(([name, ms, color, darkText]) => {
      if (!ms) return;
      const share = ms / total;
      const seg = el("div", darkText ? "dark-text" : "");
      seg.style.flex = `${share} 1 0`;
      seg.style.background = color;
      seg.title = `${name}: ${fmtHM(ms / 1000)} (${Math.round(share * 100)}%)`;
      if (share > 0.12) seg.textContent = `${Math.round(share * 100)}%`;
      bar.append(seg);
    });
    const legend = el("div", "legend");
    parts.forEach(([name, , color]) => { const s = el("span"), i = el("i"); i.style.setProperty("--c", color); s.append(i, name); legend.append(s); });
    const table = buildTable(["Level", "Time", "Share"], parts.map(([n, ms]) => [n, fmtHM((ms || 0) / 1000), `${Math.round(((ms || 0) / total) * 100)}%`]));
    body.replaceChildren(legend, bar, table);
  }

  // ------------------------------------------------------------------ activities
  function renderActivities(d) {
    const box = $("#activities .card-body");
    if (!d.activities.length) { box.replaceChildren(el("div", "empty", "No activities found")); return; }
    const imperial = units() === "imperial";
    const pace = (a) => {
      if (!a.avgSpeed || !/run|walk|hik/.test(a.type || "")) return a.avgSpeed ? `${nf1.format(a.avgSpeed * (imperial ? 2.23694 : 3.6))} ${imperial ? "mph" : "km/h"}` : null;
      const secPer = (imperial ? 1609.344 : 1000) / a.avgSpeed;
      return `${Math.floor(secPer / 60)}:${String(Math.round(secPer % 60)).padStart(2, "0")} /${imperial ? "mi" : "km"}`;
    };
    const rows = d.activities.map((a) => [
      a.name,
      humanize(a.type),
      a.start ? new Date(a.start.replace(" ", "T")).toLocaleString(undefined, { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }) : null,
      fmtHM(a.durationSec),
      a.distanceM ? fmtDist(a.distanceM) : null,
      pace(a),
      a.avgHR,
      a.calories,
      a.aerobicTE != null ? nf1.format(a.aerobicTE) : null,
    ]);
    box.replaceChildren(buildTable(["Activity", "Type", "Start", "Duration", "Distance", "Pace / speed", "Avg HR", "kcal", "Aerobic TE"], rows));
    // The first three columns are text: left-align them.
    box.querySelectorAll("tr").forEach((tr) => [1, 2].forEach((i) => tr.children[i] && tr.children[i].classList.remove("num")));
  }

  // ------------------------------------------------------------------ records (Running / Cycling tabs)
  const RECORDS_SRC = document.body.dataset.recordsSrc || null;
  const rec = { data: null, loading: null, charts: [] };

  const fmtTime = (sec) => {
    if (sec == null) return "–";
    const s = Math.round(sec), h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), r = s % 60;
    return h ? `${h}:${String(m).padStart(2, "0")}:${String(r).padStart(2, "0")}` : `${m}:${String(r).padStart(2, "0")}`;
  };
  const fmtPace = (secPerMetre) => {
    const per = secPerMetre * (units() === "imperial" ? 1609.344 : 1000);
    return `${fmtTime(per)} /${units() === "imperial" ? "mi" : "km"}`;
  };
  const fmtSpeed = (ms) => `${nf1.format(ms * (units() === "imperial" ? 2.23694 : 3.6))} ${units() === "imperial" ? "mph" : "km/h"}`;
  const fmtClimb = (m) => (m == null ? "–" : units() === "imperial" ? `${fmtInt(m * 3.28084)} ft` : `${fmtInt(m)} m`);
  const fmtDistLong = (m) => (units() === "imperial" ? `${fmtInt(m / 1609.344)} mi` : `${fmtInt(m / 1000)} km`);
  const fmtPowerDur = (sec) => (sec < 60 ? `${sec} s` : sec < 3600 ? `${sec / 60} min` : `${sec / 3600} h`);
  const recDate = (iso) => (iso ? fmtDay(iso, { day: "numeric", month: "short", year: "numeric" }) : "");
  const garminLink = (ref, text) => {
    if (!ref.activityId || /^coros-/.test(ref.activityId)) return el("span", null, text);
    const a = el("a", null, text);
    const icu = /^i\d+$/.test(String(ref.activityId));  // COROS sessions come through Intervals.icu
    a.href = icu ? `https://intervals.icu/activities/${ref.activityId}`
      : `https://connect.garmin.com/modern/activity/${encodeURIComponent(ref.activityId)}`;
    a.target = "_blank";
    a.rel = "noopener noreferrer";
    a.title = icu ? "Open in Intervals.icu" : "Open in Garmin Connect";
    return a;
  };

  function recordValue(r) {
    switch (r.kind) {
      case "time": return [fmtTime(r.value), r.metres ? fmtPace(r.value / r.metres) : null];
      case "duration": return [fmtHM(r.value), null];
      case "distance": return [fmtDist(r.value), null];
      case "elevation": return [fmtClimb(r.value), null];
      case "speed": return [fmtSpeed(r.value), null];
      case "power": return [`${fmtInt(r.value)} W`, null];
      default: return [String(r.value), null];
    }
  }

  async function loadRecords(refresh = false) {
    if (rec.data && !refresh) return rec.data;
    if (rec.loading && !refresh) return rec.loading;
    const url = RECORDS_SRC ? `${RECORDS_SRC}?t=${Date.now()}` : `/api/records${refresh ? "?refresh=1" : ""}`;
    rec.loading = (async () => {
      const res = await fetch(url, { headers: { Accept: "application/json" } });
      const body = await res.json().catch(() => ({}));
      if (res.status === 401 && body.reauth) { window.location.href = "/login"; return null; }
      if (!res.ok) throw new Error(body.error || `Request failed (${res.status})`);
      rec.data = body;
      return body;
    })();
    try { return await rec.loading; } finally { rec.loading = null; }
  }

  async function showRecords(sport, refresh = false) {
    const panel = $(`#panel-${sport}`);
    const errBox = $(".records-error", panel);
    errBox.hidden = true;
    if (!rec.data || refresh) {
      $(".records-totals", panel).replaceChildren(...Array.from({ length: 4 }, () => el("div", "skeleton")));
      $(".records-sub", panel).textContent = "Going through your whole activity history…";
    }
    try {
      const data = await loadRecords(refresh);
      if (!data || currentTab() !== sport) return;
      renderRecords(sport, data);
    } catch (err) {
      errBox.replaceChildren(el("span", "status-icon", "!"), el("span", null, `Couldn't load your records: ${err.message}`));
      errBox.hidden = false;
      $(".records-sub", panel).textContent = "";
      $(".records-totals", panel).replaceChildren();
    } finally {
      $(".records-totals", panel).setAttribute("aria-busy", "false");
    }
  }

  function renderRecords(sport, data) {
    rec.charts.forEach((c) => c.destroy());
    rec.charts = [];
    const panel = $(`#panel-${sport}`);
    const d = data[sport];
    const noun = sport === "running" ? "runs" : "rides";
    if (!d || !d.totals.count) {
      const msg = data.errors && data.errors[sport] ? `Couldn't load your ${noun}: ${data.errors[sport]}` : `No ${noun} found in your Garmin history.`;
      $(".records-sub", panel).textContent = "";
      $(".records-totals", panel).replaceChildren();
      $(".records-grid", panel).replaceChildren(el("div", "empty", msg));
      panel.querySelectorAll(".grid").forEach((g) => { g.hidden = true; });
      return;
    }
    panel.querySelectorAll(".grid").forEach((g) => { g.hidden = false; });
    $(".records-sub", panel).textContent = `All time, from ${fmtInt(d.totals.count)} ${noun} since ${d.totals.since}`;

    // Totals
    $(".records-totals", panel).replaceChildren(
      tile({ label: sport === "running" ? "Runs" : "Rides", value: fmtInt(d.totals.count), sub: `since ${d.totals.since}` }),
      tile({ label: "Total distance", value: fmtDistLong(d.totals.distanceM) }),
      tile({ label: "Total time", value: fmtInt(d.totals.seconds / 3600), unit: "h" }),
      tile({ label: "Total climbing", value: fmtClimb(d.totals.elevationGain) }),
    );

    // Record cards
    const grid = $(".records-grid", panel);
    grid.replaceChildren(...d.records.map((r) => {
      const card = el("article", "record");
      const [main, sub] = recordValue(r);
      card.append(el("div", "record-label", r.label), el("div", "record-value", main));
      if (sub) card.append(el("div", "record-sub", sub));
      const meta = el("div", "record-meta");
      meta.append(garminLink(r, r.activityName), document.createTextNode(` · ${recDate(r.date)}`));
      card.append(meta);
      if (r.estimated) card.append(el("div", "record-note", "From the run's average pace (older watch, no split data)"));
      return card;
    }));

    const p = palette();
    // Main chart: fastest 5 km per year, or the power curve.
    if (sport === "running") {
      const years = d.byYear.filter((y) => y.best5kSec);
      const card = $('[data-rchart="best5k"]', panel);
      const cfg = {
        type: "line",
        data: { labels: years.map((y) => y.year), datasets: [line("Fastest 5 km", years.map((y) => y.best5kSec), p.s1, { pointRadius: 4, pointBackgroundColor: p.s1, pointBorderColor: p.surface, pointBorderWidth: 2, spanGaps: false })] },
        options: baseOptions(p, { tooltipLabel: (c) => ` ${fmtTime(c.parsed.y)} (${fmtPace(c.parsed.y / 5000)})` }),
      };
      cfg.options.scales.y.ticks.callback = (v) => fmtTime(v);
      mountRecordChart(card, {
        config: cfg,
        table: { columns: ["Year", "Fastest 5 km", "Pace"], rows: years.map((y) => [y.year, fmtTime(y.best5kSec), fmtPace(y.best5kSec / 5000)]) },
        emptyText: "No 5 km efforts recorded",
      });
    } else {
      const card = $('[data-rchart="power"]', panel);
      const pc = d.powerCurve;
      const cfg = {
        type: "line",
        data: { datasets: [line("Best power", pc.map((x) => ({ x: x.seconds, y: x.watts })), p.s2, { pointRadius: 3, pointBackgroundColor: p.s2, tension: 0.2, fill: { target: "origin", above: wash(p.s2, 0.1) } })] },
        options: baseOptions(p, { tooltipLabel: (c) => ` ${fmtInt(c.parsed.y)} W`, yMin: 0 }),
      };
      cfg.options.scales.x = {
        type: "logarithmic", grid: { display: false }, border: { color: p.axis },
        min: pc.length ? pc[0].seconds : 1, max: pc.length ? pc[pc.length - 1].seconds : 3600,
        afterBuildTicks: (axis) => { axis.ticks = pc.filter((x) => [5, 10, 30, 60, 300, 1200, 3600, 18000].includes(x.seconds)).map((x) => ({ value: x.seconds })); },
        ticks: { color: p.text, maxRotation: 0, autoSkip: true, autoSkipPadding: 10, callback: (v) => fmtPowerDur(v) },
      };
      cfg.options.plugins.tooltip.callbacks.title = (items) => fmtPowerDur(items[0].parsed.x);
      cfg.options.scales.y.beginAtZero = true;
      mountRecordChart(card, {
        config: cfg,
        table: { columns: ["Duration", "Best power", "Ride", "Date"], rows: pc.map((x) => [fmtPowerDur(x.seconds), `${fmtInt(x.watts)} W`, x.activityName, recDate(x.date)]) },
        emptyText: "No rides with a power meter",
      });
    }

    // Distance per year
    const yearsCard = $('[data-rchart="years"]', panel);
    const toUnit = (m) => Math.round(units() === "imperial" ? m / 1609.344 : m / 1000);
    const unitName = units() === "imperial" ? "mi" : "km";
    mountRecordChart(yearsCard, {
      config: {
        type: "bar",
        data: { labels: d.byYear.map((y) => y.year), datasets: [bar("Distance", d.byYear.map((y) => toUnit(y.distanceM)), p.s1)] },
        options: baseOptions(p, { tooltipLabel: (c) => ` ${fmtInt(c.parsed.y)} ${unitName} · ${fmtInt(d.byYear[c.dataIndex].count)} ${noun}` }),
      },
      table: { columns: ["Year", sport === "running" ? "Runs" : "Rides", `Distance (${unitName})`], rows: d.byYear.map((y) => [y.year, fmtInt(y.count), fmtInt(toUnit(y.distanceM))]) },
    });

    // Top 10 table
    const top = $(".records-top", panel);
    $("h3", top).textContent = sport === "running" ? "Top 10 fastest 5 km" : "Top 10 longest rides";
    $("p", top).textContent = sport === "running" ? "Best 5 km effort within each run" : "Outdoor rides, by distance";
    const body = $(".card-body", top);
    if (!d.top.length) { body.replaceChildren(el("div", "empty", "Nothing to rank yet")); return; }
    const table = sport === "running"
      ? buildTable(["#", "Run", "Date", "5 km time", "Pace", "Run distance"], d.top.map((t) => [t.rank, "", recDate(t.date), fmtTime(t.seconds), fmtPace(t.seconds / 5000), fmtDist(t.distanceM)]))
      : buildTable(["#", "Ride", "Date", "Distance", "Time", "Climbing"], d.top.map((t) => [t.rank, "", recDate(t.date), fmtDist(t.distanceM), fmtHM(t.seconds), fmtClimb(t.elevationGain)]));
    table.querySelectorAll("tbody tr").forEach((tr, i) => {
      tr.children[1].replaceChildren(garminLink(d.top[i], d.top[i].activityName));
      [1, 2].forEach((c) => tr.children[c].classList.remove("num"));
    });
    table.querySelectorAll("thead th").forEach((th, i) => { if (i === 1 || i === 2) th.classList.remove("num"); });
    body.replaceChildren(table);

    const notes = sport === "running"
      ? "Treadmill runs, and activities whose numbers can't be a run (ski days, rides saved as runs, a watch left recording), are left out."
      : "E-bike rides are left out. Indoor rides count for power but not for distance or speed. Rides with impossible speeds or power-meter spikes are ignored.";
    $(".records-note", panel).textContent = `${notes} Records are computed from Garmin's best efforts within each activity. Updated ${new Date(data.fetchedAt).toLocaleString()}.`;
  }

  function mountRecordChart(card, opts) {
    const before = state.charts.length;
    mountChart(card, opts);
    // mountChart registers in state.charts; move it to the records list so health re-renders leave it alone.
    rec.charts.push(...state.charts.splice(before));
  }

  // ------------------------------------------------------------------ 5 years tab
  const HISTORY_SRC = document.body.dataset.historySrc || null;
  const yrs = { data: null, loading: null, charts: [] };
  const monthLabel = (ym, long = false) => new Date(`${ym}-15T12:00:00Z`).toLocaleDateString(undefined, { month: long ? "long" : "short", year: "numeric", timeZone: "UTC" });
  const monthRange = (a, b) => (a === b ? monthLabel(a) : `${monthLabel(a)} – ${monthLabel(b)}`);

  // Values arrive in metric units: km, hours, W, s/km, kg.
  function fmtMetric(m, v, withUnit = true) {
    if (v == null) return "–";
    const imp = units() === "imperial";
    switch (m.kind) {
      case "distance": return `${fmtInt(imp ? v / 1.609344 : v)}${withUnit ? (imp ? " mi" : " km") : ""}`;
      case "hours": return `${nf1.format(v)}${withUnit ? " h" : ""}`;
      case "power": return `${fmtInt(v)}${withUnit ? " W" : ""}`;
      case "pace": return withUnit ? fmtPace(v / 1000) : fmtTime(v * (imp ? 1.609344 : 1));
      case "weight": return `${nf1.format(imp ? v * 2.20462 : v)}${withUnit ? (imp ? " lb" : " kg") : ""}`;
      default: return `${(v >= 100 ? nf0 : nf1).format(v)}${withUnit && m.unit ? ` ${m.unit}` : ""}`;
    }
  }
  const chartValue = (m, v) => {
    if (v == null) return null;
    const imp = units() === "imperial";
    if (m.kind === "distance") return Math.round((imp ? v / 1.609344 : v) * 10) / 10;
    if (m.kind === "pace") return Math.round(v * (imp ? 1.609344 : 1));
    if (m.kind === "weight") return Math.round((imp ? v * 2.20462 : v) * 10) / 10;
    return v;
  };
  const perMonth = (m) => (m.combine === "sum" ? " a month" : "");

  async function loadHistory(refresh = false) {
    if (yrs.data && !refresh) return yrs.data;
    if (yrs.loading && !refresh) return yrs.loading;
    const url = HISTORY_SRC ? `${HISTORY_SRC}?t=${Date.now()}` : `/api/history${refresh ? "?refresh=1" : ""}`;
    yrs.loading = (async () => {
      const res = await fetch(url, { headers: { Accept: "application/json" } });
      const body = await res.json().catch(() => ({}));
      if (res.status === 401 && body.reauth) { window.location.href = "/login"; return null; }
      if (!res.ok) throw new Error(body.error || `Request failed (${res.status})`);
      yrs.data = body;
      return body;
    })();
    try { return await yrs.loading; } finally { yrs.loading = null; }
  }

  async function showYears(refresh = false) {
    const panel = $("#panel-years");
    $(".years-error", panel).hidden = true;
    if (!yrs.data || refresh) {
      $(".years-tiles", panel).replaceChildren(...Array.from({ length: 6 }, () => el("div", "skeleton")));
      $(".years-sub", panel).textContent = STATIC_SRC ? "" : "Reading five years of Garmin data. This can take a couple of minutes the first time…";
    }
    try {
      const data = await loadHistory(refresh);
      if (!data || currentTab() !== "years") return;
      renderYears(data);
    } catch (err) {
      const box = $(".years-error", panel);
      box.replaceChildren(el("span", "status-icon", "!"), el("span", null, `Couldn't load your 5-year history: ${err.message}`));
      box.hidden = false;
      $(".years-sub", panel).textContent = "";
      $(".years-tiles", panel).replaceChildren();
    } finally {
      $(".years-tiles", panel).setAttribute("aria-busy", "false");
    }
  }

  function changeNode(m) {
    const n = el("div", "tile-sub");
    const pct = m.changePct;
    if (pct != null && Math.abs(pct) < 2) { n.textContent = "About the same"; return n; }
    const up = m.change > 0;
    const cls = m.better == null ? "" : (up === (m.better === "higher") ? "delta-good" : "delta-bad");
    const diff = m.kind === "pace" ? fmtTime(Math.abs(m.change) * (units() === "imperial" ? 1.609344 : 1)) : fmtMetric(m, Math.abs(m.change));
    n.append(el("span", cls, `${up ? "▲" : "▼"} ${diff}${pct != null ? ` (${Math.abs(pct) >= 10 ? nf0.format(Math.abs(pct)) : nf1.format(Math.abs(pct))}%)` : ""}`));
    if (m.kind === "pace") n.append(up ? " slower" : " faster");
    return n;
  }

  function renderYears(data) {
    yrs.charts.forEach((c) => c.destroy());
    yrs.charts = [];
    const panel = $("#panel-years");
    const months = data.months || [];
    if (!data.metrics || !data.metrics.length) {
      $(".years-sub", panel).textContent = "";
      $(".years-tiles", panel).replaceChildren(el("div", "empty", "Not enough history yet. Each measure needs at least 3 months of data."));
      $(".years-grid", panel).replaceChildren();
      return;
    }
    $(".years-sub", panel).textContent = `${monthRange(months[0], months[months.length - 1])}, month by month`;

    $(".years-tiles", panel).replaceChildren(...data.metrics.map((m) => {
      const t = tile({ label: `${m.label}${perMonth(m)}`, value: fmtMetric(m, m.now) });
      t.classList.add("years-tile");
      t.append(changeNode(m),
        el("div", "tile-sub", `${monthRange(m.nowFrom, m.nowTo)} vs ${monthRange(m.thenFrom, m.thenTo)} (${fmtMetric(m, m.then)})`));
      return t;
    }));

    const p = palette();
    const grid = $(".years-grid", panel);
    grid.replaceChildren();
    data.metrics.forEach((m, idx) => {
      // Start each chart at its first month with data, so short histories aren't squashed.
      const first = m.values.findIndex((v) => v != null);
      const ms = months.slice(first);
      const vals = m.values.slice(first).map((v) => chartValue(m, v));
      const trend = m.trend.slice(first).map((v) => chartValue(m, v));
      const partialIdx = data.lastMonthPartial && m.combine === "sum" ? ms.length - 1 : -1;
      const card = el("article", "card");
      const head = el("header");
      head.append(el("h3", null, `${m.label}${perMonth(m)}`),
        el("p", "muted", `${m.combine === "sum" ? "Monthly total" : m.combine === "max" ? "Best in each month" : "Monthly average"}${m.kind === "pace" ? " (lower is faster)" : ""} · since ${monthLabel(ms[0])}`));
      card.append(head);
      grid.append(card);
      const color = idx % 2 ? p.s2 : p.s1;
      const isBar = m.combine === "sum";
      const monthly = isBar
        ? bar("Monthly", vals, vals.map((_, i) => (i === partialIdx ? wash(color, 0.35) : color)), { maxBarThickness: 14 })
        : line("Monthly", vals, color, { showLine: false, pointRadius: 3, pointBackgroundColor: color, spanGaps: false });
      const trendDs = line("6-month average", trend, isBar ? p.ink : color, { borderWidth: 2.5, spanGaps: false, order: -1 });
      const opts = baseOptions(p, {
        tooltipLabel: (c) => ` ${c.dataset.label}: ${c.raw == null ? "–" : (m.kind === "pace" ? fmtTime(c.raw) : nf1.format(c.raw))}${c.dataIndex === partialIdx && c.datasetIndex === 0 ? " (month so far)" : ""}`,
        xTicks: { callback: (v, i) => { const ym = ms[i]; return ms.length > 14 ? (ym.endsWith("-01") ? ym.slice(0, 4) : "") : monthLabel(ym).replace(/ \d{4}$/, ""); }, autoSkip: ms.length <= 14 },
      });
      opts.scales.y.ticks.callback = m.kind === "pace" ? (v) => fmtTime(v) : (v) => (Math.abs(v) < 20 && !Number.isInteger(v) ? nf1 : nf0).format(v);
      if (!isBar) { opts.scales.y.beginAtZero = false; opts.scales.y.grace = "10%"; }
      opts.plugins.tooltip.callbacks.title = (items) => monthLabel(ms[items[0].dataIndex], true);
      const before = state.charts.length;
      mountChart(card, {
        config: { type: isBar ? "bar" : "line", data: { labels: ms, datasets: [monthly, trendDs] }, options: opts },
        legend: [{ label: isBar ? "Monthly total" : "Monthly value", color }, { label: "6-month average", color: isBar ? p.ink : color, kind: "line" }],
        table: { columns: ["Month", m.label, "6-month average"], rows: ms.map((ym, i) => [monthLabel(ym) + (i === partialIdx ? " (so far)" : ""), fmtMetric(m, m.values[first + i]), fmtMetric(m, m.trend[first + i])]) },
      });
      yrs.charts.push(...state.charts.splice(before));
    });

    const notes = [];
    if (data.lastMonthPartial) notes.push(`${monthLabel(months[months.length - 1], true)} isn't over, so its totals are shown faded and left out of the averages.`);
    notes.push("Health measures appear from when your watch recorded them most days of a month. Training uses the same checks as the records tabs.");
    if (data.fetchedAt) notes.push(`Updated ${new Date(data.fetchedAt).toLocaleString()}.`);
    $(".years-note", panel).textContent = notes.join(" ");
  }

  // ------------------------------------------------------------------ Shux Calendar
  const CALENDAR_SRC = document.body.dataset.calendarSrc || null;
  const PLAN_SRC = document.body.dataset.planSrc || null;
  const PLAN_KEY = "shux-plan-v1";
  const CAL_READONLY = !!STATIC_SRC;  // the published site shows the plan from plan.json; editing is app-only
  const cal = { month: null, activities: null, published: [], plan: null, loading: null, loaded: false };

  const SPORTS = {
    running: { label: "Running", short: "Run", cat: "running", var: "--series-1" },
    cycling: { label: "Cycling", short: "Ride", cat: "cycling", var: "--series-2" },
    swimming: { label: "Swimming", short: "Swim", cat: "swimming", var: "--series-3" },
    strength: { label: "Strength", short: "Gym", cat: "strength", var: "--series-4" },
    walking: { label: "Walking", short: "Walk", cat: "walking", var: "--muted-series" },
    yoga: { label: "Yoga", short: "Yoga", cat: "yoga", var: "--series-5" },
  };
  const sportColor = (key) => css((SPORTS[key] || SPORTS.strength).var);
  const catToSport = (c) => Object.keys(SPORTS).find((k) => SPORTS[k].cat === c) || "strength";

  const isoOf = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  const todayISO = () => isoOf(new Date());
  const firstOfMonth = (d) => new Date(d.getFullYear(), d.getMonth(), 1);
  const addMonths = (d, n) => new Date(d.getFullYear(), d.getMonth() + n, 1);
  const uid = () => `s${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;

  // ---- plan storage: a browser working copy, seeded from the published plan.json ----
  function readStored() {
    try { const r = localStorage.getItem(PLAN_KEY); return r ? JSON.parse(r) : null; } catch (e) { return null; }
  }
  function writeStored(sessions) {
    cal.plan = sessions;
    try { localStorage.setItem(PLAN_KEY, JSON.stringify(sessions)); } catch (e) { /* private mode: in-memory only */ }
  }
  function normSession(s) {
    if (!s || !s.date || !/^\d{4}-\d{2}-\d{2}$/.test(s.date)) return null;
    return {
      id: s.id || uid(), date: s.date,
      sport: SPORTS[s.sport] ? s.sport : catToSport(s.sport),
      title: String(s.title || "").slice(0, 80),
      notes: String(s.notes || "").slice(0, 500),
      // other sports that also complete this session (e.g. a run instead of a ride)
      alt: Array.isArray(s.alt) ? s.alt.filter((x) => SPORTS[x]) : [],
      km: s.km != null && s.km !== "" ? Number(s.km) : null,
      min: s.min != null && s.min !== "" ? Number(s.min) : null,
    };
  }
  const parsePlan = (raw) => (Array.isArray(raw) ? raw : (raw && raw.sessions) || []).map(normSession).filter(Boolean);

  // ---- reshuffling: on the published site, moved sessions are kept per device as
  // {"<original date>|<title>": "<new date>"} and applied on top of plan.json ----
  // ---- cross-device sync ----
  // Ticks, moved sessions and gym logs live in one map per kind, {key: {..., t: ms}}, kept in
  // localStorage and mirrored to sync/sync.json in the site's GitHub repo. Every device reads it;
  // a device with a GitHub token (Contents read/write on this repo only) also writes it.
  // Merging is per key, newest change wins, so devices never overwrite each other's work.
  const SYNC_REPO = document.body.dataset.syncRepo || "";
  const SYNC_PATH = "sync/sync.json";
  const SYNC_KEY = "shux-sync-v1", TOKEN_KEY = "shux-gh-token";
  const SYNC_KINDS = ["ticks", "moves", "gym", "notes", "added", "hidden"];
  const emptySync = () => Object.fromEntries(SYNC_KINDS.map((k) => [k, {}]));
  const sync = { data: emptySync(), sha: null, last: 0, status: "", busy: null, timer: null, dirty: false };
  (function loadSyncLocal() {
    try {
      const raw = JSON.parse(localStorage.getItem(SYNC_KEY) || "null");
      if (raw && typeof raw === "object") { SYNC_KINDS.forEach((k) => { sync.data[k] = raw[k] || {}; }); sync.dirty = !!raw.dirty; return; }
    } catch (e) { /* fall through to migration */ }
    // one-off migration from the per-device stores
    const now = Date.now();
    try { (JSON.parse(localStorage.getItem("shux-ticks-v1") || "[]") || []).forEach((k) => { sync.data.ticks[k] = { on: true, t: now }; }); } catch (e) { /* none */ }
    try { Object.entries(JSON.parse(localStorage.getItem("shux-moves-v1") || "{}") || {}).forEach(([k, to]) => { sync.data.moves[k] = { to, t: now }; }); } catch (e) { /* none */ }
    try { ((JSON.parse(localStorage.getItem("shux-gym-v1") || "null") || {}).sessions || []).forEach((x) => { sync.data.gym[`${x.date}|${x.session}`] = { s: x, t: now }; }); } catch (e) { /* none */ }
    sync.dirty = Object.keys(sync.data.ticks).length + Object.keys(sync.data.moves).length + Object.keys(sync.data.gym).length > 0;
    saveSyncLocal();
  })();
  function saveSyncLocal() {
    try { localStorage.setItem(SYNC_KEY, JSON.stringify({ ...sync.data, dirty: sync.dirty })); } catch (e) { /* private mode */ }
  }
  function syncSet(kind, key, value, save = true) {
    sync.data[kind][key] = { ...value, t: Date.now() };
    sync.dirty = true;
    if (save) syncSaved();
  }
  function syncSaved() { saveSyncLocal(); scheduleSync(); }
  function scheduleSync() { clearTimeout(sync.timer); sync.timer = setTimeout(() => runSync(), 1200); }
  const ghToken = () => { try { return localStorage.getItem(TOKEN_KEY) || ""; } catch (e) { return ""; } };
  function mergeSync(a, b) {
    const out = {};
    SYNC_KINDS.forEach((kind) => {
      const m = { ...(a[kind] || {}) };
      Object.entries(b[kind] || {}).forEach(([k, v]) => { if (!m[k] || (v && v.t >= (m[k].t || 0))) m[k] = v; /* b (this device) wins ties */ });
      out[kind] = m;
    });
    return out;
  }
  const b64enc = (str) => btoa(unescape(encodeURIComponent(str)));
  const b64dec = (str) => decodeURIComponent(escape(atob(str.replace(/\s/g, ""))));
  async function ghFetch(method, body) {
    const headers = { Accept: "application/vnd.github+json" };
    const tok = ghToken();
    if (tok) headers.Authorization = `Bearer ${tok}`;
    if (body) headers["Content-Type"] = "application/json";
    const url = `https://api.github.com/repos/${SYNC_REPO}/contents/${SYNC_PATH}${method === "GET" ? `?ref=main&t=${Date.now()}` : ""}`;
    return fetch(url, { method, headers, body: body ? JSON.stringify(body) : undefined, cache: "no-store" });
  }
  async function runSync() {
    if (!SYNC_REPO) return;
    if (sync.busy) { sync.again = true; return sync.busy; }
    sync.busy = (async () => {
      try {
        for (let attempt = 0; attempt < 3; attempt++) {
          const res = await ghFetch("GET");
          let remote = emptySync(), sha = null;
          if (res.ok) { const j = await res.json(); sha = j.sha; try { remote = { ...emptySync(), ...(JSON.parse(b64dec(j.content || "")) || {}) }; } catch (e) { /* bad file: rewrite it */ } }
          else if (res.status === 401) throw new Error("the GitHub token was refused. Check it in Sync.");
          else if (res.status !== 404) throw new Error(`GitHub said ${res.status}`);
          const merged = mergeSync(remote, sync.data);
          const changedLocal = JSON.stringify(merged) !== JSON.stringify(sync.data);
          sync.data = merged;
          const needPush = sync.dirty && JSON.stringify(mergeSync(remote, {})) !== JSON.stringify(merged);
          if (!needPush) { sync.dirty = false; saveSyncLocal(); sync.status = "ok"; if (changedLocal) syncRerender(); break; }
          if (!ghToken()) { saveSyncLocal(); sync.status = "readonly"; if (changedLocal) syncRerender(); break; }
          const put = await ghFetch("PUT", { message: "Sync calendar, gym log and day notes", content: b64enc(JSON.stringify(merged)), branch: "main", ...(sha ? { sha } : {}) });
          if (put.status === 409 || put.status === 422) continue;          // someone else wrote first: merge again
          if (put.status === 401 || put.status === 403) throw new Error("the GitHub token can't write to the repo. Check its permissions in Sync.");
          if (!put.ok) throw new Error(`GitHub said ${put.status}`);
          sync.dirty = false; saveSyncLocal(); sync.status = "ok"; if (changedLocal) syncRerender();
          break;
        }
        sync.last = Date.now();
      } catch (e) {
        sync.status = `error: ${e.message}`;
      } finally {
        const again = sync.again; sync.busy = null; sync.again = false;
        renderSyncBadge();
        if (again) scheduleSync();
      }
    })();
    return sync.busy;
  }
  function syncRerender() {
    try {
      if (cal.loaded) { cal.plan = CAL_READONLY ? composePlan() : cal.plan; if (currentTab() === "calendar") renderCalendar(); }
      if (gym.loaded) { gym.log = allGymLog(); if (currentTab() === "gym") renderGym(); }
    } catch (e) { /* nothing rendered yet */ }
  }
  function renderSyncBadge() {
    const btn = $("#sync-btn");
    if (!btn) return;
    btn.hidden = !SYNC_REPO;
    const st = sync.status;
    btn.dataset.state = st.startsWith("error") ? "error" : !ghToken() ? "readonly" : st === "ok" ? "ok" : "idle";
    btn.title = st.startsWith("error") ? `Sync problem: ${st.slice(7)}` : !ghToken() ? "This device reads synced ticks but can't send its own yet" : "Ticks, moves, gym logs and day notes are synced";
  }
  function openSyncDialog() {
    let dlg = $("#sync-dialog");
    if (!dlg) {
      dlg = el("dialog", "cal-dialog sync-dialog"); dlg.id = "sync-dialog";
      const form = el("form"); form.method = "dialog";
      form.append(el("h3", null, "Sync across devices"));
      form.append(el("p", "small sync-state"));
      const help = el("div", "small muted sync-help");
      help.innerHTML = `Ticks, moved sessions, gym logs and day notes sync through your GitHub repo. Every device can <b>see</b> them; to <b>send</b> changes from this device, paste a GitHub token once:<ol>
        <li>On GitHub: Settings → Developer settings → Fine-grained tokens → <a href="https://github.com/settings/personal-access-tokens/new" target="_blank" rel="noopener">Generate new token</a>.</li>
        <li>Repository access: <b>Only select repositories</b> → <b>${SYNC_REPO.split("/")[1] || "this repo"}</b>.</li>
        <li>Permissions → Repository → <b>Contents: Read and write</b>. Nothing else.</li>
        <li>Copy the token and paste it below. It stays on this device only.</li></ol>`;
      form.append(help);
      const lab = el("label", null, "GitHub token");
      const inp = el("input"); inp.type = "password"; inp.id = "sync-token"; inp.autocomplete = "off"; inp.placeholder = "github_pat_…";
      lab.append(inp); form.append(lab);
      const actions = el("div", "cal-form-actions");
      const remove = el("button", "btn btn-ghost", "Remove token"); remove.type = "button";
      const now = el("button", "btn btn-ghost", "Sync now"); now.type = "button";
      const save = el("button", "btn btn-primary", "Save"); save.type = "button";
      actions.append(remove, el("span", "spacer"), now, save);
      form.append(actions); dlg.append(form); document.body.append(dlg);
      dlg.addEventListener("click", (e) => { if (e.target === dlg) dlg.close(); });
      remove.addEventListener("click", () => { try { localStorage.removeItem(TOKEN_KEY); } catch (e) { /* */ } inp.value = ""; renderSyncState(); renderSyncBadge(); });
      now.addEventListener("click", async () => { sync.dirty = true; await runSync(); renderSyncState(); });
      save.addEventListener("click", async () => {
        const v = inp.value.trim();
        if (v) { try { localStorage.setItem(TOKEN_KEY, v); } catch (e) { /* */ } }
        inp.value = ""; sync.dirty = true; await runSync(); renderSyncState();
      });
    }
    renderSyncState();
    dlg.showModal();
  }
  function renderSyncState() {
    const p = $("#sync-dialog .sync-state");
    if (!p) return;
    const st = sync.status;
    const when = sync.last ? ` Last synced ${new Date(sync.last).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}.` : "";
    p.textContent = st.startsWith("error") ? `⚠ Sync problem: ${st.slice(7)}`
      : ghToken() ? `✓ This device sends and receives ticks, moves, gym logs and day notes.${when}`
      : `This device receives synced ticks but can't send its own yet.${when}`;
  }

  // Sessions ticked off by hand (e.g. a gym session you didn't record anywhere): "<date>|<title>".
  const TICKS_KEY = "shux-ticks-v1";
  const tickKey = (s) => `${s.date}|${s.title}`;
  function readTicks() {
    return new Set(Object.entries(sync.data.ticks).filter(([, v]) => v && v.on).map(([k]) => k));
  }
  function setTick(session, on) {
    syncSet("ticks", tickKey(session), { on: !!on });
    renderCalendar();
  }
  // Day notes (sauna, work hours, anything): {"<date>": {text, wf, wt}} in the sync store.
  function readDayNote(iso) {
    const v = sync.data.notes[iso];
    return v ? { text: v.text || "", wf: v.wf || "", wt: v.wt || "" } : { text: "", wf: "", wt: "" };
  }
  function writeDayNote(iso, note) {
    const cur = readDayNote(iso);
    const next = { text: (note.text || "").slice(0, 500), wf: note.wf || "", wt: note.wt || "" };
    if (cur.text === next.text && cur.wf === next.wf && cur.wt === next.wt) return;
    syncSet("notes", iso, next);
    renderCalendar();
  }
  const fmtHHMM = (t) => { const [h, m] = t.split(":").map(Number); return m ? `${h}:${String(m).padStart(2, "0")}` : String(h); };
  function workLabel(n) { return n.wf || n.wt ? `💼 ${n.wf ? fmtHHMM(n.wf) : "?"}–${n.wt ? fmtHHMM(n.wt) : "?"}` : ""; }
  function dayNoteChip(iso) {
    const n = readDayNote(iso);
    const work = workLabel(n), text = n.text.trim();
    if (!work && !text) return null;
    const box = el("div", "cal-daynote");
    if (work) box.append(el("span", "cal-daynote-work", work));
    if (text) box.append(el("span", "cal-daynote-text", text));
    box.title = [work, text].filter(Boolean).join("\n");
    return box;
  }
  function dayNoteEditor(iso) {
    const n = readDayNote(iso);
    const wrap = el("div", "cal-daynote-edit");
    wrap.append(el("div", "cal-daynote-head", "Day notes"));
    const ta = el("textarea"); ta.rows = 3; ta.maxLength = 500; ta.value = n.text;
    ta.placeholder = "Sauna, how you felt, sleep, anything…"; ta.setAttribute("aria-label", "Day notes");
    const work = el("div", "cal-daynote-work-row");
    const wf = el("input"); wf.type = "time"; wf.value = n.wf; wf.setAttribute("aria-label", "Work from");
    const wt = el("input"); wt.type = "time"; wt.value = n.wt; wt.setAttribute("aria-label", "Work until");
    const clr = el("button", "btn btn-ghost cal-quick", "Clear"); clr.type = "button";
    clr.addEventListener("click", () => { wf.value = ""; wt.value = ""; save(); });
    work.append(el("span", null, "💼 Work"), wf, el("span", null, "to"), wt, clr);
    const status = el("div", "small muted cal-daynote-status", "");
    function save() {
      writeDayNote(iso, { text: ta.value, wf: wf.value, wt: wt.value });
      status.textContent = SYNC_REPO && ghToken() ? "Saved and synced." : "Saved on this device.";
    }
    let tmr = null;
    ta.addEventListener("input", () => { clearTimeout(tmr); tmr = setTimeout(save, 700); });
    ta.addEventListener("blur", () => { clearTimeout(tmr); save(); });
    wf.addEventListener("change", save); wt.addEventListener("change", save);
    wrap.append(ta, work, status);
    wrap._flush = () => { clearTimeout(tmr); save(); };
    return wrap;
  }
  const MOVES_KEY = "shux-moves-v1";
  const moveKey = (s) => `${s.origDate || s.date}|${s.title}`;
  function readMoves() {
    const m = {};
    Object.entries(sync.data.moves).forEach(([k, v]) => { if (v && v.to) m[k] = v.to; });
    return m;
  }
  function writeMoves(m) {
    const cur = readMoves();
    Object.keys(cur).forEach((k) => { if (!(k in m)) syncSet("moves", k, { to: null }, false); });
    Object.entries(m).forEach(([k, to]) => { if (cur[k] !== to) syncSet("moves", k, { to }, false); });
    syncSaved();
  }
  function applyMoves(sessions) {
    const m = readMoves();
    return sessions.map((s) => {
      const k = `${s.date}|${s.title}`;
      const to = m[k];
      return to && /^\d{4}-\d{2}-\d{2}$/.test(to) && to !== s.date ? { ...s, origDate: s.date, date: to } : s;
    });
  }
  // Sessions you add on the site, and planned sessions you delete, live in the sync store too.
  function readAdded() {
    return Object.entries(sync.data.added || {})
      .filter(([, v]) => v && v.s && !v.del)
      .map(([id, v]) => { const n = normSession(v.s); return n ? { ...n, id, added: true } : null; })
      .filter(Boolean);
  }
  const isHidden = (s) => { const v = (sync.data.hidden || {})[moveKey(s)]; return !!(v && v.on); };
  function composePlan() {
    return applyMoves(cal.published.concat(readAdded())).filter((s) => s.added || !isHidden(s));
  }
  function deletePlanned(session) {
    const what = session.title || SPORTS[session.sport].label;
    if (!confirm(`Delete “${what}” on ${fmtDay(session.date)}?`)) return false;
    if (session.added) syncSet("added", session.id, { del: true });
    else syncSet("hidden", moveKey(session), { on: true });
    cal.plan = composePlan();
    renderCalendar();
    return true;
  }
  function restoreDeleted() {
    Object.entries(sync.data.hidden || {}).forEach(([k, v]) => { if (v && v.on) syncSet("hidden", k, { on: false }, false); });
    syncSaved();
    cal.plan = composePlan();
    renderCalendar();
  }
  function moveSession(session, toIso) {
    const m = readMoves();
    const k = moveKey(session);
    if (toIso === (session.origDate || session.date)) delete m[k]; else m[k] = toIso;
    writeMoves(m);
    cal.plan = composePlan();
    cal.moving = null;
    renderCalendar();
  }

  async function loadCalendar(refresh = false) {
    if (cal.loaded && !refresh) return;
    if (cal.loading && !refresh) return cal.loading;
    const actUrl = CALENDAR_SRC ? `${CALENDAR_SRC}?t=${Date.now()}` : `/api/calendar${refresh ? "?refresh=1" : ""}`;
    const planUrl = PLAN_SRC || "plan.json";
    cal.loading = (async () => {
      const [actRes, planRes] = await Promise.all([
        fetch(actUrl, { headers: { Accept: "application/json" } }),
        fetch(`${planUrl}?t=${Date.now()}`, { headers: { Accept: "application/json" } }).catch(() => null),
        loadPublishedGymLog(),
      ]);
      const body = await actRes.json().catch(() => ({}));
      if (actRes.status === 401 && body.reauth) { window.location.href = "/login"; return; }
      if (!actRes.ok) throw new Error(body.error || `Request failed (${actRes.status})`);
      cal.activities = body.activities || [];
      cal.endDate = body.endDate || null;
      cal.fetchedAt = body.fetchedAt;
      try { cal.published = planRes && planRes.ok ? parsePlan(await planRes.json()) : []; } catch (e) { cal.published = []; }
      const stored = CAL_READONLY ? null : readStored();
      cal.plan = stored ? parsePlan(stored) : (CAL_READONLY ? composePlan() : cal.published.slice());
      cal.loaded = true;
    })();
    try { await cal.loading; } finally { cal.loading = null; }
  }

  async function showCalendar(refresh = false) {
    const panel = $("#panel-calendar");
    $(".cal-error", panel).hidden = true;
    if (!cal.month) cal.month = firstOfMonth(new Date());
    if (!cal.loaded || refresh) $(".cal-summary", panel).replaceChildren(...Array.from({ length: 4 }, () => el("div", "skeleton")));
    try {
      await loadCalendar(refresh);
      if (currentTab() !== "calendar") return;
      renderCalendar();
    } catch (err) {
      const box = $(".cal-error", panel);
      box.replaceChildren(el("span", "status-icon", "!"), el("span", null, `Couldn't load your calendar: ${err.message}`));
      box.hidden = false;
    } finally {
      $(".cal-summary", panel).setAttribute("aria-busy", "false");
    }
  }

  // ---- matching planned sessions to Garmin activities ----
  function dayView(iso) {
    const planned = cal.plan.filter((s) => s.date === iso);
    const acts = (cal.activities || []).filter((a) => a.date === iso).slice();
    const gymLog = allGymLog();
    const ticks = readTicks();
    const used = new Set();
    const items = planned.map((s) => {
      const cats = [s.sport, ...(s.alt || [])].map((x) => SPORTS[x].cat);
      const i = acts.findIndex((a, idx) => !used.has(idx) && cats.includes(a.category));
      if (i >= 0) used.add(i);
      let activity = i >= 0 ? acts[i] : null;
      // A Gym A/B session also counts as done if it was logged in the Gym tab that day.
      if (!activity && s.sport === "strength") {
        const m = /gym\s*([ab])\b/i.exec(s.title || "");
        if (m && gymLog.sessions.some((g) => g.date === iso && g.session === m[1].toUpperCase())) {
          activity = { loggedInGym: true, durationSec: (s.min || 0) * 60 };
        }
      }
      if (!activity && ticks.has(tickKey(s))) activity = { ticked: true, durationSec: (s.min || 0) * 60 };
      return { session: s, activity };
    });
    const extras = acts.filter((_, i) => !used.has(i));
    return { items, extras };
  }

  function renderCalendar() {
    const panel = $("#panel-calendar");
    const month = cal.month;
    $("#cal-title").textContent = month.toLocaleDateString(undefined, { month: "long", year: "numeric" });

    const head = $(".cal-weekhead", panel);
    const names = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun", "Week"];
    head.replaceChildren(...names.map((n) => el("div", "cal-weekhead-cell", n)));

    const grid = $(".cal-grid", panel);
    grid.replaceChildren();
    const start = firstOfMonth(month);
    const offset = (start.getDay() + 6) % 7;            // Monday-first
    const gridStart = new Date(start); gridStart.setDate(1 - offset);
    const today = todayISO();
    const end = cal.endDate;                            // completion only known up to here
    let mStat = { planned: 0, done: 0, missed: 0, planKm: 0, doneKm: 0, planMin: 0, doneMin: 0, extras: 0 };
    let wk = null;
    const lastOfMonth = new Date(month.getFullYear(), month.getMonth() + 1, 0);

    for (let i = 0; i < 42; i++) {
      const d = new Date(gridStart); d.setDate(gridStart.getDate() + i);
      if (i % 7 === 0) {
        if (d > lastOfMonth) break;                       // no trailing week wholly in the next month
        wk = { planned: 0, done: 0, planMin: 0, doneMin: 0, load: 0, km: 0 };
      }
      const iso = isoOf(d);
      const inMonth = d.getMonth() === month.getMonth();
      const cell = el("div", "cal-cell");
      cell.setAttribute("role", "gridcell");
      if (!inMonth) cell.classList.add("cal-out");
      if (iso === today) cell.classList.add("cal-today");
      const hd = el("div", "cal-date");
      hd.append(el("span", null, String(d.getDate())));
      if (!CAL_READONLY) {
        const addBtn = el("button", "cal-dayadd", "+");
        addBtn.type = "button"; addBtn.title = "Add a session"; addBtn.setAttribute("aria-label", `Add a session on ${iso}`);
        addBtn.addEventListener("click", (e) => { e.stopPropagation(); openSession({ date: iso }); });
        hd.append(addBtn);
      }
      cell.append(hd);
      const noteChip = dayNoteChip(iso);
      if (noteChip) cell.append(noteChip);

      const { items, extras } = dayView(iso);
      items.forEach(({ session, activity }) => {
        const known = iso <= (end || today);
        const status = activity ? "done" : (known && iso < today ? "missed" : (iso === today ? "today" : "planned"));
        if (inMonth) {
          mStat.planned++; mStat.planKm += session.km || 0; mStat.planMin += session.min || 0;
          if (activity) { mStat.done++; mStat.doneKm += (activity.distanceM || 0) / 1000; mStat.doneMin += (activity.durationSec || 0) / 60; }
          else if (status === "missed") mStat.missed++;
        }
        wk.planned++; wk.planMin += session.min || 0;
        if (activity) { wk.done++; wk.doneMin += (activity.durationSec || 0) / 60; wk.load += activity.load || 0; wk.km += (activity.distanceM || 0) / 1000; }
        cell.append(sessionChip(session, activity, status));
      });
      extras.forEach((a) => {
        if (inMonth) mStat.extras++;
        wk.doneMin += (a.durationSec || 0) / 60; wk.load += a.load || 0; wk.km += (a.distanceM || 0) / 1000;
        cell.append(extraChip(a));
      });

      cell.dataset.iso = iso;
      cell.addEventListener("click", () => {
        if (cal.suppressClick) { cal.suppressClick = false; return; }
        if (cal.moving) { moveSession(cal.moving, iso); return; }
        return CAL_READONLY ? openDay(iso) : openSession({ date: iso });
      });
      if (cal.moving) cell.classList.add("cal-target");
      grid.append(cell);
      if (i % 7 === 6) grid.append(weekCell(wk));
    }

    renderCalSummary(panel, mStat);
    renderMoveBar(panel);
    // On a narrow screen the month scrolls sideways: bring today's column into view once.
    const sc = $(".cal-scroll", panel);
    if (sc && sc.scrollWidth > sc.clientWidth && !cal.scrolledFor) {
      const t = $(".cal-today", grid);
      if (t) { sc.scrollLeft = Math.max(0, t.offsetLeft - 8); cal.scrolledFor = true; }
    }
    const notes = [];
    if (cal.endDate) notes.push(`Completion is known up to ${fmtDay(cal.endDate)} (the data this site was built with).`);
    notes.push(CAL_READONLY
      ? "Tap a day to add a session or notes (sauna, work hours), tick a session off (✓ Done), move it or delete it; or drag a session to another day (on a phone, press and hold it first). Your changes sync across devices. Sessions tick off when an activity of the same sport lands on the day; Gym A/B also tick when you log them in the Gym tab."
      : "Your plan is saved in this browser. Use Export to publish it. Sessions tick off when an activity of the same sport lands on the day; Gym A/B also tick when you log them in the Gym tab.");
    if (cal.fetchedAt) notes.push(`Updated ${new Date(cal.fetchedAt).toLocaleString()}.`);
    $(".cal-note", panel).textContent = notes.join(" ");
  }

  function sessionChip(session, activity, status) {
    const chip = el(CAL_READONLY ? "div" : "button", `cal-chip cal-${status}`);
    if (!CAL_READONLY) chip.type = "button";
    chip.style.setProperty("--sport", sportColor(session.sport));
    const title = session.title || SPORTS[session.sport].label;
    const mark = el("span", "cal-mark", status === "done" ? "✓" : status === "missed" ? "✗" : "○");
    const label = el("span", "cal-chip-label", title);
    chip.append(mark, label);
    const target = [session.km ? fmtDist(session.km * 1000) : null, session.min ? `${session.min}m` : null].filter(Boolean).join(" · ");
    const actual = activity ? [activity.distanceM ? fmtDist(activity.distanceM) : null, activity.durationSec ? fmtHM(activity.durationSec) : null].filter(Boolean).join(" · ") : null;
    const meta = activity ? actual : target;
    if (meta) chip.append(el("span", "cal-chip-meta", meta));
    chip.title = `${SPORTS[session.sport].label}: ${title}${target ? ` (target ${target})` : ""}${activity ? `, done: ${actual}` : status === "missed" ? ", not done" : ""}`;
    chip.style.cursor = "pointer";
    if (session.origDate) chip.classList.add("cal-moved");
    if (cal.moving && cal.moving === session) chip.classList.add("cal-moving");
    if (!CAL_READONLY) chip.addEventListener("click", (e) => { e.stopPropagation(); openSession(session); });
    else if (status !== "done") {
      chip.classList.add("cal-draggable");
      chip.addEventListener("mousedown", (e) => { if (e.button === 0) dragArm(e, session, chip, "mouse"); });
      chip.addEventListener("touchstart", (e) => { if (e.touches.length === 1) dragArm(e.touches[0], session, chip, "touch"); }, { passive: true });
      chip.addEventListener("contextmenu", (e) => e.preventDefault());
    }
    return chip;
  }

  function extraChip(a) {
    const chip = el("div", "cal-chip cal-extra");
    chip.style.cursor = "pointer";
    chip.style.setProperty("--sport", sportColor(catToSport(a.category)));
    // Garmin's default names are "<place> <sport>"; the sport reads better in a small box.
    const label = a.manual ? a.name : (humanize(a.type) || a.name);
    chip.append(el("span", "cal-mark", "✓"), el("span", "cal-chip-label", label));
    const meta = [a.distanceM ? fmtDist(a.distanceM) : null, a.durationSec ? fmtHM(a.durationSec) : null].filter(Boolean).join(" · ");
    if (meta) chip.append(el("span", "cal-chip-meta", meta));
    chip.title = `Unplanned: ${a.name} (${meta})`;
    return chip;
  }

  // ---- TrainingPeaks-style drag: mouse drags straight away; touch needs a short
  // press-and-hold so a normal swipe still scrolls the page ----
  const drag = { armed: null };
  function dragArm(pt, session, chip, kind) {
    dragCancel();
    const d = { session, chip, kind, x0: pt.clientX, y0: pt.clientY, x: pt.clientX, y: pt.clientY, active: false, ghost: null, over: null, timer: null };
    drag.armed = d;
    if (kind === "touch") d.timer = setTimeout(() => dragStart(d), 280);
    const onMove = (e) => {
      const p = kind === "touch" ? e.touches[0] : e;
      if (!p) return;
      d.x = p.clientX; d.y = p.clientY;
      if (!d.active) {
        const moved = Math.hypot(d.x - d.x0, d.y - d.y0);
        if (kind === "touch" && moved > 10) return dragCancel();      // it's a scroll, let it go
        if (kind === "mouse" && moved > 5) dragStart(d);
        if (!d.active) return;
      }
      e.preventDefault();
      dragMove(d);
    };
    const onEnd = () => dragEnd(d);
    d.off = () => {
      clearTimeout(d.timer);
      if (kind === "touch") {
        document.removeEventListener("touchmove", onMove, { passive: false });
        document.removeEventListener("touchend", onEnd); document.removeEventListener("touchcancel", dragCancel);
      } else {
        document.removeEventListener("mousemove", onMove); document.removeEventListener("mouseup", onEnd);
      }
    };
    if (kind === "touch") {
      document.addEventListener("touchmove", onMove, { passive: false });
      document.addEventListener("touchend", onEnd); document.addEventListener("touchcancel", dragCancel);
    } else {
      document.addEventListener("mousemove", onMove); document.addEventListener("mouseup", onEnd);
    }
  }
  function dragStart(d) {
    if (drag.armed !== d || d.active) return;
    d.active = true;
    if (navigator.vibrate) try { navigator.vibrate(12); } catch (e) { /* ignore */ }
    const r = d.chip.getBoundingClientRect();
    const g = el("div", "cal-ghost");
    g.style.setProperty("--sport", sportColor(d.session.sport));
    g.append(el("span", "cal-ghost-title", d.session.title || SPORTS[d.session.sport].label));
    if (d.session.min) g.append(el("span", "cal-ghost-meta", `${d.session.min} min`));
    document.body.append(g);
    d.ghost = g;
    d.dx = Math.min(r.width / 2, 40); d.dy = r.height / 2 + (d.kind === "touch" ? 44 : 0);  // keep it visible above the finger
    d.chip.classList.add("cal-drag-src");
    document.body.classList.add("cal-dragging");
    dragMove(d);
    d.scroller = setInterval(() => {                     // auto-scroll near the top/bottom edge
      if (!d.active) return;
      const edge = 70, h = window.innerHeight;
      if (d.y < edge) window.scrollBy(0, -12); else if (d.y > h - edge) window.scrollBy(0, 12);
      const sc = $(".cal-scroll");
      if (sc) {
        const r = sc.getBoundingClientRect();
        if (d.x < r.left + 40) sc.scrollLeft -= 10; else if (d.x > r.right - 40) sc.scrollLeft += 10;
      }
      dragTarget(d);
    }, 16);
  }
  function dragTarget(d) {
    const hit = document.elementFromPoint(d.x, d.y);
    const cell = hit && hit.closest ? hit.closest(".cal-cell") : null;
    if (cell !== d.over) {
      if (d.over) d.over.classList.remove("cal-drop");
      d.over = cell;
      if (cell) cell.classList.add("cal-drop");
    }
  }
  function dragMove(d) {
    if (d.ghost) {
      const gw = d.ghost.offsetWidth || 160;
      const gx = Math.max(6, Math.min(window.innerWidth - gw - 6, d.x - d.dx));
      d.ghost.style.transform = `translate(${gx}px, ${Math.max(6, d.y - d.dy)}px) rotate(-3deg)`;
    }
    dragTarget(d);
  }
  function dragEnd(d) {
    const target = d.active && d.over ? d.over.dataset.iso : null;
    const wasActive = d.active;
    dragCancel();
    if (wasActive) {
      cal.suppressClick = true;                           // swallow the click that follows the drop
      setTimeout(() => { cal.suppressClick = false; }, 400);
      if (target && target !== d.session.date) moveSession(d.session, target);
    }
  }
  function dragCancel() {
    const d = drag.armed;
    if (!d) return;
    drag.armed = null;
    if (d.off) d.off();
    clearInterval(d.scroller);
    if (d.ghost) d.ghost.remove();
    if (d.over) d.over.classList.remove("cal-drop");
    d.chip.classList.remove("cal-drag-src");
    document.body.classList.remove("cal-dragging");
    d.active = false;
  }

  function weekCell(w) {
    const c = el("div", "cal-week");
    c.append(el("div", "cal-week-title", "Week"));
    const pct = w.planned ? Math.round((w.done / w.planned) * 100) : null;
    const line = (k, v) => { const r = el("div", "cal-week-line"); r.append(el("span", "muted", k), el("strong", null, v)); return r; };
    c.append(
      line("Done", fmtHM(w.doneMin * 60)),
      line("Planned", fmtHM(w.planMin * 60)),
      line("Sessions", `${w.done}/${w.planned}`),
    );
    if (w.km) c.append(line("Distance", fmtDist(w.km * 1000)));
    if (w.load) c.append(line("Load", fmtInt(w.load)));
    if (pct != null) {
      const m = el("div", "meter"); const f = el("span"); f.style.width = `${Math.min(100, pct)}%`; m.append(f); c.append(m);
    }
    return c;
  }

  function renderMoveBar(panel) {
    let bar = $(".cal-movebar", panel);
    if (!bar) {
      bar = el("div", "cal-movebar");
      $(".cal-weekhead", panel).before(bar);
    }
    bar.replaceChildren();
    bar.classList.toggle("is-moving", !!cal.moving);
    const count = Object.keys(readMoves()).length;
    const hiddenCount = Object.values(sync.data.hidden || {}).filter((v) => v && v.on).length;
    if (cal.moving) {
      const s = cal.moving;
      bar.append(el("span", "cal-movebar-text", `Moving “${s.title || SPORTS[s.sport].label}”: tap the day you want it on.`));
      const cancel = el("button", "btn btn-ghost", "Cancel"); cancel.type = "button";
      cancel.addEventListener("click", () => { cal.moving = null; renderCalendar(); });
      bar.append(cancel);
      bar.hidden = false;
    } else if (CAL_READONLY && (count || hiddenCount)) {
      if (count) {
        bar.append(el("span", "cal-movebar-text muted", `${count} session${count === 1 ? "" : "s"} moved.`));
        const reset = el("button", "btn btn-ghost", "Undo all moves"); reset.type = "button";
        reset.addEventListener("click", () => {
          if (!confirm("Put every moved session back on its original day?")) return;
          writeMoves({}); cal.plan = composePlan(); renderCalendar();
        });
        bar.append(reset);
      }
      if (hiddenCount) {
        bar.append(el("span", "cal-movebar-text muted", `${hiddenCount} planned session${hiddenCount === 1 ? "" : "s"} deleted.`));
        const restore = el("button", "btn btn-ghost", "Restore deleted"); restore.type = "button";
        restore.addEventListener("click", () => { if (confirm("Bring back every planned session you deleted?")) restoreDeleted(); });
        bar.append(restore);
      }
      bar.hidden = false;
    } else bar.hidden = true;
  }

  function renderCalSummary(panel, s) {
    const pct = s.planned ? Math.round((s.done / s.planned) * 100) : null;
    const t = [
      tile({ label: "Planned this month", value: fmtInt(s.planned), sub: `${s.done} done · ${s.missed} missed` }),
      tile({ label: "Compliance", value: pct == null ? "–" : `${pct}%`, sub: s.extras ? `plus ${s.extras} unplanned` : "of planned sessions" }),
      tile({ label: "Distance", value: fmtDist(s.doneKm * 1000), sub: `of ${fmtDist(s.planKm * 1000)} planned` }),
      tile({ label: "Time", value: fmtHM(s.doneMin * 60), sub: `of ${fmtHM(s.planMin * 60)} planned` }),
    ];
    t.forEach((x) => x.classList.add("years-tile"));
    $(".cal-summary", panel).replaceChildren(...t);
  }

  // ---- read-only day detail ----
  function ensureDayDialog() {
    let dlg = $("#cal-day");
    if (dlg) return dlg;
    dlg = el("dialog", "cal-dialog cal-day-dialog");
    dlg.id = "cal-day";
    const form = el("form"); form.method = "dialog";
    form.append(el("h3", null, ""), el("div", "cal-day-body"));
    const actions = el("div", "cal-form-actions");
    const spacer = el("span", "spacer");
    const close = el("button", "btn btn-primary", "Close"); close.type = "button";
    close.addEventListener("click", () => dlg.close());
    dlg.addEventListener("close", () => { const ed = $(".cal-daynote-edit", dlg); if (ed && ed._flush) ed._flush(); });
    actions.append(spacer, close);
    form.append(actions);
    dlg.append(form);
    dlg.addEventListener("click", (e) => { if (e.target === dlg) dlg.close(); });  // click backdrop to close
    document.body.append(dlg);
    return dlg;
  }

  function activityRow(a, sessionTitle) {
    const row = el("div", "cal-day-item");
    row.style.setProperty("--sport", sportColor(catToSport(a.category)));
    const head = el("div", "cal-day-item-head");
    head.append(el("span", "cal-mark", "✓"), garminLink(a, a.name || humanize(a.type)));
    if (sessionTitle) head.append(el("span", "cal-day-plan", `planned: ${sessionTitle}`));
    row.append(head);
    const bits = [
      [SPORTS[catToSport(a.category)].label, true],
      [a.distanceM ? fmtDist(a.distanceM) : null],
      [a.durationSec ? fmtHM(a.durationSec) : null],
      [a.elevationGain ? fmtClimb(a.elevationGain) : null],
      [a.avgHR ? `${fmtInt(a.avgHR)} bpm` : null],
      [a.calories ? `${fmtInt(a.calories)} kcal` : null],
    ].filter((x) => x[0]).map((x) => x[0]);
    row.append(el("div", "cal-day-meta", bits.join(" · ")));
    return row;
  }

  function plannedRow(session) {
    const row = el("div", "cal-day-item cal-day-missed");
    row.style.setProperty("--sport", sportColor(session.sport));
    const head = el("div", "cal-day-item-head");
    const past = session.date < todayISO();
    head.append(el("span", "cal-mark", past ? "✗" : "○"),
      el("span", "cal-day-title", session.title || SPORTS[session.sport].label));
    row.append(head);
    const target = [session.km ? `target ${fmtDist(session.km * 1000)}` : null, session.min ? `${session.min} min` : null].filter(Boolean).join(" · ");
    const meta = [[session.sport, ...(session.alt || [])].map((x) => SPORTS[x].label).join(" or "), target || null, past ? "not done" : "planned"].filter(Boolean).join(" · ");
    row.append(el("div", "cal-day-meta", meta));
    if (session.notes) row.append(el("div", "cal-day-notes", session.notes));
    if (CAL_READONLY) row.append(moveControls(session));
    return row;
  }

  function tickedRow(session, activity) {
    const row = el("div", "cal-day-item");
    row.style.setProperty("--sport", sportColor(session.sport));
    const head = el("div", "cal-day-item-head");
    head.append(el("span", "cal-mark", "✓"), el("span", "cal-day-title", session.title || SPORTS[session.sport].label));
    row.append(head);
    row.append(el("div", "cal-day-meta", activity.ticked ? "Ticked off by you" : "Logged in the Gym tab"));
    if (activity.ticked) {
      const box = el("div", "cal-move-ctl");
      const undo = el("button", "btn btn-ghost", "Undo tick"); undo.type = "button";
      undo.addEventListener("click", () => { const dlg = $("#cal-day"); if (dlg) dlg.close(); setTick(session, false); });
      box.append(undo); row.append(box);
    }
    return row;
  }

  function moveControls(session) {
    const box = el("div", "cal-move-ctl");
    const shift = (n) => { const d = new Date(`${session.date}T12:00:00`); d.setDate(d.getDate() + n); return isoOf(d); };
    const mk = (label, fn, cls = "btn btn-ghost") => { const b = el("button", cls, label); b.type = "button"; b.addEventListener("click", fn); return b; };
    const close = () => { const dlg = $("#cal-day"); if (dlg) dlg.close(); };
    if (session.date <= todayISO()) box.append(mk("✓ Done", () => { close(); setTick(session, true); }, "btn btn-primary cal-tick-btn"));
    box.append(
      mk("← Day", () => { close(); moveSession(session, shift(-1)); }),
      mk("Move…", () => { close(); cal.moving = session; renderCalendar(); }, session.date <= todayISO() ? "btn btn-ghost" : "btn btn-primary"),
      mk("Day →", () => { close(); moveSession(session, shift(1)); }),
    );
    if (session.origDate) {
      box.append(el("span", "cal-move-from muted small", `moved from ${fmtDay(session.origDate)}`),
        mk("Put back", () => { close(); moveSession(session, session.origDate); }));
    }
    if (session.added) box.append(mk("Edit", () => { close(); openSession({ id: session.id }); }));
    box.append(mk("Delete", () => { if (deletePlanned(session)) close(); }, "btn btn-ghost cal-del-btn"));
    return box;
  }

  function openDay(iso) {
    const dlg = ensureDayDialog();
    $("h3", dlg).textContent = fmtDay(iso, { weekday: "long", day: "numeric", month: "long", year: "numeric" });
    dlg.dataset.iso = iso;
    const body = $(".cal-day-body", dlg);
    const { items, extras } = dayView(iso);
    const rows = [];
    items.forEach(({ session, activity }) => rows.push(
      activity && (activity.ticked || activity.loggedInGym) ? tickedRow(session, activity)
        : activity ? activityRow(activity, session.title || SPORTS[session.sport].label) : plannedRow(session)));
    extras.forEach((a) => rows.push(activityRow(a, null)));
    if (!rows.length && iso <= (cal.endDate || todayISO())) rows.push(el("div", "empty", "Nothing planned or recorded on this day."));
    if (CAL_READONLY) {
      const add = el("button", "btn btn-ghost cal-day-add", "＋ Add session"); add.type = "button";
      add.addEventListener("click", () => { dlg.close(); openSession({ date: iso }); });
      rows.push(add);
    }
    rows.push(dayNoteEditor(iso));
    body.replaceChildren(...rows);
    dlg.showModal();
  }

  // ---- add / edit ----
  function openSession(data) {
    const dlg = $("#cal-dialog");
    const pool = CAL_READONLY ? readAdded() : cal.plan;
    const existing = data && data.id ? pool.find((x) => x.id === data.id) : null;
    $("#cal-form-title").textContent = existing ? "Edit session" : "New session";
    $("#f-id").value = existing ? existing.id : "";
    $("#f-date").value = (existing || data).date || todayISO();
    $("#f-sport").value = (existing && existing.sport) || "running";
    $("#f-title").value = existing ? existing.title : "";
    $("#f-km").value = existing && existing.km != null ? existing.km : "";
    $("#f-min").value = existing && existing.min != null ? existing.min : "";
    $("#f-notes").value = existing ? existing.notes : "";
    $("#f-delete").hidden = !existing;
    dlg.showModal();
  }
  function saveSession() {
    if (CAL_READONLY) return saveAddedSession();
    const s = normSession({
      id: $("#f-id").value || null, date: $("#f-date").value, sport: $("#f-sport").value,
      title: $("#f-title").value, km: $("#f-km").value, min: $("#f-min").value, notes: $("#f-notes").value,
    });
    if (!s) return;
    const plan = cal.plan.filter((x) => x.id !== s.id);
    plan.push(s);
    writeStored(plan);
    $("#cal-dialog").close();
    renderCalendar();
  }
  function saveAddedSession() {
    const id = $("#f-id").value || uid();
    const s = normSession({ date: $("#f-date").value, sport: $("#f-sport").value, title: $("#f-title").value,
      km: $("#f-km").value, min: $("#f-min").value, notes: $("#f-notes").value });
    if (!s) return;
    if (!s.title) s.title = SPORTS[s.sport].label;
    const prev = readAdded().find((x) => x.id === id);
    if (prev) {  // an edit replaces any move of the old version
      const k = `${prev.date}|${prev.title}`;
      if (readMoves()[k]) syncSet("moves", k, { to: null }, false);
    }
    syncSet("added", id, { s: { date: s.date, sport: s.sport, title: s.title, km: s.km, min: s.min, notes: s.notes } });
    cal.plan = composePlan();
    $("#cal-dialog").close();
    renderCalendar();
  }
  function deleteSession() {
    if (CAL_READONLY) {
      const s = readAdded().find((x) => x.id === $("#f-id").value);
      if (s && deletePlanned(s)) $("#cal-dialog").close();
      return;
    }
    const id = $("#f-id").value;
    if (id) writeStored(cal.plan.filter((x) => x.id !== id));
    $("#cal-dialog").close();
    renderCalendar();
  }

  function openJson(mode) {
    const dlg = $("#cal-json"), text = $("#cal-json-text"), ok = $("#cal-json-ok");
    if (mode === "export") {
      $("#cal-json-title").textContent = "Export plan";
      $("#cal-json-help").textContent = "Copy this and save it as plan.json in the repo to publish the plan for every device.";
      text.value = JSON.stringify({ sessions: cal.plan.map(({ id, ...r }) => r) }, null, 2);
      text.readOnly = true; ok.hidden = true;
      dlg.showModal(); text.select();
    } else {
      $("#cal-json-title").textContent = "Import plan";
      $("#cal-json-help").textContent = "Paste a plan JSON. This replaces the plan in this browser.";
      text.value = ""; text.readOnly = false; ok.hidden = false;
      dlg.showModal(); text.focus();
    }
  }

  function initCalendar() {
    $("#cal-prev").addEventListener("click", () => { cal.month = addMonths(cal.month, -1); renderCalendar(); });
    $("#cal-next").addEventListener("click", () => { cal.month = addMonths(cal.month, 1); renderCalendar(); });
    $("#cal-today").addEventListener("click", () => { cal.month = firstOfMonth(new Date()); renderCalendar(); });
    $("#cal-form").addEventListener("submit", (e) => { e.preventDefault(); saveSession(); });
    $("#f-cancel").addEventListener("click", () => $("#cal-dialog").close());
    $("#f-delete").addEventListener("click", deleteSession);
    $("#cal-dialog").addEventListener("click", (e) => { if (e.target === $("#cal-dialog")) $("#cal-dialog").close(); });
    if (CAL_READONLY) return;  // plan import/export is app-only
    $("#cal-add").addEventListener("click", () => openSession({ date: todayISO() }));
    $("#cal-export").addEventListener("click", () => openJson("export"));
    $("#cal-import").addEventListener("click", () => openJson("import"));
    $("#cal-json-cancel").addEventListener("click", () => $("#cal-json").close());
    $("#cal-json-ok").addEventListener("click", () => {
      try { writeStored(parsePlan(JSON.parse($("#cal-json-text").value))); $("#cal-json").close(); renderCalendar(); }
      catch (e) { $("#cal-json-help").textContent = `That isn't valid JSON: ${e.message}`; }
    });
    $("#cal-reset").addEventListener("click", () => { writeStored(cal.published.slice()); renderCalendar(); });
  }

  // ------------------------------------------------------------------ Gym
  const GYM_SRC = document.body.dataset.gymSrc || null;
  const GYM_LOG_SRC = document.body.dataset.gymLogSrc || "gym_log.json";
  let gymPublished = null;   // the log published with the site, so every device sees it
  async function loadPublishedGymLog() {
    if (gymPublished) return gymPublished;
    try {
      const r = await fetch(`${GYM_LOG_SRC}?t=${Date.now()}`, { headers: { Accept: "application/json" } });
      gymPublished = r.ok ? await r.json() : null;
    } catch (e) { gymPublished = null; }
    if (!gymPublished || !Array.isArray(gymPublished.sessions)) gymPublished = { sessions: [] };
    return gymPublished;
  }
  // Device log wins over the published one for the same date + session.
  function allGymLog() {
    const key = (x) => `${x.date}|${x.session}`;
    const m = new Map();
    ((gymPublished && gymPublished.sessions) || []).forEach((x) => m.set(key(x), x));
    readGymLog().sessions.forEach((x) => m.set(key(x), x));
    return { sessions: [...m.values()].sort((a, b) => (a.date < b.date ? -1 : 1)) };
  }
  const GYM_KEY = "shux-gym-v1";
  const gym = { program: null, log: null, session: null, loaded: false, loading: null, focus: false, step: 0, draft: null };

  const gkg = (v) => (v == null || v === "" ? "–" : `${nf1.format(Number(v))} kg`);
  function parseReps(reps) {
    const nums = String(reps).match(/\d+/g) || [];
    const low = nums.length ? Number(nums[0]) : null;
    const high = nums.length ? Number(nums[nums.length - 1]) : low;
    return { low, high, time: /s/i.test(reps) };
  }
  function readGymLog() {
    return { sessions: Object.values(sync.data.gym).filter((v) => v && v.s).map((v) => v.s).sort((a, b) => (a.date < b.date ? -1 : 1)) };
  }
  function writeGymLog(log) {
    gym.log = log;
    const cur = sync.data.gym;
    (log.sessions || []).forEach((x) => {
      const k = `${x.date}|${x.session}`;
      if (!cur[k] || JSON.stringify(cur[k].s) !== JSON.stringify(x)) syncSet("gym", k, { s: x }, false);
    });
    syncSaved();
  }
  const sessionDef = (id) => gym.program.sessions.find((x) => x.id === id);
  function lastEntry(exId, back = 0) {  // back = 1: the time before last
    for (let i = gym.log.sessions.length - 1; i >= 0; i--) {
      const e = gym.log.sessions[i].entries[exId];
      if (e && e.length && back-- === 0) return { sets: e, date: gym.log.sessions[i].date };
    }
    return null;
  }
  function lastSessionDate(id) {
    for (let i = gym.log.sessions.length - 1; i >= 0; i--) if (gym.log.sessions[i].session === id) return gym.log.sessions[i].date;
    return null;
  }

  function suggestion(ex) {
    const { low, high } = parseReps(ex.reps);
    const last = lastEntry(ex.id);
    if (!last) return { weight: null, reps: low, text: ex.bodyweight && !ex.inc ? `Aim for ${ex.reps}` : `First time, pick a weight you can do for ${ex.reps} with ~2 in reserve`, first: true };
    const weights = last.sets.map((s) => Number(s.w) || 0);
    const reps = last.sets.map((s) => Number(s.r) || 0);
    const topWeight = Math.max(...weights);
    const hitTop = high != null && reps.length >= 1 && reps.every((r) => r >= high);
    // Slow progression: the top of the range is needed in `holds` sessions running at this weight.
    const holds = gym.program.holds || 1;
    let run = hitTop ? 1 : 0;
    while (run && run < holds) {
      const e = lastEntry(ex.id, run);
      if (!e || Math.max(...e.sets.map((s) => Number(s.w) || 0)) < topWeight || !e.sets.every((s) => (Number(s.r) || 0) >= high)) break;
      run += 1;
    }
    if (hitTop && ex.inc > 0 && run < holds) return { weight: topWeight || null, reps: high, text: `${topWeight ? `Repeat ${gkg(topWeight)}` : "Repeat bodyweight"}: hit ${high} on every set once more, then add weight` };
    if (hitTop && ex.inc > 0) return { weight: Math.round((topWeight + ex.inc) * 100) / 100, reps: low, text: `Add weight: try ${gkg(topWeight + ex.inc)} for ${low}+`, up: true };
    if (hitTop) return { weight: topWeight || null, reps: high, text: `Add reps or load, you maxed the range last time`, up: true };
    return { weight: topWeight || null, reps: high, text: topWeight ? `Repeat ${gkg(topWeight)}, beat ${Math.max(...reps)} reps` : `Beat ${Math.max(...reps)} reps` };
  }

  async function loadGym(refresh = false) {
    if (gym.loaded && !refresh) return;
    if (gym.loading && !refresh) return gym.loading;
    const url = GYM_SRC ? `${GYM_SRC}?t=${Date.now()}` : "/gym.json";
    gym.loading = (async () => {
      const res = await fetch(url, { headers: { Accept: "application/json" } });
      if (!res.ok) throw new Error(`Couldn't load the program (${res.status})`);
      gym.program = await res.json();
      await loadPublishedGymLog();
      gym.log = allGymLog();
      if (!gym.session) { const lastId = gym.log.sessions.length ? gym.log.sessions[gym.log.sessions.length - 1].session : null; gym.session = lastId === "A" ? "B" : "A"; }
      gym.loaded = true;
    })();
    try { await gym.loading; } finally { gym.loading = null; }
  }

  async function showGym(refresh = false) {
    const panel = $("#panel-gym");
    $(".gym-error", panel).hidden = true;
    try {
      await loadGym(refresh);
      if (currentTab() !== "gym") return;
      renderGym();
    } catch (err) {
      const box = $(".gym-error", panel);
      box.replaceChildren(el("span", "status-icon", "!"), el("span", null, err.message));
      box.hidden = false;
    }
  }

  function renderGym() {
    const panel = $("#panel-gym");
    const prog = gym.program;
    $("#gym-title").textContent = prog.name;

    // View toggle: guided (presentation) vs standard list
    $(".gym-standard", panel).hidden = gym.focus;
    $(".gym-focus", panel).hidden = !gym.focus;
    if (gym.focus) { renderFocus(); return; }

    $(".gym-sub", panel).textContent = "Two sessions a week · upper-body & core focus · progressive overload";
    $(".gym-note", panel).textContent = prog.note || "";

    // Session switcher
    const sw = $(".gym-switch", panel);
    sw.replaceChildren(...prog.sessions.map((s) => {
      const b = el("button", null, s.name.replace(/^Session [AB]: /, s.id + ": "));
      b.type = "button"; b.setAttribute("role", "radio"); b.setAttribute("aria-checked", String(s.id === gym.session));
      b.addEventListener("click", () => { gym.session = s.id; renderGym(); });
      return b;
    }));

    const sess = sessionDef(gym.session);
    const did = lastSessionDate(gym.session);
    $(".gym-last", panel).textContent = did ? `Last did ${sess.name.replace(/^Session /, "Session ")} on ${fmtDay(did)}` : "You haven't logged this session yet.";

    // Warm-up
    const warm = $(".gym-warmup", panel);
    if (warm) {
      if (Array.isArray(sess.warmup) && sess.warmup.length) {
        warm.hidden = false;
        warm.replaceChildren(
          el("h3", "gym-warmup-title", "Warm-up"),
          (() => { const ol = el("ol", "gym-warmup-list"); ol.append(...sess.warmup.map((w) => el("li", null, w))); return ol; })(),
        );
      } else {
        warm.hidden = true;
        warm.replaceChildren();
      }
    }

    // Exercise cards
    const list = $(".gym-list", panel);
    list.replaceChildren(...sess.exercises.map((ex) => gymCard(ex)));

    // Save bar
    $(".gym-save-msg", panel).textContent = "";
    $("#gym-save").textContent = `Save ${sess.id} for today`;

    renderGymHistory(panel);
  }

  function gymCard(ex) {
    const { low, high, time } = parseReps(ex.reps);
    const sug = suggestion(ex);
    const last = lastEntry(ex.id);
    const card = el("article", "gym-ex");
    const head = el("header", "gym-ex-head");
    head.append(el("h3", null, ex.name), el("span", "gym-target", `${ex.sets} × ${ex.reps}${ex.rpe ? ` · RPE ${ex.rpe}` : ""}${ex.rest ? ` · rest ${ex.rest}` : ""}`));
    card.append(head);
    if (ex.note) card.append(el("p", "gym-ex-note muted small", ex.note));

    const info = el("div", "gym-ex-info");
    const lastStr = last ? `Last: ${last.sets.map((s) => `${ex.bodyweight ? (Number(s.w) ? "+" + nf1.format(s.w) : "BW") : nf1.format(s.w)}×${s.r}`).join(", ")} (${fmtDay(last.date)})` : "No history yet";
    info.append(el("span", "gym-last-line", lastStr), el("span", "gym-sug", sug.text));
    card.append(info);

    const grid = el("div", "gym-sets");
    for (let i = 0; i < ex.sets; i++) {
      const row = el("div", "gym-set");
      row.append(el("span", "gym-set-n", `${i + 1}`));
      const w = el("input"); w.type = "number"; w.step = "0.5"; w.min = "0"; w.inputMode = "decimal";
      w.className = "gym-w"; w.dataset.ex = ex.id; w.dataset.set = i; w.dataset.field = "w";
      w.placeholder = ex.bodyweight ? "+kg" : "kg";
      if (sug.weight != null) w.value = sug.weight;
      const wWrap = el("label", "gym-field"); wWrap.append(w, el("span", "gym-unit", ex.bodyweight ? "+kg" : "kg"));
      const r = el("input"); r.type = "number"; r.step = "1"; r.min = "0"; r.inputMode = "numeric";
      r.className = "gym-r"; r.dataset.ex = ex.id; r.dataset.set = i; r.dataset.field = "r";
      r.placeholder = sug.reps != null ? String(sug.reps) : (time ? "sec" : "reps");
      const rWrap = el("label", "gym-field"); rWrap.append(r, el("span", "gym-unit", time ? "sec" : "reps"));
      row.append(wWrap, rWrap);
      grid.append(row);
    }
    card.append(grid);
    return card;
  }

  function saveGymSession() {
    const panel = $("#panel-gym");
    const sess = sessionDef(gym.session);
    const entries = {};
    sess.exercises.forEach((ex) => {
      const sets = [];
      for (let i = 0; i < ex.sets; i++) {
        const w = $(`.gym-w[data-ex="${ex.id}"][data-set="${i}"]`, panel);
        const r = $(`.gym-r[data-ex="${ex.id}"][data-set="${i}"]`, panel);
        const wv = w && w.value !== "" ? Number(w.value) : (ex.bodyweight ? 0 : null);
        const rv = r && r.value !== "" ? Number(r.value) : null;
        if (rv != null) sets.push({ w: wv == null ? 0 : wv, r: rv });
      }
      if (sets.length) entries[ex.id] = sets;
    });
    if (!Object.keys(entries).length) { $(".gym-save-msg", panel).textContent = "Nothing logged yet, fill in at least one set."; return; }
    commitGymEntries(entries);
    renderGym();
    $(".gym-save-msg", panel).textContent = `Saved ✓ ${sessionDef(gym.session).name} logged for today. Suggestions updated.`;
  }

  function commitGymEntries(entries) {
    const log = gym.log;
    const today = todayISO();
    const existing = log.sessions.findIndex((s) => s.date === today && s.session === gym.session);
    const rec = { date: today, session: gym.session, entries };
    if (existing >= 0) log.sessions[existing] = rec; else log.sessions.push(rec);
    log.sessions.sort((a, b) => (a.date < b.date ? -1 : 1));
    writeGymLog(log);
    // Reflect the logged session on the calendar straight away (same device/session).
    try { if (cal.loaded) renderCalendar(); } catch (e) { /* calendar not open yet */ }
  }

  // ---------------------------------------------- guided (presentation) mode
  function focusSteps() {
    const sess = sessionDef(gym.session);
    const steps = [];
    if (Array.isArray(sess.warmup) && sess.warmup.length) steps.push({ type: "warmup" });
    sess.exercises.forEach((ex, i) => steps.push({ type: "ex", ex, i }));
    steps.push({ type: "finish" });
    return steps;
  }
  function initDraft() {
    const sess = sessionDef(gym.session);
    const ex = {};
    sess.exercises.forEach((e) => {
      const sug = suggestion(e);
      ex[e.id] = Array.from({ length: e.sets }, () => ({ w: sug.weight != null ? String(sug.weight) : "", r: "" }));
    });
    gym.draft = { session: gym.session, ex };
  }
  function captureStep() {
    if (!gym.draft) return;
    const st = focusSteps()[gym.step];
    if (!st || st.type !== "ex") return;
    const d = gym.draft.ex[st.ex.id]; if (!d) return;
    const box = $("#panel-gym .gym-focus");
    box.querySelectorAll(".gym-f-set").forEach((row) => {
      const i = Number(row.dataset.set);
      const w = $(".gym-w", row), r = $(".gym-r", row);
      if (d[i]) { d[i].w = w ? w.value : ""; d[i].r = r ? r.value : ""; }
    });
  }
  function draftEntries() {
    const sess = sessionDef(gym.session);
    const entries = {};
    sess.exercises.forEach((ex) => {
      const d = gym.draft.ex[ex.id] || [];
      const sets = [];
      d.forEach((s) => {
        const rv = s.r !== "" && s.r != null ? Number(s.r) : null;
        if (rv != null) {
          const wv = s.w !== "" && s.w != null ? Number(s.w) : (ex.bodyweight ? 0 : null);
          sets.push({ w: wv == null ? 0 : wv, r: rv });
        }
      });
      if (sets.length) entries[ex.id] = sets;
    });
    return entries;
  }
  function enterFocus() { initDraft(); gym.focus = true; gym.step = 0; renderGym(); try { window.scrollTo({ top: 0 }); } catch (e) { /* ignore */ } }
  function exitFocus() { gym.focus = false; gym.draft = null; gym.step = 0; renderGym(); }
  function gotoStep(n) { const steps = focusSteps(); gym.step = Math.max(0, Math.min(steps.length - 1, n)); renderFocus(); try { window.scrollTo({ top: 0 }); } catch (e) { /* ignore */ } }
  function doFocusSave() {
    const entries = draftEntries();
    const box = $("#panel-gym .gym-focus");
    const msg = $(".focus-save-msg", box);
    if (!Object.keys(entries).length) { if (msg) msg.textContent = "Nothing logged yet, go back and fill in at least one set."; return; }
    const name = sessionDef(gym.session).name;
    commitGymEntries(entries);
    exitFocus();
    const sm = $("#panel-gym .gym-save-msg");
    if (sm) sm.textContent = `Saved ✓ ${name} logged for today. Suggestions updated.`;
  }
  function focusSetRow(ex, i, sug, time) {
    const d = gym.draft.ex[ex.id];
    const row = el("div", "gym-f-set focus-set"); row.dataset.set = i;
    row.append(el("span", "focus-set-n", `Set ${i + 1}`));
    const w = el("input"); w.type = "number"; w.step = "0.5"; w.min = "0"; w.inputMode = "decimal";
    w.className = "gym-w"; w.value = d[i].w; w.placeholder = ex.bodyweight ? "+kg" : "kg";
    const wWrap = el("label", "gym-field"); wWrap.append(w, el("span", "gym-unit", ex.bodyweight ? "+kg" : "kg"));
    const r = el("input"); r.type = "number"; r.step = "1"; r.min = "0"; r.inputMode = "numeric";
    r.className = "gym-r"; r.value = d[i].r; r.placeholder = sug.reps != null ? String(sug.reps) : (time ? "sec" : "reps");
    const rWrap = el("label", "gym-field"); rWrap.append(r, el("span", "gym-unit", time ? "sec" : "reps"));
    row.append(wWrap, rWrap);
    return row;
  }
  function renderFocus() {
    const box = $("#panel-gym .gym-focus");
    const sess = sessionDef(gym.session);
    const steps = focusSteps();
    gym.step = Math.max(0, Math.min(steps.length - 1, gym.step));
    const st = steps[gym.step];
    box.replaceChildren();

    // Top bar: session, progress, exit
    const top = el("div", "focus-top");
    const exit = el("button", "btn btn-ghost focus-exit", "✕ Exit"); exit.type = "button";
    exit.addEventListener("click", exitFocus);
    const bar = el("div", "focus-bar"); const fill = el("div", "focus-bar-fill");
    fill.style.width = `${((gym.step + 1) / steps.length) * 100}%`; bar.append(fill);
    const prog = el("div", "focus-progress");
    prog.append(el("span", "focus-count", `${gym.step + 1} / ${steps.length}`), bar);
    top.append(el("span", "focus-sess", `Session ${sess.id}`), prog, exit);
    box.append(top);

    const body = el("div", "focus-body");
    if (st.type === "warmup") {
      body.append(el("div", "focus-step-label", "Before you start"));
      body.append(el("h3", "focus-title", "Warm-up"));
      const ol = el("ol", "focus-warmup");
      ol.append(...sess.warmup.map((w) => el("li", null, w)));
      body.append(ol);
    } else if (st.type === "ex") {
      const ex = st.ex; const { time } = parseReps(ex.reps); const sug = suggestion(ex); const last = lastEntry(ex.id);
      body.append(el("div", "focus-step-label", `Exercise ${st.i + 1} of ${sess.exercises.length}`));
      body.append(el("h3", "focus-title", ex.name));
      body.append(el("div", "focus-target", `${ex.sets} × ${ex.reps}${ex.rpe ? ` · RPE ${ex.rpe}` : ""}`));
      body.append(el("div", "focus-sug", sug.text));
      if (last) {
        const lastStr = `Last: ${last.sets.map((s) => `${ex.bodyweight ? (Number(s.w) ? "+" + nf1.format(s.w) : "BW") : nf1.format(s.w)}×${s.r}`).join(", ")} (${fmtDay(last.date)})`;
        body.append(el("div", "focus-last muted small", lastStr));
      }
      const sets = el("div", "focus-sets");
      for (let i = 0; i < ex.sets; i++) sets.append(focusSetRow(ex, i, sug, time));
      body.append(sets);
      if (ex.note) body.append(el("p", "focus-note muted small", ex.note));
      if (ex.rest) body.append(el("div", "focus-rest", `⏱ Rest ${ex.rest} between sets`));
    } else {
      body.append(el("h3", "focus-title", "Finish & save"));
      const entries = draftEntries();
      const recap = el("div", "focus-recap");
      if (!Object.keys(entries).length) {
        recap.append(el("div", "empty", "Nothing logged yet, go back and fill in your sets."));
      } else {
        sess.exercises.forEach((ex) => {
          if (!entries[ex.id]) return;
          const line = el("div", "focus-recap-line");
          const sv = entries[ex.id].map((s) => `${ex.bodyweight ? (s.w ? "+" + nf1.format(s.w) : "BW") : nf1.format(s.w)}×${s.r}`).join(", ");
          line.append(el("span", "focus-recap-name", ex.name.split(" (")[0]), el("span", "focus-recap-sets", sv));
          recap.append(line);
        });
      }
      body.append(recap);
      body.append(el("p", "muted small", "Saving logs today's session and updates next week's targets with progressive overload."));
      body.append(el("div", "focus-save-msg status-msg small"));
    }
    box.append(body);

    // Nav
    const nav = el("div", "focus-nav");
    const back = el("button", "btn btn-ghost btn-lg", "← Back"); back.type = "button"; back.disabled = gym.step === 0;
    back.addEventListener("click", () => { captureStep(); gotoStep(gym.step - 1); });
    const next = el("button", "btn btn-primary btn-lg", st.type === "finish" ? "✓ Save session" : "Next →"); next.type = "button";
    next.addEventListener("click", () => { captureStep(); if (st.type === "finish") doFocusSave(); else gotoStep(gym.step + 1); });
    nav.append(back, next);
    box.append(nav);
  }

  function renderGymHistory(panel) {
    const box = $(".gym-history", panel);
    const recent = gym.log.sessions.slice(-8).reverse();
    if (!recent.length) { box.replaceChildren(el("div", "empty", "No sessions logged yet. Fill in your sets and press Save.")); return; }
    const rows = recent.map((s) => {
      const def = sessionDef(s.session);
      const lifts = def ? def.exercises.filter((ex) => s.entries[ex.id]).slice(0, 4).map((ex) => {
        const sets = s.entries[ex.id]; const w = Math.max(...sets.map((x) => Number(x.w) || 0));
        const reps = sets.map((x) => x.r).join("/");
        return `${ex.name.split(" (")[0]} ${w ? nf1.format(w) + (ex.bodyweight ? "+" : "") : "BW"}×${reps}`;
      }).join(" · ") : "";
      return [fmtDay(s.date), s.session, lifts];
    });
    const table = buildTable(["Date", "Session", "Main lifts"], rows);
    table.querySelectorAll("tr").forEach((tr) => [1, 2].forEach((i) => tr.children[i] && tr.children[i].classList.remove("num")));
    box.replaceChildren(table);
  }

  function gymJsonDialog(mode) {
    const text = mode === "export" ? JSON.stringify(gym.log) : "";  // one line, so it pastes in full
    const out = window.prompt(mode === "export"
      ? "Copy your gym log (save it somewhere safe):"
      : "Paste a gym log JSON to load it (replaces your current log):", text);
    if (mode === "import" && out) {
      try { const o = JSON.parse(out); if (!o || !Array.isArray(o.sessions)) throw new Error("not a log"); writeGymLog(o); renderGym(); }
      catch (e) { alert(`That isn't a valid log: ${e.message}`); }
    }
  }

  function initGym() {
    $("#gym-save").addEventListener("click", saveGymSession);
    $("#gym-export").addEventListener("click", () => gymJsonDialog("export"));
    $("#gym-import").addEventListener("click", () => gymJsonDialog("import"));
    const start = $("#gym-start");
    if (start) start.addEventListener("click", enterFocus);
  }

  // ------------------------------------------------------------------ tabs
  const TABS = ["calendar", "gym", "health", "heatmap"];
  const currentTab = () => {
    const t = location.hash.replace("#", "");
    return TABS.includes(t) ? t : TABS[0];
  };
  function showTab(focus = false) {
    const tab = currentTab();
    TABS.forEach((t) => {
      const link = $(`#tab-${t}`), panel = $(`#panel-${t}`);
      const on = t === tab;
      link.setAttribute("aria-selected", String(on));
      link.tabIndex = on ? 0 : -1;
      panel.hidden = !on;
      if (on && focus) link.focus();
    });
    document.querySelectorAll(".health-only").forEach((n) => { n.hidden = tab !== "health"; });
    if (tab === "health") state.charts.forEach((c) => c.resize());
    else if (tab === "years") showYears();
    else if (tab === "calendar") showCalendar();
    else if (tab === "gym") showGym();
    else if (tab === "heatmap") showHeatmap();
    else showRecords(tab);
  }

  // ------------------------------------------------------------------ Heat map
  // Every outdoor ride as a glowing line on a dark map. Leaflet loads only when the tab opens.
  const HEAT_SRC = document.body.dataset.heatmapSrc || "heatmap.json";
  const heat = { map: null, layer: null, data: null, tracks: null, loading: null, bounds: null };

  function loadAsset(tag, attrs) {
    return new Promise((resolve, reject) => {
      const n = document.createElement(tag);
      Object.assign(n, attrs);
      n.onload = resolve; n.onerror = () => reject(new Error(`Couldn't load ${attrs.src || attrs.href}`));
      document.head.append(n);
    });
  }
  async function ensureLeaflet() {
    if (window.L) return;
    await Promise.all([
      loadAsset("link", { rel: "stylesheet", href: "static/vendor/leaflet/leaflet.css" }),
      loadAsset("script", { src: "static/vendor/leaflet/leaflet.js" }),
    ]);
  }
  function decodePolyline(str) {
    const out = []; let i = 0, lat = 0, lng = 0;
    while (i < str.length) {
      for (let k = 0; k < 2; k++) {
        let shift = 0, result = 0, b;
        do { b = str.charCodeAt(i++) - 63; result |= (b & 0x1f) << shift; shift += 5; } while (b >= 0x20);
        const d = result & 1 ? ~(result >> 1) : result >> 1;
        if (k === 0) lat += d; else lng += d;
      }
      out.push(lat / 1e5, lng / 1e5);
    }
    return out;
  }
  // Web-Mercator world coordinates at zoom 0 (0..256), precomputed once per point.
  function toWorld(latlngs) {
    const n = latlngs.length / 2, xy = new Float32Array(n * 2);
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (let i = 0; i < n; i++) {
      const lat = Math.max(-85, Math.min(85, latlngs[2 * i])), lng = latlngs[2 * i + 1];
      const x = (lng + 180) / 360 * 256;
      const s = Math.sin(lat * Math.PI / 180);
      const y = (0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI)) * 256;
      xy[2 * i] = x; xy[2 * i + 1] = y;
      if (x < minX) minX = x; if (x > maxX) maxX = x; if (y < minY) minY = y; if (y > maxY) maxY = y;
    }
    return { xy, minX, minY, maxX, maxY };
  }

  function makeHeatLayer(tracks) {
    return L.Layer.extend({
      onAdd(map) {
        this._map = map;
        this._c = L.DomUtil.create("canvas", "heat-canvas leaflet-zoom-hide");
        map.getPanes().overlayPane.appendChild(this._c);
        map.on("moveend zoomend resize viewreset", this._draw, this);
        this._draw();
      },
      onRemove(map) {
        map.off("moveend zoomend resize viewreset", this._draw, this);
        this._c.remove();
      },
      _draw() {
        const map = this._map, c = this._c, size = map.getSize();
        const dpr = Math.min(window.devicePixelRatio || 1, 2);
        c.width = size.x * dpr; c.height = size.y * dpr;
        c.style.width = `${size.x}px`; c.style.height = `${size.y}px`;
        L.DomUtil.setPosition(c, map.containerPointToLayerPoint([0, 0]));
        const ctx = c.getContext("2d");
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        ctx.clearRect(0, 0, size.x, size.y);
        const z = map.getZoom(), scale = Math.pow(2, z);
        const tl = map.project(map.containerPointToLatLng([0, 0]), z);
        const ox = tl.x, oy = tl.y;
        const vx0 = ox / scale, vy0 = oy / scale, vx1 = (ox + size.x) / scale, vy1 = (oy + size.y) / scale;
        const core = z < 6 ? 1.6 : z < 9 ? 1.3 : z < 12 ? 1.6 : z < 14 ? 2.2 : 3;
        const alpha = z < 6 ? 0.6 : z < 9 ? 0.32 : z < 12 ? 0.22 : 0.28;
        const glow = z < 6 ? 14 : core * 4, glowA = z < 6 ? 0.06 : alpha * 0.12;
        ctx.lineJoin = "round"; ctx.lineCap = "round";
        ctx.globalCompositeOperation = "lighter";
        const visible = tracks.filter((t) => t.maxX >= vx0 && t.minX <= vx1 && t.maxY >= vy0 && t.minY <= vy1);
        const pass = (width, style) => {
          ctx.lineWidth = width; ctx.strokeStyle = style;
          for (const t of visible) {
            const xy = t.xy; let px = -1e9, py = -1e9;
            ctx.beginPath();
            for (let i = 0; i < xy.length; i += 2) {
              const x = xy[i] * scale - ox, y = xy[i + 1] * scale - oy;
              if (i === 0) ctx.moveTo(x, y);
              else if (Math.abs(x - px) + Math.abs(y - py) < 1.2) continue;   // skip sub-pixel steps
              else ctx.lineTo(x, y);
              px = x; py = y;
            }
            ctx.stroke();
          }
        };
        pass(glow, `rgba(255, 40, 140, ${glowA})`);              // soft glow (big hotspots when zoomed out)
        pass(core, `rgba(255, 70, 160, ${alpha})`);              // the line itself
      },
    });
  }

  function fitAll() {
    if (heat.map && heat.bounds) heat.map.fitBounds(heat.bounds, { padding: [20, 20], maxZoom: 13 });
  }

  async function showHeatmap(refresh = false) {
    const panel = $("#panel-heatmap");
    const errBox = $(".heat-error", panel);
    errBox.hidden = true;
    try {
      if (!heat.data || refresh) {
        const [res] = await Promise.all([fetch(`${HEAT_SRC}?t=${Date.now()}`, { headers: { Accept: "application/json" } }), ensureLeaflet()]);
        if (!res.ok) throw new Error(res.status === 404 ? "No heat map has been built yet." : `Request failed (${res.status})`);
        heat.data = await res.json();
        heat.tracks = (heat.data.segments || []).map((s) => toWorld(decodePolyline(s)));
      }
      const d = heat.data;
      const years = d.years && d.years.length ? ` · ${d.years[0]}–${d.years[d.years.length - 1]}` : "";
      $(".heat-sub", panel).textContent = `${fmtInt(d.rides || 0)} rides · ${fmtInt(d.km || 0)} km${years}`;
      const notes = ["The start and finish of every ride"];
      if (d.hiddenPlaces) notes[0] += `, and ${d.hiddenPlaces} places you often ride from,`;
      notes[0] += " are hidden for privacy.";
      if (d.pending) notes.push(`${fmtInt(d.pending)} older rides are still being loaded and will appear after the next update.`);
      notes.push("Map © OpenStreetMap contributors.");
      $(".heat-note", panel).textContent = notes.join(" ");

      if (!heat.map) {
        heat.map = L.map("heat-map", { zoomControl: true, worldCopyJump: true, preferCanvas: true, attributionControl: true });
        // OpenStreetMap tiles need no key; CSS turns them into a dark map (see .heat-map in style.css).
        L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
          maxZoom: 19,
          attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
        }).addTo(heat.map);
        $("#heat-fit").addEventListener("click", fitAll);
        $("#heat-world").addEventListener("click", () => heat.map.setView([25, 0], 2));
      }
      // one quick-jump button per area you ride in (named after Garmin's location names)
      const bar = $(".heat-toolbar", panel);
      bar.querySelectorAll(".heat-region").forEach((n) => n.remove());
      (d.regions || []).forEach((r) => {
        const btn = el("button", "btn btn-ghost heat-region", r.name);
        btn.type = "button"; btn.title = `${fmtInt(r.rides)} rides`;
        btn.addEventListener("click", () => heat.map.fitBounds(r.bounds, { padding: [20, 20], maxZoom: 14 }));
        bar.append(btn);
      });
      if (heat.layer) heat.map.removeLayer(heat.layer);
      heat.layer = new (makeHeatLayer(heat.tracks))();
      heat.layer.addTo(heat.map);
      let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
      heat.tracks.forEach((t) => { minX = Math.min(minX, t.minX); minY = Math.min(minY, t.minY); maxX = Math.max(maxX, t.maxX); maxY = Math.max(maxY, t.maxY); });
      const unproj = (x, y) => L.CRS.EPSG3857.pointToLatLng(L.point(x, y), 0);
      heat.bounds = heat.tracks.length ? L.latLngBounds(unproj(minX, maxY), unproj(maxX, minY)) : null;
      setTimeout(() => { heat.map.invalidateSize(); if (!heat.fitted) { heat.bounds ? fitAll() : heat.map.setView([25, 0], 2); heat.fitted = true; } }, 50);
    } catch (err) {
      errBox.replaceChildren(el("span", "status-icon", "!"), el("span", null, `Couldn't load the heat map: ${err.message}`));
      errBox.hidden = false;
    }
  }

  // ------------------------------------------------------------------ controls
  function rerender() {
    if (state.data) render();
    if (rec.data && ["running", "cycling"].includes(currentTab())) renderRecords(currentTab(), rec.data);
    if (yrs.data && currentTab() === "years") renderYears(yrs.data);
    if (cal.loaded && currentTab() === "calendar") renderCalendar();
    if (gym.loaded && currentTab() === "gym") renderGym();
  }

  function init() {
    document.querySelectorAll(".segmented button").forEach((b) => {
      b.addEventListener("click", () => {
        document.querySelectorAll(".segmented button").forEach((x) => x.setAttribute("aria-checked", String(x === b)));
        state.days = Number(b.dataset.days);
        load();
      });
    });
    const dateInput = $("#end-date");
    if (!dateInput) { /* static build has no date picker */ }
    else dateInput.max = new Date().toISOString().slice(0, 10);
    if (dateInput) dateInput.addEventListener("change", () => { state.endDate = dateInput.value || null; load(); });
    document.addEventListener("keydown", (e) => { if (e.key === "Escape" && cal.moving) { cal.moving = null; renderCalendar(); } });
    if ($("#sync-btn")) $("#sync-btn").addEventListener("click", openSyncDialog);
    renderSyncBadge();
    runSync();
    document.addEventListener("visibilitychange", () => { if (!document.hidden && Date.now() - sync.last > 60000) runSync(); });
    $("#refresh").addEventListener("click", () => runSync());
    $("#refresh").addEventListener("click", () => {
      if (currentTab() === "health") load(true);
      else if (currentTab() === "years") showYears(true);
      else if (currentTab() === "calendar") showCalendar(true);
      else if (currentTab() === "gym") showGym(true);
      else if (currentTab() === "heatmap") showHeatmap(true);
      else showRecords(currentTab(), true);
    });
    window.addEventListener("hashchange", () => showTab());
    const tabLinks = TABS.map((t) => $(`#tab-${t}`));
    tabLinks.forEach((a, i) => a.addEventListener("keydown", (e) => {
      const step = e.key === "ArrowRight" ? 1 : e.key === "ArrowLeft" ? -1 : 0;
      if (!step) return;
      e.preventDefault();
      location.hash = TABS[(i + step + TABS.length) % TABS.length];
      showTab(true);
    }));
    $("#theme-toggle").addEventListener("click", () => {
      const root = document.documentElement;
      const dark = root.getAttribute("data-theme") ? root.getAttribute("data-theme") === "dark" : matchMedia("(prefers-color-scheme: dark)").matches;
      root.setAttribute("data-theme", dark ? "light" : "dark");
      try { localStorage.setItem("theme", dark ? "light" : "dark"); } catch (e) { /* ignore */ }
      rerender();
    });
    matchMedia("(prefers-color-scheme: dark)").addEventListener("change", rerender);
    initCalendar();
    initGym();
    showTab();
    load();
  }

  document.addEventListener("DOMContentLoaded", init);
})();
