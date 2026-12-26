"""COROS summaries kept in coros/coros.json (days and sessions, never GPS).

A scheduled task reads the watch data through the COROS connector and pipes it in:

    python coros_data.py < update.json     # merge into coros/coros.json

    {"days": {"2026-12-26": {"restingHR": 41, "sleepMin": 517, ...}},
     "activities": [{"id": "4827...", "sport": 100, "start": 1798277220, "end": 1798286252,
                     "sec": 7553, "km": 21.38, "climb": 482, "hr": 162, "kcal": 1318, "load": 367}]}

Only the fields listed here are accepted, because the file is public. `CorosFile` serves it
to `MergedClient`, which fills the gaps after Garmin's last day.
"""

from __future__ import annotations

import json
import sys
from datetime import date, datetime
from pathlib import Path
from typing import Any
from zoneinfo import ZoneInfo

FILE = Path(__file__).resolve().parent / "coros" / "coros.json"
TZ = ZoneInfo("Europe/London")

DAY_FIELDS = {  # field: (lowest, highest) believable value
    "restingHR": (25, 120), "minHR": (25, 150), "maxHR": (40, 230), "steps": (1, 150_000), "hrv": (5, 300),
    "stress": (1, 100), "sleepMin": (30, 1200), "deepMin": (0, 600), "lightMin": (0, 900), "remMin": (0, 600),
    "awakeMin": (0, 600), "sleepScore": (1, 100),
}
ACT_FIELDS = {
    "sport": (100, 99999), "start": (1.7e9, 4e9), "end": (1.7e9, 4e9), "sec": (30, 200_000), "km": (0.01, 1000),
    "climb": (0, 15_000), "hr": (30, 230), "kcal": (0, 20_000), "load": (0, 3000),
}
REQUIRED = ("sport", "start", "end", "sec")

# COROS sport code -> (name on the calendar, Garmin typeKey)
SPORTS = {
    100: ("Run", "running"), 101: ("Treadmill run", "treadmill_running"), 102: ("Trail run", "trail_running"),
    103: ("Track run", "track_running"), 104: ("Hike", "hiking"), 105: ("Mountain climb", "hiking"),
    200: ("Ride", "cycling"), 201: ("Indoor ride", "indoor_cycling"), 202: ("E-bike ride", "e_bike_fitness"),
    203: ("Gravel ride", "gravel_cycling"), 204: ("Mountain bike ride", "mountain_biking"),
    205: ("E-bike ride", "e_bike_mountain"), 299: ("Ride", "cycling"),
    300: ("Pool swim", "lap_swimming"), 301: ("Open water swim", "open_water_swimming"),
    400: ("Gym cardio", "indoor_cardio"), 402: ("Strength", "strength_training"),
    800: ("Climbing", "rock_climbing"), 801: ("Bouldering", "bouldering"), 802: ("Climbing", "rock_climbing"),
    900: ("Walk", "walking"), 904: ("Yoga", "yoga"), 905: ("Pilates", "pilates"),
}


def _clean(raw: Any, fields: dict, where: str) -> dict:
    if not isinstance(raw, dict):
        raise ValueError(f"{where}: expected an object")
    out = {}
    for k, v in raw.items():
        if k not in fields:
            raise ValueError(f"{where}: unknown field {k!r}")
        if v is None:
            continue
        lo, hi = fields[k]
        if isinstance(v, bool) or not isinstance(v, (int, float)) or not lo <= v <= hi:
            raise ValueError(f"{where}: {k}={v!r} is not between {lo} and {hi}")
        out[k] = v
    return out


def merge(store: dict, update: dict) -> dict:
    """New values win; fields and sessions not mentioned stay. Raises ValueError on anything odd."""
    if set(update) - {"days", "activities"}:
        raise ValueError(f"unknown keys: {sorted(set(update) - {'days', 'activities'})}")
    days = {d: dict(v) for d, v in (store.get("days") or {}).items()}
    acts = {a["id"]: a for a in store.get("activities") or []}
    for d, raw in (update.get("days") or {}).items():
        if date.fromisoformat(d).isoformat() != d:
            raise ValueError(f"bad date {d!r}")
        days[d] = {**days.get(d, {}), **_clean(raw, DAY_FIELDS, d)}
    for raw in update.get("activities") or []:
        aid = str((raw or {}).get("id") or "")
        if not aid.isdigit():
            raise ValueError(f"bad activity id {aid!r}")
        a = _clean({k: v for k, v in raw.items() if k != "id"}, ACT_FIELDS, f"activity {aid}")
        if any(k not in a for k in REQUIRED) or a["end"] <= a["start"]:
            raise ValueError(f"activity {aid}: needs {', '.join(REQUIRED)}, with end after start")
        acts[aid] = {"id": aid, **a}
    return {"days": {d: v for d, v in sorted(days.items()) if v},
            "activities": sorted(acts.values(), key=lambda a: a["start"])}


def load(path: Path = FILE) -> dict:
    return json.loads(path.read_text(encoding="utf-8")) if path.exists() else {"days": {}, "activities": []}


class CorosFile:
    """Same interface as IntervalsClient, reading the committed file."""

    def __init__(self, path: Path = FILE) -> None:
        self._data = load(path)

    def activities(self, start: date, end: date) -> list[dict]:
        out = []
        for a in self._data["activities"]:
            local = datetime.fromtimestamp(a["start"], TZ)
            if not start <= local.date() <= end:
                continue
            name, type_key = SPORTS.get(a["sport"], ("Activity", "other"))
            km = a.get("km")
            out.append({
                "activityId": f"coros-{a['id']}", "activityName": name, "activityType": {"typeKey": type_key},
                "startTimeLocal": local.strftime("%Y-%m-%d %H:%M:%S"),
                "distance": km * 1000 if km else None, "duration": a["sec"], "movingDuration": a["sec"],
                "elapsedDuration": a["end"] - a["start"], "averageSpeed": km * 1000 / a["sec"] if km else None,
                "elevationGain": a.get("climb"), "averageHR": a.get("hr"), "calories": a.get("kcal"),
                "activityTrainingLoad": a.get("load"),
            })
        return out

    def wellness(self, start: date, end: date) -> list[dict]:
        sec = lambda v, k: v[k] * 60 if v.get(k) is not None else None  # noqa: E731
        return [{"id": d, **{k: v.get(k) for k in ("restingHR", "minHR", "maxHR", "steps", "hrv", "stress", "sleepScore")},
                 "sleepSecs": sec(v, "sleepMin"), "deepSecs": sec(v, "deepMin"), "lightSecs": sec(v, "lightMin"),
                 "remSecs": sec(v, "remMin"), "awakeSecs": sec(v, "awakeMin")}
                for d, v in self._data["days"].items() if start.isoformat() <= d <= end.isoformat()]

    def track(self, activity_id: str) -> list[dict]:
        return []  # GPS is never stored


def main() -> int:
    before = load()
    try:
        after = merge(before, json.load(sys.stdin))
    except (ValueError, TypeError, AttributeError) as exc:
        print(f"Not saved. {exc}", file=sys.stderr)
        return 1
    if after == before:
        print("No change.")
        return 0
    FILE.parent.mkdir(exist_ok=True)
    FILE.write_text(json.dumps(after, indent=1) + "\n", encoding="utf-8")
    print(f"Saved: {len(after['days'])} days, {len(after['activities'])} sessions.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
