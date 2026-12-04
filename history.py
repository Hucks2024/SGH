"""Five-year trajectory: monthly health and training values with a rolling trend.

Wellness endpoints only accept ranges of up to 28 days, so five years is ~66
chunks per endpoint. Garmin rate-limits bursts, so chunks are fetched one at a
time with a back-off. Training values come from the activity history that
records.py already reads, filtered by the same plausibility rules.
"""

from __future__ import annotations

import logging
import time
from collections import defaultdict
from datetime import date, datetime, timedelta, timezone
from typing import Any, Callable

from garmin_client import GarminAuthError, GarminRateLimitError
from garmin_service import _get, normalize_hrv, normalize_sleep, normalize_summary, normalize_vo2, normalize_weight
from records import fetch_all, plausible_power, plausible_ride, plausible_run

log = logging.getLogger(__name__)

YEARS = 5
CHUNK_DAYS = 28
ROLLING_MONTHS = 6       # trajectory line: trailing average over this many months
MIN_IN_WINDOW = 3        # ...drawn only where at least this many months have data
COMPARE_MONTHS = 6       # "then" = first 6 months with data, "now" = last 6
MIN_MONTHS = 3           # a measure needs this many months of data to be shown
MIN_DAYS_PER_MONTH = 5   # daily averages need this many days to count for the month

# key: (label, unit, kind, better, how monthly values combine)
METRICS: dict[str, tuple[str, str, str, str | None, str]] = {
    "rideDistance": ("Cycling distance", "km", "distance", "higher", "sum"),
    "rideHours": ("Cycling time", "h", "hours", "higher", "sum"),
    "power20": ("Best 20 min power", "W", "power", "higher", "max"),
    "vo2Cycling": ("VO2 max (cycling)", "", "number", "higher", "mean"),
    "runDistance": ("Running distance", "km", "distance", "higher", "sum"),
    "runPace": ("Average running pace", "/km", "pace", "lower", "ratio"),
    "vo2Running": ("VO2 max (running)", "", "number", "higher", "mean"),
    "restingHR": ("Resting heart rate", "bpm", "number", "lower", "mean"),
    "hrv": ("Overnight HRV", "ms", "number", "higher", "mean"),
    "sleepHours": ("Sleep", "h", "hours", None, "mean"),
    "sleepScore": ("Sleep score", "", "number", "higher", "mean"),
    "steps": ("Daily steps", "", "number", "higher", "mean"),
    "stress": ("Average stress", "", "number", "lower", "mean"),
    "weight": ("Weight", "kg", "weight", None, "mean"),
}


def _months(end: date, years: int) -> list[str]:
    y, m = end.year - years, end.month + 1
    if m > 12:
        y, m = y + 1, 1
    out = []
    while (y, m) <= (end.year, end.month):
        out.append(f"{y:04d}-{m:02d}")
        y, m = (y + 1, 1) if m == 12 else (y, m + 1)
    return out


def _chunks(start: date, end: date) -> list[tuple[date, date]]:
    out, s = [], start
    while s <= end:
        e = min(s + timedelta(days=CHUNK_DAYS - 1), end)
        out.append((s, e))
        s = e + timedelta(days=1)
    return out


def _call(fn: Callable[[], Any], label: str, errors: dict[str, str], sleep: Callable[[float], None]) -> Any:
    for attempt in range(6):
        try:
            return fn()
        except GarminRateLimitError:
            sleep(15 * (attempt + 1))
        except GarminAuthError:
            raise
        except Exception as exc:  # noqa: BLE001 - one bad chunk only leaves a gap
            errors[label] = str(exc)
            return None
    errors[label] = "Garmin kept rate limiting requests."
    return None


