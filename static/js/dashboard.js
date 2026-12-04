/* Garmin health dashboard: fetches /api/dashboard and renders tiles, charts and tables. */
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
          ? `The latest synced data is from ${fmtDay(d.anchorDate)}, ${lag} day${lag === 1 ? "" : "s"} before this page was last updated. The page picks up new data a few hours after the watch syncs with Garmin Connect.`
          : `Your latest synced data is from ${fmtDay(d.anchorDate)}, ${lag} day${lag === 1 ? "" : "s"} before the date you picked. Sync your watch in the Garmin Connect app to see newer data.`));
      banner.hidden = false;
    } else banner.hidden = true;

    renderTiles(d);
    renderCharts(d);
    renderStressBreakdown(d);
    renderActivities(d);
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
      sub: s ? [`${fmtHM(s.totalSec)} asleep${s.quality ? " · " + humanize(s.quality) : ""}`, deltaNode(s.score, "sleepScore", true)] : "No sleep recorded",
      spark: series("sleepScore"),
    }));

    let hrvSub = "No HRV reading";
    if (h) {
      const pill = el("span", `pill ${HRV_STATUS[h.status] || ""}`, humanize(h.status) || "No status");
      const line = el("div", "tile-sub");
      line.append(pill, h.baselineLow ? `  ·  baseline ${h.baselineLow}–${h.baselineHigh} ms` : "");
      hrvSub = [line, h.weeklyAvg ? `7-day average ${h.weeklyAvg} ms` : null];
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

  // ------------------------------------------------------------------ controls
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
    $("#refresh").addEventListener("click", () => load(true));
    $("#theme-toggle").addEventListener("click", () => {
      const root = document.documentElement;
      const dark = root.getAttribute("data-theme") ? root.getAttribute("data-theme") === "dark" : matchMedia("(prefers-color-scheme: dark)").matches;
      root.setAttribute("data-theme", dark ? "light" : "dark");
      try { localStorage.setItem("theme", dark ? "light" : "dark"); } catch (e) { /* ignore */ }
      if (state.data) render();
    });
    matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => { if (state.data) render(); });
    load();
  }

  document.addEventListener("DOMContentLoaded", init);
})();
