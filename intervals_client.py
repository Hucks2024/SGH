"""COROS data by way of Intervals.icu, in the same shapes the Garmin client returns.

COROS has no personal API, but it syncs to a free Intervals.icu account, which does
(basic auth, user "API_KEY", athlete 0 = the key's owner). `MergedClient` wraps the
Garmin client: Garmin stays the source for history, and from `since` on, days and
sessions Garmin doesn't have are filled in from Intervals.icu. Everything downstream
(health cards, calendar, monthly view, heat map) works unchanged.
"""

from __future__ import annotations

import time
from datetime import date, datetime
from typing import Any

import requests

from calendar_data import category_of

BASE_URL = "https://intervals.icu/api/v1"
DEFAULT_SINCE = "2026-12-25"  # first day with the COROS watch

# Intervals.icu (Strava-style) type -> Garmin typeKey
TYPES = {
    "Run": "running", "TrailRun": "trail_running", "VirtualRun": "virtual_run",
    "Ride": "cycling", "GravelRide": "gravel_cycling", "MountainBikeRide": "mountain_biking",
    "VirtualRide": "virtual_ride", "EBikeRide": "e_bike_fitness", "EMountainBikeRide": "e_bike_mountain",
    "Cyclocross": "cyclocross", "TrackRide": "cycling",
    "Walk": "walking", "Hike": "hiking", "Swim": "lap_swimming", "OpenWaterSwim": "open_water_swimming",
    "WeightTraining": "strength_training", "Crossfit": "strength_training", "RockClimbing": "rock_climbing",
    "Yoga": "yoga", "Pilates": "pilates",
}


class IntervalsError(Exception):
    """The message is safe to print (no key, no response body)."""


class IntervalsClient:
    def __init__(self, api_key: str, *, session: Any = None, sleep: Any = time.sleep) -> None:
        self._auth = ("API_KEY", api_key.strip())
        self._session = session or requests.Session()
        self._sleep = sleep

    def __repr__(self) -> str:
        return "IntervalsClient()"

    def get(self, path: str, params: dict | None = None) -> Any:
        problem = ""
        for attempt in range(3):
            if attempt:
                self._sleep(10 * attempt)
            try:
                resp = self._session.get(BASE_URL + path, params=params, auth=self._auth, timeout=30)
            except requests.RequestException as exc:
                problem = f"Could not reach Intervals.icu: {exc.__class__.__name__}"
                continue
            if resp.status_code in (401, 403):
                raise IntervalsError("Intervals.icu rejected the API key (check the INTERVALS_API_KEY secret).")
            if resp.status_code == 429 or resp.status_code >= 500:
                problem = f"Intervals.icu returned HTTP {resp.status_code}."
                continue
            if not resp.ok:
                raise IntervalsError(f"Intervals.icu returned HTTP {resp.status_code}.")
            return resp.json()
        raise IntervalsError(problem)

    def activities(self, start: date, end: date) -> list[dict]:
        rows = self.get("/athlete/0/activities", {"oldest": start.isoformat(), "newest": f"{end.isoformat()}T23:59:59"})
        return [a for a in (to_garmin_activity(r) for r in rows or [] if isinstance(r, dict)) if a]

    def wellness(self, start: date, end: date) -> list[dict]:
        rows = self.get("/athlete/0/wellness", {"oldest": start.isoformat(), "newest": end.isoformat()})
        return [r for r in rows or [] if isinstance(r, dict) and r.get("id")]

    def track(self, activity_id: str) -> list[dict]:
        """GPS points as Garmin polyline entries (latitudes in `data`, longitudes in `data2`)."""
        for s in self.get(f"/activity/{activity_id}/streams.json", {"types": "latlng"}) or []:
            if s.get("type") == "latlng":
                return [{"lat": a, "lon": b} for a, b in zip(s.get("data") or [], s.get("data2") or [])]
        return []


def to_garmin_activity(r: dict) -> dict | None:
    start = str(r.get("start_date_local") or "")
    if not r.get("id") or len(start) < 19 or not r.get("type"):  # e.g. stubs the API won't share
        return None
    type_key = TYPES.get(r["type"], str(r["type"]).lower())
    if r.get("trainer") and type_key == "cycling":
        type_key = "indoor_cycling"
    cadence = r.get("average_cadence")
    out = {
        "activityId": str(r["id"]),
        "activityName": r.get("name") or "Activity",
        "activityType": {"typeKey": type_key},
        "startTimeLocal": start[:19].replace("T", " "),
        "distance": r.get("distance"),
        "duration": r.get("moving_time") or r.get("elapsed_time"),
        "movingDuration": r.get("moving_time"),
        "elapsedDuration": r.get("elapsed_time"),
        "averageSpeed": r.get("average_speed"),
        "elevationGain": r.get("total_elevation_gain"),
        "averageHR": r.get("average_heartrate"),
        "maxHR": r.get("max_heartrate"),
        "calories": r.get("calories"),
        "activityTrainingLoad": r.get("icu_training_load"),
        "hasTrack": "latlng" in (r.get("stream_types") or []),
    }
    if cadence and category_of(type_key) == "running":  # steps of one leg -> steps per minute
        out["averageRunningCadenceInStepsPerMinute"] = cadence * 2 if cadence < 120 else cadence
    return out


