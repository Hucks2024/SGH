import re
from datetime import date, timedelta

import pytest

import app as app_module
from demo_client import DemoClient
from garmin_client import GarminAuthError, _jwt_expiry
from garmin_service import build_dashboard, normalize_summary


class FakeKeyClient(DemoClient):
    """Accepts only the key 'good-key'; serves demo data otherwise."""

    def __init__(self, api_key):
        super().__init__()
        self.api_key = api_key

    def authenticate(self, force=False):
        if self.api_key != "good-key":
            raise GarminAuthError("Garmin rejected this API key.")


@pytest.fixture
def client(monkeypatch):
    monkeypatch.delenv("GARMIN_PERSONAL_API_KEY", raising=False)
    a = app_module.create_app({"TESTING": True, "CLIENT_FACTORY": FakeKeyClient,
                               "SERVER_API_KEY": "", "DASHBOARD_PASSWORD": ""})
    return a.test_client()


def csrf(c, path="/login"):
    html = c.get(path).get_data(as_text=True)
    return re.search(r'name="csrf" value="([^"]+)"', html).group(1)


def test_redirects_to_login_when_signed_out(client):
    r = client.get("/")
    assert r.status_code == 302 and r.headers["Location"].endswith("/login")
    assert client.get("/api/dashboard").status_code == 401


def test_login_rejects_missing_csrf(client):
    assert client.post("/login", data={"api_key": "good-key"}).status_code == 400


def test_bad_key_shows_error(client):
    r = client.post("/login", data={"api_key": "nope", "csrf": csrf(client)})
    assert r.status_code == 401
    assert "rejected" in r.get_data(as_text=True)


def test_login_dashboard_logout(client):
    r = client.post("/login", data={"api_key": "good-key", "csrf": csrf(client)})
    assert r.status_code == 302
    assert client.get("/").status_code == 200
    data = client.get("/api/dashboard?days=7").get_json()
    assert data["days"] == 7 and len(data["trend"]) == 7
    assert data["today"]["steps"] > 0
    assert data["sleep"]["score"] is not None
    assert "good-key" not in str(data)  # key never sent to the browser
    token = csrf(client, "/")
    assert client.post("/logout", data={"csrf": token}).status_code == 302
    assert client.get("/api/dashboard").status_code == 401


def test_server_key_requires_password(monkeypatch):
    a = app_module.create_app({"TESTING": True, "CLIENT_FACTORY": FakeKeyClient,
                               "SERVER_API_KEY": "good-key", "DASHBOARD_PASSWORD": "pw"})
    c = a.test_client()
    bad = c.post("/login", data={"use_server_key": "1", "password": "x", "csrf": csrf(c)})
    assert bad.status_code == 401
    ok = c.post("/login", data={"use_server_key": "1", "password": "pw", "csrf": csrf(c)})
    assert ok.status_code == 302


def test_demo_login(client):
    r = client.post("/login/demo", data={"csrf": csrf(client)})
    assert r.status_code == 302
    data = client.get("/api/dashboard").get_json()
    assert data["demo"] is True
    assert "demo data" in client.get("/").get_data(as_text=True)


def test_dashboard_snaps_to_latest_synced_day():
    last_sync = date.today() - timedelta(days=5)
    payload = build_dashboard(DemoClient(today=last_sync), date.today(), 14)
    assert payload["anchorDate"] == last_sync.isoformat()
    assert payload["requestedDate"] == date.today().isoformat()
    assert payload["trend"][-1]["date"] == last_sync.isoformat()
    assert payload["trend"][-1]["steps"] is not None


def test_failing_endpoint_only_blanks_its_card():
    class Broken(DemoClient):
        def hrv_summaries(self, start, end):
            raise RuntimeError("boom")

    payload = build_dashboard(Broken(), date.today(), 7)
    assert payload["hrv"] is None and "hrv" in payload["errors"]
    assert payload["today"]["steps"] is not None


def test_normalize_summary_handles_missing_and_negative_values():
    n = normalize_summary({"calendarDate": "2026-01-01", "stress": {"avgLevel": -1}})
    assert n["stressAvg"] is None and n["steps"] is None and n["intensityMinutes"] == 0


