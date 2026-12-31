"""Build a static copy of the dashboard (for GitHub Pages or any static host).

    GARMIN_PERSONAL_API_KEY=... python build_static.py --out _site

Fetches 28 days of data with the Personal API key, writes it to
``<out>/data.json``, computes all-time running and cycling bests into
``<out>/records.json``, builds a 5-year monthly view into ``<out>/history.json``
and renders the dashboard page next to it. The page reads
data.json and filters it to 7/14/28 days in the browser. The key itself is
never written to the output.

Use ``--demo`` to build with made-up data (no key needed).
"""

from __future__ import annotations

import argparse
import json
import os
import shutil
import sys
import time
from datetime import date
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))

from app import _load_dotenv, create_app  # noqa: E402
from demo_client import DemoClient  # noqa: E402
from garmin_client import GarminError, PersonalApiClient  # noqa: E402
from garmin_service import MAX_TREND_DAYS, build_dashboard  # noqa: E402
from calendar_data import build_calendar, merge_manual  # noqa: E402
from coros_data import CorosFile  # noqa: E402
from intervals_client import DEFAULT_SINCE, IntervalsClient, MergedClient  # noqa: E402
from heatmap import build_heatmap, demo_heatmap  # noqa: E402
from history import build_history  # noqa: E402
from records import build_records, fetch_all  # noqa: E402


def _series_variant(item: dict, d: date) -> dict:
    """A weekly item can carry a 'series': one variant per week from 'series_start'
    (e.g. alternating run sessions with a slow progression). After the last entry the
    final two repeat. Before the series starts, the item's own fields apply."""
    series = item.get("series") or []
    if not series or not item.get("series_start"):
        return item
    try:
        k = (d - date.fromisoformat(item["series_start"])).days // 7
    except ValueError:
        return item
    if k < 0:
        return item
    if k >= len(series):
        tail = series[-2:] if len(series) >= 2 else series
        k = len(series) - len(tail) + (k - len(series)) % len(tail)
    return {**item, **series[k]}


def _plan_from_template(tmpl: dict, anchor: date, weeks_fwd: int = 13) -> str:
    """Expand a weekly template into dated sessions over [start, today + weeks_fwd],
    where start is the plan's fixed start date (tmpl['start'], default = today).
    Nothing before the start date is emitted, so sessions that predate the plan never
    show as missed; days since the start stay in so completed sessions still show."""
    from datetime import timedelta
    weekly = tmpl.get("weekly") or []
    skip = {(s.get("date"), s.get("title")) for s in (tmpl.get("skip") or [])}  # one-off removals
    try:
        start = date.fromisoformat(tmpl["start"]) if tmpl.get("start") else anchor
    except (ValueError, TypeError):
        start = anchor
    monday = start - timedelta(days=start.weekday())        # Monday of the start week
    horizon = anchor + timedelta(weeks=weeks_fwd)           # how far ahead of today to plan
    sessions = []
    w = 0
    while monday + timedelta(weeks=w) <= horizon:
        week = monday + timedelta(weeks=w)
        w += 1
        for item in weekly:
            d = week + timedelta(days=int(item.get("dow", 0)))
            if d < start or d > horizon:                    # keep to [start, horizon]
                continue
            if (item.get("from") and d.isoformat() < item["from"]) or \
               (item.get("until") and d.isoformat() > item["until"]):  # item's own date range
                continue
            if (d.isoformat(), item.get("title", "")) in skip:  # skipped this date only
                continue
            it = _series_variant(item, d)
            if (d.isoformat(), it.get("title", "")) in skip:
                continue
            sessions.append({"date": d.isoformat(), "sport": it.get("sport", "strength"),
                             "title": it.get("title", ""), "km": it.get("km"),
                             "min": it.get("min"), "notes": it.get("notes", ""),
                             **({"alt": it["alt"]} if it.get("alt") else {})})
    sessions.sort(key=lambda s: s["date"])
    return json.dumps({"sessions": sessions}, indent=2)


