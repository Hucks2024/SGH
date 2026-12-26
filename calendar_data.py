"""Recent activities in a compact shape for the Shux Calendar.

The calendar ticks off planned sessions when a matching Garmin activity exists
on the same day. It needs every sport (walks, swims, strength), not just the
running and cycling the records tabs use, so it reads the recent all-sport
activity feed and boils each one down to what the calendar matches on.
"""

from __future__ import annotations

import logging
import time
from datetime import date, datetime, timezone
from typing import Any

from garmin_client import GarminRateLimitError

log = logging.getLogger(__name__)

RECENT_LIMIT = 400  # ~a year or more of sessions, plenty for a training calendar
PAGE = 100          # the activity feed rejects large limits (HTTP 500); page it like records.py

# Canonical sport -> the Garmin typeKeys that belong to it. The canonical names
# match the sports the calendar UI plans against.
_CATEGORY = {
    "running": ("running", "treadmill_running", "trail_running", "track_running", "virtual_run", "ultra_run"),
    "cycling": ("cycling", "road_biking", "mountain_biking", "gravel_cycling", "indoor_cycling",
                "virtual_ride", "e_bike_fitness", "e_bike_mountain", "cyclocross"),
    "swimming": ("lap_swimming", "open_water_swimming", "swimming"),
    "walking": ("walking", "hiking", "casual_walking", "speed_walking"),
    "strength": ("strength_training", "indoor_cardio", "mobility", "bouldering", "rock_climbing"),
    "yoga": ("yoga", "pilates", "breathwork"),
}


def category_of(type_key: str | None) -> str:
    t = (type_key or "").lower()
    for cat, keys in _CATEGORY.items():
        if t in keys:
            return cat
    for cat, keys in _CATEGORY.items():  # loose prefix match for new sub-types
        if any(t.startswith(k.split("_")[0]) for k in keys):
            return cat
    return "other"


def normalize_for_calendar(activities: Any) -> list[dict]:
    out: list[dict] = []
    for a in activities or []:
        if not isinstance(a, dict):
            continue
        day = str(a.get("startTimeLocal") or "")[:10]
        if not day:
            continue
        out.append({
            "id": a.get("activityId"),
            "date": day,
            "name": a.get("activityName") or "Activity",
            "type": (a.get("activityType") or {}).get("typeKey"),
            "category": category_of((a.get("activityType") or {}).get("typeKey")),
            "distanceM": round(a.get("distance") or 0) or None,
            "durationSec": round(a.get("duration") or 0) or None,
            "elevationGain": round(a.get("elevationGain") or 0) or None,
            "avgHR": a.get("averageHR"),
            "load": a.get("activityTrainingLoad"),
            "aerobicTE": a.get("aerobicTrainingEffect"),
            "calories": a.get("calories"),
        })
    out.sort(key=lambda a: a["date"], reverse=True)
    return out


def _fetch_page(client: Any, start: int, count: int, sleep: Any = time.sleep) -> list:
    # Prefer the generic search feed (all sports); fall back to activities(limit).
    # The combined build can be rate limited by this point, so wait and retry.
    for attempt in range(5):
        try:
            if hasattr(client, "search_activities"):
                return client.search_activities(activity_type=None, start=start, limit=count) or []
            return client.activities(count) or []
        except GarminRateLimitError:
            if attempt == 4:
                raise
            sleep(15 * (attempt + 1))
    return []


def build_calendar(client: Any, end: date | None = None, limit: int = RECENT_LIMIT) -> dict:
    """Recent activities for the calendar. With `end`, days after it are dropped."""
    errors: dict[str, str] = {}
    raw: list[dict] = []
    try:
        for start in range(0, limit, PAGE):
            page = _fetch_page(client, start, min(PAGE, limit - start))
            raw.extend(r for r in page if isinstance(r, dict))
            if len(page) < PAGE:
                break
    except Exception as exc:  # noqa: BLE001 - the calendar still works with planned-only data
        log.warning("Calendar activities failed: %s", exc)
        if not raw:
            errors["activities"] = str(exc)
    acts = normalize_for_calendar(raw)
    if end:
        cut = end.isoformat()
        acts = [a for a in acts if a["date"] <= cut]
    return {
        "activities": acts,
        "endDate": end.isoformat() if end else None,
        "errors": errors,
        "fetchedAt": datetime.now(timezone.utc).isoformat(timespec="seconds"),
    }


def manual_activities(path: Any) -> list[dict]:
    """Hand-entered sessions Garmin never saw (studio classes), in the calendar's shape."""
    import json
    from pathlib import Path
    try:
        raw = json.loads(Path(path).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return []
    out: list[dict] = []
    for i, a in enumerate(raw.get("activities") or []):
        day = str(a.get("date") or "")
        if len(day) != 10:
            continue
        sport = a.get("sport") or "other"
        name = a.get("name") or "Activity"
        if a.get("place"):
            name = f"{name} ({a['place']})"
        out.append({
            "id": f"manual-{day}-{i}", "date": day, "name": name, "type": sport,
            "category": sport if sport in _CATEGORY else category_of(sport),
            "distanceM": round(a["km"] * 1000) if a.get("km") else None,
            "durationSec": int(a["min"] * 60) if a.get("min") else None,
            "elevationGain": a.get("climb"), "avgHR": a.get("hr"), "load": None, "aerobicTE": None, "calories": None,
            "manual": True,
            **({"replaces": True} if a.get("replaces") else {}),
        })
    return out


def merge_manual(payload: dict, path: Any) -> dict:
    """Add the manual sessions to a calendar payload (respecting its endDate)."""
    extra = manual_activities(path)
    end = payload.get("endDate")
    if end:
        extra = [a for a in extra if a["date"] <= end]
    acts = list(payload.get("activities") or [])
    for m in extra:  # a correction stands in for the watch's own (incomplete) recording
        if m.pop("replaces", False):
            same = [a for a in acts if a["date"] == m["date"] and a["category"] == m["category"]
                    and (a.get("distanceM") or 0) <= (m["distanceM"] or 0)]
            if same:
                old = max(same, key=lambda a: a.get("distanceM") or 0)
                acts.remove(old)
                m.update({k: v for k, v in old.items() if k in m and m[k] is None})  # keep load, calories...
    acts += extra
    acts.sort(key=lambda a: a["date"], reverse=True)
    payload["activities"] = acts
    return payload