def test_jwt_expiry_fallback():
    assert _jwt_expiry("not-a-jwt") > 0


def test_vo2_split_by_sport():
    from garmin_service import normalize_vo2
    raw = [
        {"generic": {"calendarDate": "2026-06-14", "vo2MaxPreciseValue": 69.4, "sport": "CYCLING"},
         "cycling": {"calendarDate": "2026-06-14", "vo2MaxPreciseValue": 69.4, "sport": "CYCLING"}},
        {"generic": {"calendarDate": "2026-06-21", "vo2MaxPreciseValue": 57.1, "sport": "RUNNING"}, "cycling": None},
    ]
    v = normalize_vo2(raw)
    assert v["running"] == 57.1 and [p["value"] for p in v["series"]] == [57.1]
    assert v["cycling"] == 69.4 and len(v["cyclingSeries"]) == 1


def test_static_build_demo(tmp_path):
    import json
    import subprocess
    import sys
    from pathlib import Path

    script = Path(__file__).resolve().parents[1] / "build_static.py"
    out = tmp_path / "site"
    r = subprocess.run([sys.executable, str(script), "--demo", "--out", str(out)], capture_output=True, text=True)
    assert r.returncode == 0, r.stderr
    html = (out / "index.html").read_text()
    assert 'data-static-src="data.json"' in html
    assert 'href="static/css/style.css"' in html  # relative, works under /<repo>/ on Pages
    assert 'action="/logout"' not in html and 'id="end-date"' not in html
    assert 'name="robots" content="noindex"' in html
    data = json.loads((out / "data.json").read_text())
    assert data["demo"] is True and len(data["trend"]) == 28
    assert (out / "static/vendor/chart.umd.min.js").exists() and (out / ".nojekyll").exists()
    assert 'data-records-src="records.json"' in html and 'id="panel-cycling"' not in html and 'id="tab-calendar"' in html
    rec = json.loads((out / "records.json").read_text())
    assert rec["running"]["records"] and rec["cycling"]["powerCurve"] and not rec["errors"]


def test_static_build_requires_key(tmp_path):
    import os
    import shutil
    import subprocess
    import sys
    from pathlib import Path

    # Copy the app without its .env so no key can be found anywhere.
    src = Path(__file__).resolve().parents[1]
    app_copy = tmp_path / "app"
    shutil.copytree(src, app_copy, ignore=shutil.ignore_patterns(".env", ".venv", "__pycache__", "tests", "docs-preview"))
    env = {k: v for k, v in os.environ.items() if k != "GARMIN_PERSONAL_API_KEY"}
    r = subprocess.run([sys.executable, str(app_copy / "build_static.py"), "--out", str(tmp_path / "o")],
                       capture_output=True, text=True, env=env)
    assert r.returncode == 2 and "GARMIN_PERSONAL_API_KEY" in r.stderr
    assert not (tmp_path / "o").exists()


# ---------------------------------------------------------------- records
def _run(**kw):
    a = {"activityId": 1, "activityName": "Run", "startTimeLocal": "2024-05-01 07:00:00",
         "activityType": {"typeKey": "running"}, "distance": 10000, "duration": 2700,
         "averageRunningCadenceInStepsPerMinute": 170}
    a.update(kw)
    return a


def _ride(**kw):
    a = {"activityId": 2, "activityName": "Ride", "startTimeLocal": "2024-05-01 07:00:00",
         "activityType": {"typeKey": "cycling"}, "distance": 60000, "duration": 7200, "averageSpeed": 60000 / 7200}
    a.update(kw)
    return a