def fetch_wellness(client: Any, start: date, end: date, sleep: Callable[[float], None] = time.sleep) -> tuple[dict, dict]:
    """Daily values keyed by metric then ISO date."""
    daily: dict[str, dict[str, float]] = defaultdict(dict)
    errors: dict[str, str] = {}
    for s, e in _chunks(start, end):
        tag = s.isoformat()
        for r in _get(_call(lambda: client.daily_summaries(s, e), f"summaries {tag}", errors, sleep), "data", default=[]) or []:
            n = normalize_summary(r) if isinstance(r, dict) else None
            if not n or not n["date"]:
                continue
            for key, v in (("restingHR", n["restingHR"]), ("steps", n["steps"]), ("stress", n["stressAvg"])):
                if v:
                    daily[key][n["date"]] = v
        for r in _call(lambda: client.sleep_summaries(s, e), f"sleep {tag}", errors, sleep) or []:
            n = normalize_sleep(r) if isinstance(r, dict) else None
            if n and n["date"]:
                daily["sleepHours"][n["date"]] = n["totalSec"] / 3600
                if n["score"]:
                    daily["sleepScore"][n["date"]] = n["score"]
        for r in _get(_call(lambda: client.hrv_summaries(s, e), f"hrv {tag}", errors, sleep), "hrvSummaries", default=[]) or []:
            n = normalize_hrv(r)
            if n["date"] and n["lastNightAvg"]:
                daily["hrv"][n["date"]] = n["lastNightAvg"]
        vo2 = normalize_vo2(_call(lambda: client.vo2_max(s, e), f"vo2 {tag}", errors, sleep))
        for key, series in (("vo2Running", (vo2 or {}).get("series")), ("vo2Cycling", (vo2 or {}).get("cyclingSeries"))):
            for p in series or []:
                daily[key][p["date"]] = p["value"]
    w = normalize_weight(_call(lambda: client.weight(start, end), "weight", errors, sleep))
    for p in (w or {}).get("series") or []:
        daily["weight"][p["date"]] = p["kg"]
    # Gaps are expected (no watch worn, older devices); report them only if most chunks failed.
    failed = len(errors)
    summary = {"wellness": f"{failed} requests failed"} if failed > len(_chunks(start, end)) else {}
    return daily, summary


def _monthly_from_daily(daily: dict[str, dict[str, float]], months: list[str]) -> dict[str, list[float | None]]:
    out: dict[str, list[float | None]] = {}
    for key, by_day in daily.items():
        buckets: dict[str, list[float]] = defaultdict(list)
        for d, v in by_day.items():
            buckets[d[:7]].append(v)
        sparse = key in ("vo2Running", "vo2Cycling", "weight")  # occasional readings, not daily
        out[key] = [
            round(sum(b) / len(b), 2) if (b := buckets.get(m)) and (sparse or len(b) >= MIN_DAYS_PER_MONTH) else None
            for m in months
        ]
    return out


def _monthly_from_activities(runs: list[dict], rides: list[dict], months: list[str]) -> dict[str, list[float | None]]:
    idx = {m: i for i, m in enumerate(months)}
    n = len(months)
    ride_km, ride_h, p20 = [0.0] * n, [0.0] * n, [None] * n
    run_km, run_t, run_d = [0.0] * n, [0.0] * n, [0.0] * n
    for a in rides:
        i = idx.get(str(a.get("startTimeLocal") or "")[:7])
        if i is None or "e_bike" in str((a.get("activityType") or {}).get("typeKey") or ""):
            continue
        if plausible_ride(a):
            ride_km[i] += (a.get("distance") or 0) / 1000
            ride_h[i] += (a.get("duration") or 0) / 3600
        w = a.get("maxAvgPower_1200")
        if w and plausible_power(a):
            p20[i] = max(p20[i] or 0, w)
    for a in runs:
        i = idx.get(str(a.get("startTimeLocal") or "")[:7])
        if i is None or not plausible_run(a):
            continue
        d, t = a.get("distance") or 0, a.get("movingDuration") or a.get("duration") or 0
        run_km[i] += d / 1000
        if "treadmill" not in str((a.get("activityType") or {}).get("typeKey") or "") and d and t:
            run_d[i] += d
            run_t[i] += t
    any_ride = any(ride_km) or any(ride_h)
    any_run = any(run_km)
    first = lambda xs: next((i for i, x in enumerate(xs) if x), n)  # noqa: E731
    # Months before the first activity are "no data"; zero months after it are real zeros.
    r0, u0 = first(ride_km), first(run_km)
    return {
        "rideDistance": [round(v, 1) if i >= r0 else None for i, v in enumerate(ride_km)] if any_ride else [None] * n,
        "rideHours": [round(v, 1) if i >= r0 else None for i, v in enumerate(ride_h)] if any_ride else [None] * n,
        "power20": p20,
        "runDistance": [round(v, 1) if i >= u0 else None for i, v in enumerate(run_km)] if any_run else [None] * n,
        "runPace": [round(run_t[i] / run_d[i] * 1000, 1) if run_d[i] >= 3000 else None for i in range(n)],
    }


