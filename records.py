"""Best running and cycling performances, computed from the full activity history.

The Personal API has no personal-records endpoint, but every activity summary
carries Garmin's best efforts within that activity (fastest 1 km / mile / 5 km
... splits for runs, best average power over 1 s ... 5 h for rides). Taking the
best of those across all activities gives all-time records.

Rules that keep the records honest:
  * Running pace records use outdoor runs only (treadmill distance is estimated).
  * Cycling distance / speed records use outdoor, non-e-bike rides; power
    records use every non-e-bike ride with a power meter (indoor included).
  * Activities whose numbers are physically impossible are dropped: faster
    than the world record, a whole run at ski or car speed, a "ride" of 16,000 km,
    or a power meter reporting 50,000 W. A rejected ride is ignored for every
    power duration, so one bad spike can't leak into the power curve.
  * Older runs have no split fields, so a run's average pace over its whole
    distance stands in for its best 5 km / 10 km / ... (flagged ``estimated``).
    It is never faster than the real best effort in that run, and it is only
    used for runs whose cadence confirms they were runs.
"""

from __future__ import annotations

import logging
from collections import defaultdict
from datetime import date, datetime, timezone
from typing import Any, Callable, Iterable

log = logging.getLogger(__name__)

PAGE_SIZE = 100
MAX_PAGES = 60  # 6,000 activities per sport

# (field, label, metres, world-record seconds: anything faster is a glitch)
RUN_SPLITS = [
    ("fastestSplit_1000", "1 km", 1000, 131),
    ("fastestSplit_1609", "1 mile", 1609.344, 223),
    ("fastestSplit_5000", "5 km", 5000, 755),
    ("fastestSplit_10000", "10 km", 10000, 1571),
    ("fastestSplit_21098", "Half marathon", 21097.5, 3451),
    ("fastestSplit_42195", "Marathon", 42195, 7235),
]
POWER_DURATIONS = [1, 2, 5, 10, 20, 30, 60, 120, 300, 600, 1200, 1800, 3600, 7200, 18000]
POWER_RECORDS = [(5, "5 s"), (60, "1 min"), (300, "5 min"), (1200, "20 min"), (3600, "1 hour")]
# Upper bounds a little above track/road world-class values. A ride with any
# value above its bound has a broken power stream and is ignored for power.
POWER_CEILING = {1: 2600, 2: 2500, 5: 2300, 10: 2000, 20: 1700, 30: 1500, 60: 1200, 120: 900,
                 300: 650, 600: 560, 1200: 520, 1800: 500, 3600: 480, 7200: 430, 18000: 380}
MAX_RIDE_SPEED_MS = 45 / 3.6       # whole-ride average; faster is a car, train or GPS glitch
MIN_RIDE_FOR_SPEED_M = 20_000      # average-speed record only for rides >= 20 km
MAX_RIDE_M = 1_000_000
MIN_RUN_CADENCE = 130
RUN_SPEED_MS = (1.0, 6.2)          # whole-run average: slower = watch left on, faster = not running


def _num(v: Any) -> float | None:
    if v is None or isinstance(v, bool):
        return None
    try:
        return float(v)
    except (TypeError, ValueError):
        return None


def _type(a: dict) -> str:
    return ((a.get("activityType") or {}).get("typeKey") or "").lower()


def _speed(a: dict) -> float | None:
    d, t = _num(a.get("distance")), _num(a.get("movingDuration")) or _num(a.get("duration"))
    return d / t if d and t else None


def plausible_run(a: dict) -> bool:
    d, v, climb = _num(a.get("distance")) or 0, _speed(a), _num(a.get("elevationGain")) or 0
    if not d or v is None or not RUN_SPEED_MS[0] <= v <= RUN_SPEED_MS[1]:
        return False
    if d > 45_000 and v > 3.6:          # ultra distance at sub-4:40/km: a mislabelled ride
        return False
    if climb / d > 0.06 and v > 2.5:    # 60 m/km of climbing at 6:40/km: skiing
        return False
    cadence = _num(a.get("averageRunningCadenceInStepsPerMinute"))
    if cadence is not None and cadence < MIN_RUN_CADENCE:  # running is 150+ spm; this was a ride
        return False
    max_speed = _num(a.get("maxSpeed"))
    return not (max_speed and max_speed > 12.5)  # faster than Usain Bolt


def plausible_ride(a: dict) -> bool:
    d, v = _num(a.get("distance")) or 0, _speed(a)
    if d > MAX_RIDE_M or (v is not None and v > 20):
        return False
    avg = _num(a.get("averageSpeed"))
    return not (d and v and avg and abs(avg - v) > max(2.0, 0.5 * v))


