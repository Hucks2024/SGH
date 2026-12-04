"""Minimal client for the official Garmin Connect Personal API.

Auth flow (per Garmin's own client, github.com/garmin/connect-personal-api-python):
  1. POST {base}/personalapitoken-service/personal-api/personal-api-key/token
     with header ``Authorization: ApiKey <personal API key>``; the response body
     is a JWT bearer token (plain text) valid for up to 24 hours.
  2. GET data endpoints with ``Authorization: Bearer <token>``.

The personal API key is created at connect.garmin.com -> Personal API Key.
"""

from __future__ import annotations

import base64
import json
import os
import threading
import time
from datetime import date
from typing import Any

import requests

DEFAULT_BASE_URL = "https://personal.connectapi.garmin.com"
TOKEN_PATH = "/personalapitoken-service/personal-api/personal-api-key/token"
REFRESH_WINDOW_SECONDS = 60 * 60  # refresh the bearer token an hour before it expires


class GarminError(Exception):
    """Base error; the message is safe to show to the user."""


class GarminAuthError(GarminError):
    pass


class GarminRateLimitError(GarminError):
    pass


def _iso(value: str | date) -> str:
    return value.isoformat() if isinstance(value, date) else value


def _jwt_expiry(token: str) -> float:
    try:
        payload = token.split(".")[1]
        claims = json.loads(base64.urlsafe_b64decode(payload + "=" * (-len(payload) % 4)))
        return float(claims["exp"])
    except (IndexError, KeyError, TypeError, ValueError):
        # Not a JWT we can read: assume the documented 24h lifetime, minus margin.
        return time.time() + 23 * 3600


class PersonalApiClient:
    def __init__(
        self,
        api_key: str,
        *,
        base_url: str | None = None,
        timeout: float = 30.0,
        session: requests.Session | None = None,
    ) -> None:
        api_key = (api_key or "").strip()
        if not api_key:
            raise GarminAuthError("Enter your Garmin Connect Personal API key.")
        self._api_key = api_key
        self.base_url = (base_url or os.environ.get("GARMIN_PERSONAL_API_BASE_URL")
                         or DEFAULT_BASE_URL).rstrip("/")
        self.timeout = timeout
        self._session = session or requests.Session()
        self._token: str | None = None
        self._expires_at = 0.0
        self._lock = threading.Lock()

    def __repr__(self) -> str:  # never leak the key or token into logs
        return f"PersonalApiClient(base_url={self.base_url!r})"

    # ------------------------------------------------------------------ auth
    def authenticate(self, force: bool = False) -> None:
        """Exchange the API key for a bearer token (cached until near expiry)."""
        with self._lock:
            if not force and self._token and self._expires_at - time.time() > REFRESH_WINDOW_SECONDS:
                return
            try:
                resp = self._session.post(
                    self.base_url + TOKEN_PATH,
                    headers={"Accept": "*/*", "Authorization": f"ApiKey {self._api_key}"},
                    timeout=self.timeout,
                )
            except requests.RequestException as exc:
                raise GarminError(f"Could not reach Garmin Connect: {exc.__class__.__name__}") from exc
            if resp.status_code in (400, 401, 403, 404):
                raise GarminAuthError(
                    "Garmin rejected this API key. Check it is active at "
                    "connect.garmin.com → Personal API Key, or generate a new one."
                )
            if resp.status_code == 429:
                raise GarminRateLimitError("Garmin is rate limiting requests. Try again in a minute.")
            if not resp.ok:
                raise GarminError(f"Garmin token service returned HTTP {resp.status_code}.")
            token = resp.text.strip()
            if not token:
                raise GarminError("Garmin token service returned an empty token.")
            self._token = token
            self._expires_at = _jwt_expiry(token)

    # ------------------------------------------------------------------ http
    def get(self, path: str, params: dict[str, Any] | None = None) -> Any:
        self.authenticate()
        for attempt in (1, 2):
            try:
                resp = self._session.get(
                    self.base_url + path,
                    params=params,
                    headers={"Accept": "application/json", "Authorization": f"Bearer {self._token}"},
                    timeout=self.timeout,
                )
            except requests.RequestException as exc:
                raise GarminError(f"Could not reach Garmin Connect: {exc.__class__.__name__}") from exc
            if resp.status_code == 401 and attempt == 1:
                self.authenticate(force=True)  # token revoked/expired early: retry once
                continue
            break
        if resp.status_code == 401:
            raise GarminAuthError("Your Garmin session expired. Please sign in again.")
        if resp.status_code == 429:
            raise GarminRateLimitError("Garmin is rate limiting requests. Try again in a minute.")
        if not resp.ok:
            raise GarminError(f"Garmin returned HTTP {resp.status_code} for {path.split('?')[0]}.")
        if resp.status_code == 204 or not resp.content:
            return None
        return resp.json()

    # ------------------------------------------------------------- endpoints
    def daily_summaries(self, start: date, end: date) -> Any:
        return self.get("/usersummary-service/v2/dailysummaries",
                        {"startDate": _iso(start), "endDate": _iso(end)})

    def sleep_summaries(self, start: date, end: date) -> Any:
        return self.get("/sleep-service/sleep/dailySleepSummariesByDate",
                        {"startDate": _iso(start), "endDate": _iso(end)})

    def hrv_summaries(self, start: date, end: date) -> Any:
        return self.get(f"/hrv-service/hrv/daily/{_iso(start)}/{_iso(end)}")

    def body_battery(self, start: date, end: date) -> Any:
        return self.get("/wellness-service/wellness/bodyBattery/reports/daily",
                        {"startDate": _iso(start), "endDate": _iso(end)})

    def daily_heart_rate(self, day: date) -> Any:
        return self.get("/wellness-service/wellness/dailyHeartRate", {"date": _iso(day)})

    def vo2_max(self, start: date, end: date) -> Any:
        return self.get(f"/metrics-service/metrics/maxmet/daily/{_iso(start)}/{_iso(end)}")

    def fitness_age(self, day: date) -> Any:
        return self.get(f"/fitnessage-service/fitnessage/v2/{_iso(day)}")

    def weight(self, start: date, end: date) -> Any:
        return self.get(f"/weight-service/weight/range/{_iso(start)}/{_iso(end)}",
                        {"includeAll": "true"})

    def activities(self, limit: int = 10) -> Any:
        return self.get("/activitylist-service/activities/search/activities",
                        {"start": 0, "limit": limit})

    def search_activities(self, activity_type: str | None = None, start: int = 0, limit: int = 100) -> Any:
        params: dict[str, Any] = {"start": start, "limit": limit}
        if activity_type:
            params["activityType"] = activity_type
        return self.get("/activitylist-service/activities/search/activities", params)

    def profile_settings(self) -> Any:
        return self.get("/userprofile-service/userprofile/settings")
