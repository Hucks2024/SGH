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