def plausible_power(a: dict) -> bool:
    vals = [(sec, _num(a.get(f"maxAvgPower_{sec}"))) for sec in POWER_DURATIONS]
    return any(w for _, w in vals) and all(w is None or w <= POWER_CEILING[sec] for sec, w in vals)


def fetch_all(client: Any, activity_type: str, max_pages: int = MAX_PAGES) -> list[dict]:
    out: list[dict] = []
    for page in range(max_pages):
        rows = client.search_activities(activity_type=activity_type, start=page * PAGE_SIZE, limit=PAGE_SIZE) or []
        out.extend(r for r in rows if isinstance(r, dict))
        if len(rows) < PAGE_SIZE:
            break
    return out


def _ref(a: dict) -> dict:
    return {
        "activityId": a.get("activityId"),
        "activityName": a.get("activityName") or "Activity",
        "date": str(a.get("startTimeLocal") or "")[:10] or None,
        "type": _type(a),
    }


def _best(acts: Iterable[dict], value: Callable[[dict], float | None], *, lowest: bool) -> tuple[float, dict] | None:
    best = None
    for a in acts:
        v = value(a)
        if v is None:
            continue
        if best is None or (v < best[0] if lowest else v > best[0]):
            best = (v, a)
    return best


def _record(key: str, label: str, kind: str, found: tuple[float, dict] | None, **extra) -> dict | None:
    if not found:
        return None
    v, a = found
    return {"key": key, "label": label, "kind": kind, "value": round(v, 2), **_ref(a), **extra}


def _year(a: dict) -> str | None:
    s = str(a.get("startTimeLocal") or "")
    return s[:4] if len(s) >= 4 and s[:4].isdigit() else None


def running_records(acts: list[dict]) -> dict:
    valid = [a for a in acts if plausible_run(a)]
    outdoor = [a for a in valid if "treadmill" not in _type(a) and "virtual" not in _type(a)]

    def split(field: str, wr: float, metres: float) -> Callable[[dict], float | None]:
        def f(a: dict) -> float | None:
            v = _num(a.get(field))
            if not v and _num(a.get("averageRunningCadenceInStepsPerMinute")):  # estimate only verified runs
                d, t = _num(a.get("distance")), _num(a.get("movingDuration")) or _num(a.get("duration"))
                v = t * metres / d if d and t and d >= metres else None
            return v if v and v >= wr else None
        return f

    records = []
    for field, label, metres, wr in RUN_SPLITS:
        found = _best(outdoor, split(field, wr, metres), lowest=True)
        r = _record(field, f"Fastest {label}", "time", found, metres=metres,
                    estimated=bool(found and not _num(found[1].get(field))))
        if r:
            records.append(r)
    for key, label, kind, fn in [
        ("longest", "Longest run", "distance", lambda a: _num(a.get("distance"))),
        ("longestTime", "Longest run (time)", "duration", lambda a: _num(a.get("duration"))),
        ("mostClimb", "Most climbing in a run", "elevation", lambda a: _num(a.get("elevationGain"))),
    ]:
        r = _record(key, label, kind, _best(outdoor, fn, lowest=False))
        if r:
            records.append(r)

    # Fastest 5 km in each year, and per-year totals.
    best5k_by_year: dict[str, tuple[float, dict]] = {}
    f5 = split("fastestSplit_5000", 755, 5000)
    for a in outdoor:
        y, v = _year(a), f5(a)
        if y and v and (y not in best5k_by_year or v < best5k_by_year[y][0]):
            best5k_by_year[y] = (v, a)
    top5k = sorted(((f5(a), a) for a in outdoor if f5(a)), key=lambda t: t[0])[:10]

    return {
        "records": records,
        "totals": _totals(valid),
        "byYear": _by_year(valid, extra={y: {"best5kSec": round(v, 1)} for y, (v, _) in best5k_by_year.items()}),
        "top": [{"rank": i + 1, "seconds": round(v, 1), "distanceM": _num(a.get("distance")), **_ref(a)}
                for i, (v, a) in enumerate(top5k)],
        "topLabel": "Fastest 5 km efforts",
    }