def _span(a: dict) -> tuple[float, float]:
    t = datetime.fromisoformat(str(a.get("startTimeLocal"))[:19]).timestamp()
    return t, t + float(a.get("elapsedDuration") or a.get("duration") or 0)


def same_session(a: dict, b: dict) -> bool:
    """Same sport, overlapping for more than half of the shorter one: one session, two watches."""
    if _category(a) != _category(b):
        return False
    try:
        (s1, e1), (s2, e2) = _span(a), _span(b)
    except ValueError:
        return False
    return min(e1, e2) - max(s1, s2) > 0.5 * min(e1 - s1, e2 - s2)


def _category(a: dict) -> str:
    return category_of((a.get("activityType") or {}).get("typeKey"))


class MergedClient:
    """Garmin client with COROS sessions and days added. Garmin wins where both have data."""

    def __init__(self, garmin: Any, intervals: Any, since: date, end: date) -> None:
        self._garmin, self._intervals = garmin, intervals
        self.extra = intervals.activities(since, end) if since <= end else []
        self.days = {str(r["id"])[:10]: r for r in (intervals.wellness(since, end) if since <= end else [])}
        self._ids = {a["activityId"] for a in self.extra}

    def __getattr__(self, name: str) -> Any:  # everything else is Garmin's
        return getattr(self._garmin, name)

    # ------------------------------------------------------------- activities
    def _with_extra(self, rows: Any, category: str | None = None) -> list[dict]:
        rows = [r for r in rows or [] if isinstance(r, dict)]
        extra = [a for a in self.extra if category in (None, _category(a))
                 and not any(same_session(a, r) for r in rows)]
        return sorted(rows + extra, key=lambda a: str(a.get("startTimeLocal") or ""), reverse=True)

    def activities(self, limit: int = 10) -> list[dict]:
        return self._with_extra(self._garmin.activities(limit))[:limit]

    def search_activities(self, activity_type: str | None = None, start: int = 0, limit: int = 100) -> Any:
        rows = self._garmin.search_activities(activity_type=activity_type, start=start, limit=limit)
        return self._with_extra(rows, activity_type) if start == 0 else rows  # newest page only

    def get(self, path: str, params: dict | None = None) -> Any:
        parts = path.split("/")
        if parts[-1] == "details" and parts[-2] in self._ids:
            return {"geoPolylineDTO": {"polyline": self._intervals.track(parts[-2])}}
        return self._garmin.get(path, params)

    # --------------------------------------------------------------- wellness
    def _missing(self, start: date, end: date, have: set, *fields: str) -> list[tuple[str, dict]]:
        return [(d, r) for d, r in sorted(self.days.items())
                if start.isoformat() <= d <= end.isoformat() and d not in have and any(r.get(f) for f in fields)]

    def daily_summaries(self, start: date, end: date) -> dict:
        rows = [r for r in (self._garmin.daily_summaries(start, end) or {}).get("data") or [] if isinstance(r, dict)]
        have = {str(r.get("calendarDate"))[:10] for r in rows if (r.get("heartRate") or {}).get("restingValue")}
        new = self._missing(start, end, have, "restingHR", "steps", "stress")
        replaced = {d for d, _ in new}
        rows = [r for r in rows if str(r.get("calendarDate"))[:10] not in replaced]
        rows += [{"calendarDate": d, "includesWellnessData": True,
                  "heartRate": {"restingValue": r.get("restingHR"), "minValue": r.get("minHR"), "maxValue": r.get("maxHR")},
                  "stress": {"avgLevel": r.get("stress")},
                  "movement": {"steps": {"value": r.get("steps")}},
                  "pulseOx": {"avgValue": r.get("spO2")}} for d, r in new]
        return {"data": rows}

    def sleep_summaries(self, start: date, end: date) -> list[dict]:
        rows = [r for r in self._garmin.sleep_summaries(start, end) or [] if isinstance(r, dict)]
        have = {str(r.get("calendarDate"))[:10] for r in rows if r.get("sleepTimeSeconds")}
        return rows + [{"calendarDate": d, "sleepTimeSeconds": r["sleepSecs"],
                        "deepSleepSeconds": r.get("deepSecs"), "lightSleepSeconds": r.get("lightSecs"),
                        "remSleepSeconds": r.get("remSecs"), "awakeSleepSeconds": r.get("awakeSecs"),
                        "sleepScores": {"overall": {"value": r.get("sleepScore")}}}
                       for d, r in self._missing(start, end, have, "sleepSecs")]

    def hrv_summaries(self, start: date, end: date) -> dict:
        rows = [r for r in (self._garmin.hrv_summaries(start, end) or {}).get("hrvSummaries") or [] if isinstance(r, dict)]
        have = {str(r.get("calendarDate"))[:10] for r in rows if r.get("lastNightAvg")}
        # No status or baseline: COROS measures on its own scale, so Garmin's range doesn't apply.
        return {"hrvSummaries": rows + [{"calendarDate": d, "lastNightAvg": r["hrv"]}
                                        for d, r in self._missing(start, end, have, "hrv")]}