def test_records_reject_impossible_activities():
    from records import cycling_records, running_records

    runs = running_records([
        _run(activityId=1, fastestSplit_5000=1300),
        _run(activityId=2, fastestSplit_5000=600),                      # faster than the world record
        _run(activityId=3, distance=39000, duration=6600, averageRunningCadenceInStepsPerMinute=66),  # a ride
        _run(activityId=4, distance=111000, duration=234000),           # watch left running
        _run(activityId=5, activityType={"typeKey": "treadmill_running"}, fastestSplit_5000=1000),
    ])
    best = {r["key"]: r for r in runs["records"]}
    assert best["fastestSplit_5000"]["activityId"] == 1 and best["fastestSplit_5000"]["value"] == 1300
    assert best["longest"]["activityId"] == 1
    assert runs["totals"]["count"] == 3  # runs 1, 2 (only its split is bad) and the treadmill run

    rides = cycling_records([
        _ride(activityId=10, maxAvgPower_5=900, maxAvgPower_60=500, maxAvgPower_1200=300, maxFtp=290),
        _ride(activityId=11, maxAvgPower_1=55920, maxAvgPower_5=11212, maxAvgPower_1200=250),  # broken power meter
        _ride(activityId=12, distance=16_256_600, averageSpeed=35.3),   # GPS junk
        _ride(activityId=13, activityType={"typeKey": "indoor_cycling"}, distance=0, maxAvgPower_1200=320),
        _ride(activityId=14, activityType={"typeKey": "e_bike_mountain"}, maxAvgPower_1200=400),
    ])
    best = {r["key"]: r for r in rides["records"]}
    assert best["longest"]["activityId"] == 10                  # not the 16,000 km glitch or the indoor ride
    assert best["power1200"]["activityId"] == 13                 # indoor counts for power, e-bike doesn't
    assert best["power5"]["value"] == 900                       # the 11 kW spike is ignored
    assert best["ftp"]["value"] == 290
    watts = [p["watts"] for p in rides["powerCurve"]]
    assert watts == sorted(watts, reverse=True)


def test_run_records_estimate_from_average_only_for_verified_runs():
    from records import running_records

    r = running_records([_run(distance=10000, duration=2700)])
    five = next(x for x in r["records"] if x["key"] == "fastestSplit_5000")
    assert five["estimated"] and five["value"] == 1350
    r = running_records([_run(averageRunningCadenceInStepsPerMinute=None)])
    assert not any(x["key"] == "fastestSplit_5000" for x in r["records"])


def test_records_api(client):
    assert client.get("/api/records").status_code == 401
    client.post("/login", data={"api_key": "good-key", "csrf": csrf(client)})
    data = client.get("/api/records").get_json()
    assert data["running"]["totals"]["count"] > 0 and data["cycling"]["powerCurve"]
    assert {"running", "cycling", "errors", "fetchedAt"} <= set(data)


def test_records_respect_end_date():
    from records import build_records

    full = build_records(DemoClient())
    cut = build_records(DemoClient(), date.today() - timedelta(days=30))
    assert cut["running"]["totals"]["count"] < full["running"]["totals"]["count"]


def test_history_trajectory():
    from history import assemble, build_history

    months = ["2026-01", "2026-02", "2026-03", "2026-04", "2026-05", "2026-06", "2026-07"]
    m = assemble(months, {"rideDistance": [100, 120, None, 140, 160, 180, 5],
                          "restingHR": [50, 49, 48, 47, 46, 45, 44]}, last_month_partial=True)
    ride = next(x for x in m if x["key"] == "rideDistance")
    assert ride["nowTo"] == "2026-06"                  # the unfinished month is left out of "now"
    assert ride["trend"][-1] is None and ride["values"][-1] == 5
    assert ride["then"] == 110 and ride["now"] == 170
    rhr = next(x for x in m if x["key"] == "restingHR")
    assert rhr["change"] < 0 and rhr["better"] == "lower"
    assert not any(x["key"] == "hrv" for x in m)       # no data, not shown

    h = build_history(DemoClient(), date.today(), sleep=lambda s: None)
    assert len(h["months"]) == 60 and h["metrics"] and not h["errors"]


def test_history_api(client):
    assert client.get("/api/history").status_code == 401
    client.post("/login", data={"api_key": "good-key", "csrf": csrf(client)})
    assert client.get("/api/history").get_json()["metrics"]