def cycling_records(acts: list[dict]) -> dict:
    rides = [a for a in acts if "e_bike" not in _type(a)]
    valid = [a for a in rides if plausible_ride(a)]
    outdoor = [a for a in rides if not any(k in _type(a) for k in ("indoor", "virtual", "trainer")) and plausible_ride(a)]
    powered = [a for a in rides if plausible_power(a)]

    def avg_speed(a: dict) -> float | None:
        d, v = _num(a.get("distance")), _num(a.get("averageSpeed"))
        return v if d and v and d >= MIN_RIDE_FOR_SPEED_M and v <= MAX_RIDE_SPEED_MS else None

    def power(sec: int) -> Callable[[dict], float | None]:
        def f(a: dict) -> float | None:
            v = _num(a.get(f"maxAvgPower_{sec}"))
            return v if v and v > 0 else None
        return f

    def split40(a: dict) -> float | None:
        v = _num(a.get("fastestSplit_40000"))
        return v if v and 40_000 / v <= MAX_RIDE_SPEED_MS else None

    records = []
    for key, label, kind, pool, fn, lowest in [
        ("longest", "Longest ride", "distance", outdoor, lambda a: _num(a.get("distance")), False),
        ("longestTime", "Longest ride (time)", "duration", outdoor, lambda a: _num(a.get("duration")), False),
        ("mostClimb", "Most climbing in a ride", "elevation", outdoor, lambda a: _num(a.get("elevationGain")), False),
        ("fastest40k", "Fastest 40 km", "time", outdoor, split40, True),
        ("fastestAvg", "Fastest average speed (20 km+)", "speed", outdoor, avg_speed, False),
    ]:
        r = _record(key, label, kind, _best(pool, fn, lowest=lowest))
        if r:
            records.append(r)
    for sec, label in POWER_RECORDS:
        r = _record(f"power{sec}", f"Best {label} power", "power", _best(powered, power(sec), lowest=False))
        if r:
            records.append(r)
    # Garmin's auto-detected FTP can't exceed 20-minute power on the same ride.
    def ftp(a: dict) -> float | None:
        v, p20 = _num(a.get("maxFtp")), _num(a.get("maxAvgPower_1200"))
        return v if v and p20 and v <= p20 * 1.05 else None
    r = _record("ftp", "Highest FTP", "power", _best(powered, ftp, lowest=False))
    if r:
        records.append(r)

    curve = []
    for sec in POWER_DURATIONS[2:]:  # 1-2 s peaks are mostly sensor noise
        found = _best(powered, power(sec), lowest=False)
        if found:
            curve.append({"seconds": sec, "watts": round(found[0]), **_ref(found[1])})

    longest = sorted((a for a in outdoor if _num(a.get("distance"))), key=lambda a: -_num(a["distance"]))[:10]
    return {
        "records": records,
        "totals": _totals(valid),
        "byYear": _by_year(valid),
        "powerCurve": curve,
        "top": [{"rank": i + 1, "distanceM": _num(a.get("distance")), "seconds": _num(a.get("duration")),
                 "elevationGain": _num(a.get("elevationGain")), **_ref(a)} for i, a in enumerate(longest)],
        "topLabel": "Longest rides",
    }


def _totals(acts: list[dict]) -> dict:
    years = sorted(y for y in (_year(a) for a in acts) if y)
    return {
        "count": len(acts),
        "distanceM": round(sum(_num(a.get("distance")) or 0 for a in acts)),
        "seconds": round(sum(_num(a.get("duration")) or 0 for a in acts)),
        "elevationGain": round(sum(_num(a.get("elevationGain")) or 0 for a in acts)),
        "since": years[0] if years else None,
    }


def _by_year(acts: list[dict], extra: dict | None = None) -> list[dict]:
    agg: dict[str, dict] = defaultdict(lambda: {"count": 0, "distanceM": 0.0})
    for a in acts:
        y = _year(a)
        if y:
            agg[y]["count"] += 1
            agg[y]["distanceM"] += _num(a.get("distance")) or 0
    rows = []
    for y in sorted(agg):
        rows.append({"year": y, "count": agg[y]["count"], "distanceM": round(agg[y]["distanceM"]),
                     **((extra or {}).get(y, {}))})
    return rows


def build_records(client: Any, end: date | None = None, activities: dict[str, list[dict]] | None = None) -> dict:
    """All-time records. With `end`, activities after that day are left out.

    `activities` ({"running": [...], "cycling": [...]}) skips fetching them again.
    """
    errors: dict[str, str] = {}
    result: dict[str, Any] = {}
    for sport, builder in (("running", running_records), ("cycling", cycling_records)):
        try:
            acts = (activities or {}).get(sport)
            if acts is None:
                acts = fetch_all(client, sport)
            if end:
                acts = [a for a in acts if str(a.get("startTimeLocal") or "")[:10] <= end.isoformat()]
            result[sport] = builder(acts)
        except Exception as exc:  # noqa: BLE001 - one sport failing shouldn't hide the other
            log.warning("Records for %s failed: %s", sport, exc)
            errors[sport] = str(exc)
            result[sport] = None
    result["errors"] = errors
    result["fetchedAt"] = datetime.now(timezone.utc).isoformat(timespec="seconds")
    return result
