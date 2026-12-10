"""Garmin Connect health dashboard (Flask).

Run:  python app.py   (then open http://127.0.0.1:5000)

Sign-in uses your Garmin Connect *Personal API key*. The key stays on this
server in memory only, never in the browser. The browser just holds a random
session id in an HttpOnly cookie.
"""

from __future__ import annotations

import hmac
import logging
import os
import secrets
import threading
from pathlib import Path
import time
from dataclasses import dataclass, field
from datetime import date
from pathlib import Path
from typing import Any

from flask import Flask, abort, jsonify, redirect, render_template, request, session, url_for

from demo_client import DemoClient
from garmin_client import GarminAuthError, GarminError, PersonalApiClient
from garmin_service import MAX_TREND_DAYS, build_dashboard
from calendar_data import build_calendar, merge_manual
from history import build_history
from records import build_records

log = logging.getLogger("garmin-dashboard")


def _load_dotenv(path: Path) -> None:
    """Tiny .env loader so no extra dependency is needed."""
    if not path.exists():
        return
    for line in path.read_text().splitlines():
        line = line.strip()
        if line and not line.startswith("#") and "=" in line:
            k, v = line.split("=", 1)
            os.environ.setdefault(k.strip(), v.strip().strip('"').strip("'"))


_load_dotenv(Path(__file__).with_name(".env"))

SESSION_TTL_SECONDS = 12 * 3600
CACHE_TTL_SECONDS = 5 * 60
HISTORY_TTL_SECONDS = 12 * 60 * 60  # 5 years of data: a couple of minutes to fetch
RECORDS_TTL_SECONDS = 6 * 60 * 60  # all-time records change rarely and take a few seconds to compute


@dataclass
class UserSession:
    client: Any
    demo: bool = False
    created: float = field(default_factory=time.time)
    cache: dict[tuple, tuple[float, dict]] = field(default_factory=dict)


class SessionStore:
    """In-memory server-side sessions: API keys never leave the server."""

    def __init__(self) -> None:
        self._items: dict[str, UserSession] = {}
        self._lock = threading.Lock()

    def create(self, s: UserSession) -> str:
        sid = secrets.token_urlsafe(32)
        with self._lock:
            self._purge()
            self._items[sid] = s
        return sid

    def get(self, sid: str | None) -> UserSession | None:
        if not sid:
            return None
        with self._lock:
            s = self._items.get(sid)
            if s and time.time() - s.created > SESSION_TTL_SECONDS:
                del self._items[sid]
                return None
            return s

    def delete(self, sid: str | None) -> None:
        with self._lock:
            self._items.pop(sid or "", None)

    def _purge(self) -> None:
        now = time.time()
        for sid in [k for k, v in self._items.items() if now - v.created > SESSION_TTL_SECONDS]:
            del self._items[sid]