def test_calendar_categories_match_ui():
    from calendar_data import build_calendar, category_of, normalize_for_calendar

    # The UI plans against these names; category_of must return exactly them.
    assert category_of("virtual_run") == "running"
    assert category_of("gravel_cycling") == "cycling"
    assert category_of("open_water_swimming") == "swimming"
    assert category_of("hiking") == "walking"
    assert category_of("yoga") == "yoga"
    assert category_of("strength_training") == "strength"
    assert category_of("skiing") == "other"

    acts = normalize_for_calendar([
        {"activityId": 1, "startTimeLocal": "2026-12-05 07:00:00",
         "activityType": {"typeKey": "treadmill_running"}, "distance": 5000, "duration": 1800},
        {"activityId": 2, "startTimeLocal": "", "activityType": {"typeKey": "cycling"}},  # no date: dropped
    ])
    assert len(acts) == 1 and acts[0]["category"] == "running"

    cal = build_calendar(DemoClient(), date.today())
    assert cal["activities"] and not cal["errors"]
    assert {"running", "cycling"} <= {a["category"] for a in cal["activities"]}
    assert all(a["date"] <= date.today().isoformat() for a in cal["activities"])


def test_sleep_falls_back_to_last_night():
    from datetime import date as _date

    class NoRecentSleep(DemoClient):
        def sleep_summaries(self, start, end):
            rows = super().sleep_summaries(start, end)
            cut = (end - timedelta(days=2)).isoformat()
            return [r for r in rows if r.get("calendarDate", "") <= cut]  # nothing for the last 2 days

    d = build_dashboard(NoRecentSleep(), _date.today(), 14)
    assert d["sleep"] is not None                       # still shows a sleep...
    assert d["sleep"]["date"] <= (_date.today() - timedelta(days=2)).isoformat()  # ...the most recent one


def test_plan_template_expands_to_rolling_dated_sessions():
    import json
    import build_static

    # "Today" a week after the template's fixed start (2026-12-08).
    anchor = date(2026, 12, 15)
    out = json.loads(build_static._plan_json(False, [], anchor))
    sessions = out["sessions"]
    assert sessions, "template should produce dated sessions"

    # Nothing before the fixed start; days since the start stay in (so completed
    # recent sessions still show); horizon runs weeks past today; sorted.
    assert min(s["date"] for s in sessions) >= "2026-12-08"
    assert any(s["date"] < anchor.isoformat() for s in sessions), "recent past since start kept"
    assert max(s["date"] for s in sessions) >= (anchor + timedelta(weeks=7)).isoformat()
    assert [s["date"] for s in sessions] == sorted(s["date"] for s in sessions)
    assert {s["sport"] for s in sessions} <= {"running", "cycling", "swimming", "strength", "walking", "yoga"}

    # The 8 Dec commute ride is skipped, but Gym A that day stays.
    dec8 = [s["title"] for s in sessions if s["date"] == "2026-12-08"]
    assert "Easy commute ride" not in dec8
    assert any(t.startswith("Gym A") for t in dec8)

    # A full week carries runs, rides and gym.
    monday = anchor - timedelta(days=anchor.weekday())
    week = {s["date"]: s for s in sessions
            if monday.isoformat() <= s["date"] <= (monday + timedelta(days=6)).isoformat()}
    sports = {s["sport"] for s in week.values()}
    assert {"running", "cycling", "strength"} <= sports

    # Explicit sessions in plan.json win over the template.
    import tempfile
    import pathlib
    with tempfile.TemporaryDirectory() as td:
        plan = pathlib.Path(td) / "plan.json"
        plan.write_text(json.dumps({"sessions": [{"date": "2026-12-25", "sport": "running", "title": "X"}]}))
        orig = build_static.HERE
        try:
            build_static.HERE = pathlib.Path(td)
            pinned = json.loads(build_static._plan_json(False, [], anchor))
        finally:
            build_static.HERE = orig
    assert len(pinned["sessions"]) == 1 and pinned["sessions"][0]["date"] == "2026-12-25"