def _plan_json(demo: bool, activities: list, anchor: date | None = None) -> str:
    """The published plan.json for the site. A real build uses explicit sessions
    in plan.json if there are any; otherwise it expands plan_template.json into a
    rolling dated plan so the calendar stays current. Demo builds seed a sample."""
    if not demo:
        src = HERE / "plan.json"
        if src.exists():
            try:
                data = json.loads(src.read_text(encoding="utf-8"))
            except (ValueError, OSError):
                data = None
            if isinstance(data, dict) and data.get("sessions"):
                return src.read_text(encoding="utf-8")
        tmpl_path = HERE / "plan_template.json"
        if tmpl_path.exists():
            try:
                return _plan_from_template(json.loads(tmpl_path.read_text(encoding="utf-8")), anchor or date.today())
            except (ValueError, OSError):
                pass
        return json.dumps({"sessions": []})
    from datetime import timedelta
    sessions = []
    today = date.today()
    # Some planned sessions that line up with recent demo activities, and a few ahead.
    for i, (off, sport, title, km, mn) in enumerate([
        (-9, "running", "Easy run", 8, 45), (-7, "cycling", "Endurance ride", 40, 90),
        (-5, "running", "Intervals 5×1km", 9, 50), (-3, "strength", "Gym – legs", None, 45),
        (-1, "cycling", "Tempo ride", 35, 75), (0, "running", "Recovery jog", 5, 30),
        (2, "cycling", "Long ride", 90, 180), (4, "running", "Threshold 4×8min", 10, 55),
    ]):
        sessions.append({"date": (today + timedelta(days=off)).isoformat(), "sport": sport,
                         "title": title, "km": km, "min": mn, "notes": ""})
    return json.dumps({"sessions": sessions}, indent=2)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--out", default="_site", help="output directory (replaced)")
    parser.add_argument("--demo", action="store_true", help="use made-up demo data")
    parser.add_argument("--date", type=date.fromisoformat, default=None,
                        help="show data up to this day (YYYY-MM-DD), e.g. yesterday to hide today; default: today")
    parser.add_argument("--noindex", action=argparse.BooleanOptionalAction, default=True,
                        help="ask search engines not to index the page (default: on)")
    args = parser.parse_args()

    if args.demo:
        client, demo = DemoClient(), True
    else:
        _load_dotenv(HERE / ".env")
        key = os.environ.get("GARMIN_PERSONAL_API_KEY", "").strip()
        if not key:
            print("GARMIN_PERSONAL_API_KEY is not set (use --demo for made-up data).", file=sys.stderr)
            return 2
        client, demo = PersonalApiClient(key), False

    end = min(args.date or date.today(), date.today())
    if not demo:  # COROS summaries saved in the repo by the scheduled task
        try:
            client = MergedClient(client, CorosFile(), date.fromisoformat(DEFAULT_SINCE), end)
            print(f"COROS: {len(client.extra)} sessions, {len(client.days)} days.")
        except Exception as exc:  # noqa: BLE001
            print(f"::warning::COROS data is missing from this build. {exc}")
    # COROS data (through Intervals.icu) is optional: without a key, or if it fails, publish Garmin's.
    icu_key = "" if demo else os.environ.get("INTERVALS_API_KEY", "").strip()
    if icu_key:
        try:
            since = date.fromisoformat(os.environ.get("INTERVALS_SINCE", "").strip() or DEFAULT_SINCE)
            client = MergedClient(client, IntervalsClient(icu_key), since, end)
            fields = ("restingHR", "sleepSecs", "hrv", "steps")
            print(f"Intervals.icu: {len(client.extra)} activities since {since}; days with "
                  + ", ".join(f"{f}: {sum(1 for r in client.days.values() if r.get(f))}" for f in fields))
        except Exception as exc:  # noqa: BLE001
            print(f"::warning::COROS data is missing from this build. {exc}")
    # Garmin rate-limits bursts. If everything came back rate limited, wait and try again.
    for attempt in range(4):
        try:
            payload = build_dashboard(client, end, MAX_TREND_DAYS)
        except GarminError as exc:
            print(f"Garmin error: {exc}", file=sys.stderr)
            return 1
        errs = payload.get("errors") or {}
        # Retry only when every error looks temporary: rate limits or a Garmin server/token hiccup.
        transient = lambda e: "rate limit" in e or "token service" in e or "HTTP 5" in e  # noqa: E731
        if payload.get("today") or payload.get("sleep") or not errs or not all(transient(e) for e in errs.values()):
            break
        print(f"Garmin is unavailable or rate limiting; waiting {60 * (attempt + 1)} s before trying again.", file=sys.stderr)
        time.sleep(60 * (attempt + 1))
    if not payload.get("today") and not payload.get("sleep"):
        # Fail the build so the previously published site stays up.
        print(f"No usable data returned (errors: {payload.get('errors')}).", file=sys.stderr)
        return 1
    payload["demo"] = demo

    # Records and the 5-year view are a bonus: if they fail, publish the health data anyway.
    activities: dict[str, list] = {}
    for sport in ("running", "cycling"):
        try:
            activities[sport] = fetch_all(client, sport)
        except Exception as exc:  # noqa: BLE001
            print(f"Couldn't read {sport} history: {exc}", file=sys.stderr)
    try:
        records = build_records(client, end, activities)
    except Exception as exc:  # noqa: BLE001
        records = {"running": None, "cycling": None, "errors": {"all": str(exc)}}
    records["demo"] = demo
    try:
        history = build_history(client, end, runs=activities.get("running"), rides=activities.get("cycling"))
    except Exception as exc:  # noqa: BLE001
        history = {"months": [], "metrics": [], "errors": {"all": str(exc)}}
    history["demo"] = demo
    # Ride heat map: GPS tracks are cached between builds; only new rides are fetched.
    if demo:
        heat = demo_heatmap()
    else:
        try:
            heat = build_heatmap(client, activities.get("cycling") or [], HERE / ".heat-cache",
                                 budget_s=float(os.environ.get("HEATMAP_BUDGET_S", "1500")))
        except Exception as exc:  # noqa: BLE001
            print(f"Heat map failed: {exc}", file=sys.stderr)
            heat = {"segments": [], "rides": 0, "km": 0, "pending": 0, "years": [], "error": str(exc)}
    try:
        calendar = build_calendar(client, end)
    except Exception as exc:  # noqa: BLE001
        calendar = {"activities": [], "errors": {"all": str(exc)}}
    if not demo:
        merge_manual(calendar, HERE / "manual_activities.json")
    calendar["demo"] = demo

    out = Path(args.out).resolve()
    if out.exists():
        shutil.rmtree(out)
    shutil.copytree(HERE / "static", out / "static")

    app = create_app({"SERVER_API_KEY": "", "DASHBOARD_PASSWORD": ""})
    with app.test_request_context("/"):
        html = app.jinja_env.get_template("dashboard.html").render(
            demo=demo, max_days=MAX_TREND_DAYS, static_src="data.json", records_src="records.json", history_src="history.json",
            calendar_src="calendar.json", plan_src="plan.json", gym_src="gym.json", sync_repo=("" if demo else os.environ.get("GITHUB_REPOSITORY", "")), csrf_token=lambda: "",
            url_for=lambda endpoint, filename=None, **_: f"static/{filename}",
        )
    if args.noindex:
        html = html.replace("<head>", '<head>\n  <meta name="robots" content="noindex">', 1)
    (out / "index.html").write_text(html, encoding="utf-8")
    (out / "data.json").write_text(json.dumps(payload, separators=(",", ":")), encoding="utf-8")
    (out / "records.json").write_text(json.dumps(records, separators=(",", ":")), encoding="utf-8")
    (out / "history.json").write_text(json.dumps(history, separators=(",", ":")), encoding="utf-8")
    (out / "heatmap.json").write_text(json.dumps(heat, separators=(",", ":")), encoding="utf-8")
    (out / "calendar.json").write_text(json.dumps(calendar, separators=(",", ":")), encoding="utf-8")
    (out / "plan.json").write_text(_plan_json(demo, calendar["activities"], end), encoding="utf-8")
    gym_src_file = HERE / "gym.json"
    if gym_src_file.exists():
        (out / "gym.json").write_text(gym_src_file.read_text(encoding="utf-8"), encoding="utf-8")
    gym_log_file = HERE / "gym_log.json"
    (out / "gym_log.json").write_text(
        gym_log_file.read_text(encoding="utf-8") if gym_log_file.exists() and not demo else '{"sessions": []}',
        encoding="utf-8")
    (out / ".nojekyll").write_text("")
    print(f"Built {out} for {payload['anchorDate']} ({len(payload['activities'])} activities, "
          f"errors: {payload['errors'] or 'none'}; records errors: {records['errors'] or 'none'}; "
          f"5-year view: {len(history['metrics'])} measures; "
          f"calendar: {len(calendar['activities'])} activities, errors: {history['errors'] or calendar['errors'] or 'none'})")
    print(f"Heat map: {heat.get('rides', 0)} rides, {len(heat.get('segments', []))} segments, "
          f"{heat.get('fetched', 0)} fetched this build, {heat.get('pending', 0)} still to fetch.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