def create_app(config: dict | None = None) -> Flask:
    app = Flask(__name__)
    app.config.update(
        SECRET_KEY=os.environ.get("FLASK_SECRET_KEY") or secrets.token_hex(32),
        SESSION_COOKIE_HTTPONLY=True,
        SESSION_COOKIE_SAMESITE="Lax",
        SESSION_COOKIE_SECURE=os.environ.get("SESSION_COOKIE_SECURE", "0") == "1",
        # A key configured on the server lets you sign in with one click.
        SERVER_API_KEY=os.environ.get("GARMIN_PERSONAL_API_KEY", "").strip(),
        # Required to use the server-configured key, if set.
        DASHBOARD_PASSWORD=os.environ.get("DASHBOARD_PASSWORD", ""),
        CLIENT_FACTORY=PersonalApiClient,
        DEMO_ENABLED=os.environ.get("DEMO_ENABLED", "1") == "1",
    )
    if config:
        app.config.update(config)
    store = SessionStore()
    app.extensions["sessions"] = store

    def current() -> UserSession | None:
        return store.get(session.get("sid"))

    def csrf_token() -> str:
        if "csrf" not in session:
            session["csrf"] = secrets.token_urlsafe(24)
        return session["csrf"]

    def check_csrf() -> None:
        sent = request.form.get("csrf") or request.headers.get("X-CSRF-Token") or ""
        expected = session.get("csrf") or ""
        if not expected or not hmac.compare_digest(sent, expected):
            abort(400, "Invalid or missing CSRF token. Reload the page and try again.")

    def start_session(client: Any, demo: bool = False) -> None:
        store.delete(session.get("sid"))
        session.clear()
        session["sid"] = store.create(UserSession(client=client, demo=demo))
        session.permanent = False

    app.jinja_env.globals["csrf_token"] = csrf_token

    @app.after_request
    def security_headers(resp):
        resp.headers.setdefault("X-Content-Type-Options", "nosniff")
        resp.headers.setdefault("X-Frame-Options", "DENY")
        resp.headers.setdefault("Referrer-Policy", "no-referrer")
        resp.headers.setdefault(
            "Content-Security-Policy",
            "default-src 'self'; script-src 'self'; "
            "style-src 'self'; img-src 'self' data:; connect-src 'self'",
        )
        if request.path.startswith("/api/"):
            resp.headers["Cache-Control"] = "no-store"
        return resp

    # ------------------------------------------------------------------ pages
    @app.get("/")
    def index():
        s = current()
        if not s:
            return redirect(url_for("login"))
        return render_template("dashboard.html", demo=s.demo, max_days=MAX_TREND_DAYS)

    @app.route("/login", methods=["GET", "POST"])
    def login():
        error = None
        if request.method == "POST":
            check_csrf()
            use_server_key = request.form.get("use_server_key") == "1"
            try:
                if use_server_key:
                    if not app.config["SERVER_API_KEY"]:
                        raise GarminAuthError("No API key is configured on the server.")
                    pw = app.config["DASHBOARD_PASSWORD"]
                    if pw and not hmac.compare_digest(request.form.get("password", ""), pw):
                        raise GarminAuthError("Incorrect dashboard password.")
                    api_key = app.config["SERVER_API_KEY"]
                else:
                    api_key = request.form.get("api_key", "")
                client = app.config["CLIENT_FACTORY"](api_key)
                client.authenticate()  # validates the key with Garmin right away
            except GarminError as exc:
                error = str(exc)
            else:
                start_session(client)
                return redirect(url_for("index"))
        return render_template(
            "login.html",
            error=error,
            server_key=bool(app.config["SERVER_API_KEY"]),
            needs_password=bool(app.config["DASHBOARD_PASSWORD"]),
            demo_enabled=app.config["DEMO_ENABLED"],
        ), (401 if error else 200)

    @app.post("/login/demo")
    def login_demo():
        check_csrf()
        if not app.config["DEMO_ENABLED"]:
            abort(404)
        start_session(DemoClient(), demo=True)
        return redirect(url_for("index"))

    @app.post("/logout")
    def logout():
        check_csrf()
        store.delete(session.get("sid"))
        session.clear()
        return redirect(url_for("login"))

    # -------------------------------------------------------------------- api
    @app.get("/api/dashboard")
    def api_dashboard():
        s = current()
        if not s:
            return jsonify(error="Not signed in.", reauth=True), 401
        try:
            end = date.fromisoformat(request.args.get("date") or date.today().isoformat())
            days = int(request.args.get("days", 14))
        except ValueError:
            return jsonify(error="Invalid date or days."), 400
        end = min(end, date.today())
        days = max(7, min(MAX_TREND_DAYS, days))
        key = (end.isoformat(), days)
        hit = s.cache.get(key)
        if hit and request.args.get("refresh") != "1" and time.time() - hit[0] < CACHE_TTL_SECONDS:
            return jsonify(hit[1])
        try:
            payload = build_dashboard(s.client, end, days)
        except GarminAuthError as exc:
            store.delete(session.get("sid"))
            return jsonify(error=str(exc), reauth=True), 401
        except GarminError as exc:
            return jsonify(error=str(exc)), 502
        payload["demo"] = s.demo
        s.cache[key] = (time.time(), payload)
        return jsonify(payload)

    @app.get("/api/records")
    def api_records():
        s = current()
        if not s:
            return jsonify(error="Not signed in.", reauth=True), 401
        hit = s.cache.get(("records",))
        if hit and request.args.get("refresh") != "1" and time.time() - hit[0] < RECORDS_TTL_SECONDS:
            return jsonify(hit[1])
        try:
            payload = build_records(s.client)
        except GarminAuthError as exc:
            store.delete(session.get("sid"))
            return jsonify(error=str(exc), reauth=True), 401
        payload["demo"] = s.demo
        s.cache[("records",)] = (time.time(), payload)
        return jsonify(payload)

    @app.get("/api/history")
    def api_history():
        s = current()
        if not s:
            return jsonify(error="Not signed in.", reauth=True), 401
        hit = s.cache.get(("history",))
        if hit and request.args.get("refresh") != "1" and time.time() - hit[0] < HISTORY_TTL_SECONDS:
            return jsonify(hit[1])
        try:
            payload = build_history(s.client, date.today())
        except GarminAuthError as exc:
            store.delete(session.get("sid"))
            return jsonify(error=str(exc), reauth=True), 401
        payload["demo"] = s.demo
        s.cache[("history",)] = (time.time(), payload)
        return jsonify(payload)

    @app.get("/api/calendar")
    def api_calendar():
        s = current()
        if not s:
            return jsonify(error="Not signed in.", reauth=True), 401
        hit = s.cache.get(("calendar",))
        if hit and request.args.get("refresh") != "1" and time.time() - hit[0] < CACHE_TTL_SECONDS:
            return jsonify(hit[1])
        try:
            payload = build_calendar(s.client, None)
            if not s.demo:
                merge_manual(payload, Path(__file__).resolve().parent / "manual_activities.json")
        except GarminAuthError as exc:
            store.delete(session.get("sid"))
            return jsonify(error=str(exc), reauth=True), 401
        payload["demo"] = s.demo
        s.cache[("calendar",)] = (time.time(), payload)
        return jsonify(payload)

    @app.get("/gym.json")
    def gym_json():
        src = Path(__file__).resolve().parent / "gym.json"
        if src.exists():
            return app.response_class(src.read_text(encoding="utf-8"), mimetype="application/json")
        return jsonify(error="No program"), 404

    @app.get("/gym_log.json")
    def gym_log_json():
        src = Path(__file__).resolve().parent / "gym_log.json"
        body = src.read_text(encoding="utf-8") if src.exists() else '{"sessions": []}'
        return app.response_class(body, mimetype="application/json")

    @app.get("/plan.json")
    def plan_json():
        src = Path(__file__).resolve().parent / "plan.json"
        if src.exists():
            return app.response_class(src.read_text(encoding="utf-8"), mimetype="application/json")
        return jsonify(sessions=[])

    @app.get("/healthz")
    def healthz():
        return {"ok": True}

    return app


if __name__ == "__main__":
    logging.basicConfig(level=logging.INFO)
    host = os.environ.get("HOST", "127.0.0.1")
    port = int(os.environ.get("PORT", "5000"))
    create_app().run(host=host, port=port, debug=False)