def test_manual_activities_merge_into_calendar(tmp_path):
    import json
    from calendar_data import merge_manual
    f = tmp_path / "m.json"
    f.write_text(json.dumps({"activities": [
        {"date": "2026-12-08", "sport": "yoga", "name": "Yin & Sound", "place": "Fulham South", "min": 60},
        {"date": "2026-12-20", "sport": "yoga", "name": "Future class", "min": 60},
    ]}))
    payload = {"activities": [{"date": "2026-12-09", "category": "running"}], "endDate": "2026-12-10"}
    merge_manual(payload, f)
    acts = payload["activities"]
    assert [a["date"] for a in acts] == ["2026-12-09", "2026-12-08"]
    assert acts[1]["category"] == "yoga" and acts[1]["durationSec"] == 3600
    assert acts[1]["name"] == "Yin & Sound (Fulham South)"
    # the repo's file parses
    from calendar_data import manual_activities
    from pathlib import Path
    assert len(manual_activities(Path(__file__).resolve().parent.parent / "manual_activities.json")) == 12


# ---------------------------------------------------------------- heat map
def test_heatmap_polyline_roundtrip_and_privacy(tmp_path):
    import heatmap as H
    pts = [(51.5 + i * 0.001, -0.2 + i * 0.0005) for i in range(60)]   # ~7 km straight-ish line
    assert all(abs(a - c) < 1e-5 and abs(b - d) < 1e-5 for (a, b), (c, d) in zip(H.decode(H.encode(pts)), pts))
    # ends always trimmed ~300 m
    pieces = H.privatise(pts, [])
    assert pieces and H._dist(pieces[0][0], pts[0]) >= H.TRIM_ENDS_M - 150
    # a frequent start becomes a hidden zone and nothing near it is published
    rides = [{"startLatitude": 51.5, "startLongitude": -0.2, "endLatitude": 51.5, "endLongitude": -0.2}] * 6
    zones = H.find_zones(rides)
    assert len(zones) == 1
    for piece in H.privatise(pts, zones):
        assert all(H._dist(p, zones[0]) >= H.ZONE_RADIUS_M for p in piece)


def test_heatmap_build_uses_cache_and_budget(tmp_path):
    import heatmap as H
    import json

    class Client:
        calls = 0
        def get(self, path, params=None):
            Client.calls += 1
            return {"geoPolylineDTO": {"polyline": [{"lat": 51.4 + i * 0.002, "lon": -0.3 + i * 0.001 + (0.002 if i % 2 else 0)} for i in range(80)]}}

    rides = [{"activityId": i, "startTimeLocal": f"2026-01-{i + 1:02d}", "activityType": {"typeKey": "cycling"},
              "startLatitude": 51.4, "startLongitude": -0.3, "distance": 20000} for i in range(5)]
    rides.append({"activityId": 99, "activityType": {"typeKey": "indoor_cycling"}, "startLatitude": None})
    out = H.build_heatmap(Client(), rides, tmp_path, budget_s=100)
    assert out["rides"] == 5 and out["pending"] == 0 and out["segments"] and Client.calls == 5
    H.build_heatmap(Client(), rides, tmp_path, budget_s=100)
    assert Client.calls == 5                       # second build fetches nothing new
    assert "zones" not in json.dumps(out)          # hidden places are never published


def test_plan_series_progression_week_by_week():
    import json as _json
    from datetime import date
    from build_static import _plan_from_template
    tmpl = {"start": "2026-12-07", "weekly": [{"dow": 2, "sport": "running", "title": "Easy", "min": 50,
            "series_start": "2026-12-16", "series": [{"title": "A1"}, {"title": "B1"}, {"title": "A2"}, {"title": "B2"}]}]}
    s = _json.loads(_plan_from_template(tmpl, date(2026, 12, 16), weeks_fwd=7))["sessions"]
    assert [x["title"] for x in s] == ["Easy", "A1", "B1", "A2", "B2", "A2", "B2", "A2", "B2"]
    assert all(x["sport"] == "running" for x in s) and s[1]["min"] == 50   # unset fields fall back to the item


def test_plan_items_respect_date_range_and_alt():
    import json
    from datetime import date
    import build_static as b
    tmpl = {"start": "2026-12-07", "weekly": [
        {"dow": 3, "sport": "cycling", "title": "Old", "until": "2026-12-16"},
        {"dow": 3, "sport": "cycling", "alt": ["running"], "title": "New", "from": "2026-12-17"},
    ]}
    s = json.loads(b._plan_from_template(tmpl, date(2026, 12, 16), 1))["sessions"]
    assert [(x["date"], x["title"]) for x in s] == [("2026-12-10", "Old"), ("2026-12-17", "New")]
    assert s[1]["alt"] == ["running"] and "alt" not in s[0]