def _rolling(values: list[float | None]) -> list[float | None]:
    out = []
    for i in range(len(values)):
        window = [v for v in values[max(0, i - ROLLING_MONTHS + 1): i + 1] if v is not None]
        out.append(round(sum(window) / len(window), 2) if len(window) >= MIN_IN_WINDOW and values[i] is not None else None)
    return out


def _compare(values: list[float | None], months: list[str]) -> dict | None:
    have = [(m, v) for m, v in zip(months, values) if v is not None]
    if len(have) < MIN_MONTHS:
        return None
    k = min(COMPARE_MONTHS, len(have) // 2) or 1
    then, now = have[:k], have[-k:]
    avg = lambda xs: sum(v for _, v in xs) / len(xs)  # noqa: E731
    t, n_ = avg(then), avg(now)
    return {
        "then": round(t, 2), "thenFrom": then[0][0], "thenTo": then[-1][0],
        "now": round(n_, 2), "nowFrom": now[0][0], "nowTo": now[-1][0],
        "change": round(n_ - t, 2), "changePct": round((n_ - t) / t * 100, 1) if t else None,
        "months": len(have),
    }


def assemble(months: list[str], monthly: dict[str, list[float | None]], last_month_partial: bool = False) -> list[dict]:
    metrics = []
    for key, (label, unit, kind, better, combine) in METRICS.items():
        values = monthly.get(key) or [None] * len(months)
        # A month total for a month that isn't over yet would look like a collapse.
        basis = values[:-1] + [None] if last_month_partial and combine == "sum" else values
        cmp = _compare(basis, months)
        if not cmp:
            continue
        metrics.append({"key": key, "label": label, "unit": unit, "kind": kind, "better": better,
                        "combine": combine, "values": values, "trend": _rolling(basis), **cmp})
    return metrics


def build_history(client: Any, end: date, years: int = YEARS, *, runs: list[dict] | None = None,
                  rides: list[dict] | None = None, sleep: Callable[[float], None] = time.sleep) -> dict:
    months = _months(end, years)
    start = date.fromisoformat(months[0] + "-01")
    errors: dict[str, str] = {}
    cut = end.isoformat()
    try:
        runs = runs if runs is not None else fetch_all(client, "running")
        rides = rides if rides is not None else fetch_all(client, "cycling")
    except GarminAuthError:
        raise
    except Exception as exc:  # noqa: BLE001
        errors["activities"] = str(exc)
        runs, rides = runs or [], rides or []
    runs = [a for a in runs if str(a.get("startTimeLocal") or "")[:10] <= cut]
    rides = [a for a in rides if str(a.get("startTimeLocal") or "")[:10] <= cut]
    daily, werr = fetch_wellness(client, start, end, sleep)
    errors.update(werr)
    partial = (end + timedelta(days=1)).month == end.month  # `end` isn't the month's last day
    monthly = {**_monthly_from_daily(daily, months), **_monthly_from_activities(runs, rides, months)}
    return {
        "months": months,
        "endDate": cut,
        "lastMonthPartial": partial,
        "metrics": assemble(months, monthly, partial),
        "errors": errors,
        "fetchedAt": datetime.now(timezone.utc).isoformat(timespec="seconds"),
    }