def test_manual_correction_replaces_incomplete_recording(tmp_path):
    import json
    from calendar_data import merge_manual
    f = tmp_path / "m.json"
    f.write_text(json.dumps({"activities": [
        {"date": "2026-12-26", "sport": "running", "name": "Hills", "km": 23.74, "min": 141, "replaces": True}]}))
    for watch in ([], [{"date": "2026-12-26", "category": "running", "distanceM": 21380, "load": 367}]):
        walk = {"date": "2026-12-26", "category": "walking", "distanceM": 2160}
        acts = merge_manual({"activities": [walk, *watch]}, f)["activities"]
        assert sorted(a["distanceM"] for a in acts) == [2160, 23740]
        assert all("replaces" not in a for a in acts)
        assert [a["load"] for a in acts if a.get("manual")] == [367 if watch else None]


# ---------------------------------------------------------------- COROS through Intervals.icu
class FakeIntervals:
    ACTS = [
        {"id": "i1", "start_date_local": "2026-12-26T09:27:00", "type": "Run", "name": "Hills", "distance": 21383,
         "moving_time": 7553, "elapsed_time": 9032, "average_heartrate": 162, "average_cadence": 90.5},
        {"id": "i2", "start_date_local": "2026-12-25T10:01:00", "type": "Ride", "name": "Same ride", "distance": 30000,
         "moving_time": 3600, "elapsed_time": 3700, "stream_types": ["latlng"]},
        {"id": "i3", "start_date_local": "2026-12-26T14:00:00", "type": "Ride", "name": "Spin", "distance": 20000,
         "moving_time": 3000, "elapsed_time": 3000, "stream_types": ["latlng"]},
        {"id": "i4", "start_date_local": "2026-12-26T14:00:00"},
    ]
    WELL = [{"id": "2026-12-25", "restingHR": 45}, {"id": "2026-12-26", "restingHR": 41, "sleepSecs": 31000, "steps": 29746}]

    def __init__(self, status=200):
        self.status, self.calls = status, []

    def get(self, url, params=None, auth=None, timeout=None):
        from types import SimpleNamespace
        self.calls.append((url, params, auth))
        body = self.ACTS if url.endswith("/activities") else self.WELL if url.endswith("/wellness") else \
            [{"type": "latlng", "data": [51.4, 51.5], "data2": [-0.3, -0.2]}]
        return SimpleNamespace(status_code=self.status, ok=self.status < 400, json=lambda: body)


class FakeGarmin:
    RIDE = {"activityId": 7, "activityType": {"typeKey": "road_biking"}, "startTimeLocal": "2026-12-25 10:00:00",
            "duration": 3600, "distance": 30100}

    def activities(self, limit):
        return [self.RIDE]

    def search_activities(self, activity_type=None, start=0, limit=100):
        return [self.RIDE] if start == 0 and activity_type in (None, "cycling") else []

    def daily_summaries(self, start, end):
        return {"data": [{"calendarDate": "2026-12-25", "heartRate": {"restingValue": 39}},
                         {"calendarDate": "2026-12-26", "heartRate": {"restingValue": None}}]}

    def sleep_summaries(self, start, end):
        return None

    def hrv_summaries(self, start, end):
        return {"hrvSummaries": [{"calendarDate": "2026-12-25", "lastNightAvg": 92}]}

    def get(self, path, params=None):
        return "garmin " + path


def _merged(session=None):
    from intervals_client import IntervalsClient, MergedClient
    session = session or FakeIntervals()
    return MergedClient(FakeGarmin(), IntervalsClient("k", session=session, sleep=lambda s: None),
                        date(2026, 12, 25), date(2026, 12, 26))


def test_coros_sessions_join_garmin_without_duplicates():
    from calendar_data import build_calendar
    from records import plausible_run
    c = _merged()
    acts = build_calendar(c, date(2026, 12, 26))["activities"]
    assert [(a["id"], a["category"]) for a in acts] == [("i3", "cycling"), ("i1", "running"), (7, "cycling")]
    run = c.search_activities("running")
    assert [a["activityId"] for a in run] == ["i1"] and plausible_run(run[0])
    assert run[0]["averageRunningCadenceInStepsPerMinute"] == 181
    assert c.search_activities("running", start=100) == []
    assert c.get("/activity-service/activity/i3/details")["geoPolylineDTO"]["polyline"][1] == {"lat": 51.5, "lon": -0.2}
    assert c.get("/activity-service/activity/7/details").startswith("garmin")


def test_coros_days_fill_garmin_gaps_only():
    c = _merged()
    days = {n["date"]: n for n in map(normalize_summary, c.daily_summaries(date(2026, 12, 1), date(2026, 12, 26))["data"])}
    assert days["2026-12-25"]["restingHR"] == 39                      # Garmin wins
    assert days["2026-12-26"]["restingHR"] == 41 and days["2026-12-26"]["hasData"]
    assert [r["sleepTimeSeconds"] for r in c.sleep_summaries(date(2026, 12, 1), date(2026, 12, 26))] == [31000]
    assert len(c.hrv_summaries(date(2026, 12, 1), date(2026, 12, 26))["hrvSummaries"]) == 1
    assert c.daily_summaries(date(2026, 12, 1), date(2026, 12, 24))["data"] != []  # range respected, no crash


def test_intervals_errors_never_show_the_key():
    from intervals_client import IntervalsClient, IntervalsError
    for status, tries in ((401, 1), (503, 3)):
        s = FakeIntervals(status)
        with pytest.raises(IntervalsError) as e:
            IntervalsClient("secret-key", session=s, sleep=lambda x: None).wellness(date(2026, 12, 25), date(2026, 12, 26))
        assert "secret-key" not in str(e.value) and len(s.calls) == tries


def test_heatmap_takes_ends_from_the_track_when_missing(tmp_path):
    import heatmap as H
    pts = [(51.4 + i * 0.002, -0.3) for i in range(80)]
    rides = [{"activityId": f"i{i}", "activityType": {"typeKey": "cycling"}, "hasTrack": True} for i in range(6)]
    out = H.publishable(rides, {f"i{i}": {"d": "2026-12-26", "p": H.encode(pts)} for i in range(6)})
    assert out["hiddenPlaces"] == 2                # same start and finish six times: both hidden


def test_coros_file_merges_checks_and_serves(tmp_path):
    import json
    from coros_data import CorosFile, merge
    from intervals_client import MergedClient
    run = {"id": "11", "sport": 100, "start": 1798277220, "end": 1798286252, "sec": 7553, "km": 21.38, "climb": 482}
    s = merge({}, {"days": {"2026-12-26": {"restingHR": 41, "sleepMin": 517, "deepMin": 108, "stress": None}}, "activities": [run]})
    s = merge(s, {"days": {"2026-12-26": {"hrv": 100}}, "activities": [{**run, "hr": 162}]})
    assert s["days"]["2026-12-26"] == {"restingHR": 41, "sleepMin": 517, "deepMin": 108, "hrv": 100}
    assert len(s["activities"]) == 1 and s["activities"][0]["hr"] == 162
    for bad in ({"days": {"2026-12-26": {"lat": 51.6}}}, {"days": {"2026-12-26": {"restingHR": 400}}},
                {"activities": [{**run, "coords": 1}]}, {"activities": [{"id": "12", "sport": 100}]}, {"gps": []}):
        with pytest.raises(ValueError):
            merge(s, bad)
    f = tmp_path / "c.json"
    f.write_text(json.dumps(s))
    c = MergedClient(FakeGarmin(), CorosFile(f), date(2026, 12, 25), date(2026, 12, 26))
    assert c.search_activities("running")[0]["startTimeLocal"] == "2026-12-26 09:27:00"
    assert c.hrv_summaries(date(2026, 12, 1), date(2026, 12, 26))["hrvSummaries"][-1] == {"calendarDate": "2026-12-26", "lastNightAvg": 100}
    assert c.sleep_summaries(date(2026, 12, 1), date(2026, 12, 26))[0]["deepSleepSeconds"] == 6480


def test_saved_coros_file_is_valid():
    from coros_data import load, merge
    assert merge({}, load()) == load()
