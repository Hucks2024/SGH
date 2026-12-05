"""Turn Garmin Personal API responses into one compact dashboard payload.

Each endpoint is fetched independently, so one failing metric (e.g. no weigh-ins,
an unsupported sensor on your watch) only blanks its own card.
"""

from __future__ import annotations

import logging
from concurrent.futures import ThreadPoolExecutor
from datetime import date, datetime, timedelta, timezone
from typing import Any, Callable

from garmin_client import GarminAuthError

log = logging.getLogger(__name__)

MAX_TREND_DAYS = 28  # Garmin's range endpoints accept up to 28 days per call


# --------------------------------------------------------------------------- helpers

def _get(obj: Any, *path: Any, default: Any = None) -> Any:
    cur = obj
    for key in path:
        try:
            cur = cur[key]
        except (KeyError, IndexError, TypeError):
            return default
        if cur is None:
            return default
    return cur


def _num(v: Any) -> float | None:
    if v is None or isinstance(v, bool):
        return None
    try:
        return float(v)
    except (TypeError, ValueError):
        return None


def _int(v: Any) -> int | None:
    n = _num(v)
    return None if n is None else int(round(n))


def _nonneg(v: Any) -> int | None:
    """Garmin uses negative numbers (-1, -2) for 'not enough data'."""
    n = _int(v)
    return n if n is not None and n >= 0 else None


def _date(v: Any) -> str | None:
    return str(v)[:10] if v else None


def _series(values: Any, descriptors: Any, value_key: str) -> list[list[int | None]]:
    """[[timestamp_ms, value], ...] using the response's own column descriptors."""
    ts_idx, val_idx = 0, 1
    for d in descriptors or []:
        key = d.get("key") or d.get("bodyBatteryValueDescriptorKey")
        idx = d.get("index", d.get("bodyBatteryValueDescriptorIndex"))
        if key == "timestamp" and idx is not None:
            ts_idx = idx
        elif key == value_key and idx is not None:
            val_idx = idx
    out = []
    for row in values or []:
        if isinstance(row, list) and len(row) > max(ts_idx, val_idx) and row[ts_idx] is not None:
            v = _int(row[val_idx])
            out.append([_int(row[ts_idx]), v if v is not None and v >= 0 else None])
    return out


# --------------------------------------------------------------------------- normalisers

def normalize_summary(r: dict) -> dict:
    moderate = _int(_get(r, "intensityMinutes", "moderate")) or 0
    vigorous = _int(_get(r, "intensityMinutes", "vigorous")) or 0
    stress = r.get("stress") or {}
    return {
        "date": _date(r.get("calendarDate")),
        "hasData": bool(r.get("includesWellnessData") or r.get("includesActivityData")),
        "steps": _int(_get(r, "movement", "steps", "value")),
        "stepGoal": _int(_get(r, "movement", "steps", "goal")),
        "distanceM": _num(_get(r, "movement", "steps", "distanceInMeters")),
        "floors": _int(_get(r, "movement", "floorsAscended", "value")),
        "floorsGoal": _int(_get(r, "movement", "floorsAscended", "goal")),
        "activeKcal": _int(_get(r, "calories", "burnedActive")),
        "totalKcal": _int(_get(r, "calories", "burnedTotal")),
        "restingHR": _int(_get(r, "heartRate", "restingValue")),
        "minHR": _int(_get(r, "heartRate", "minValue")),
        "maxHR": _int(_get(r, "heartRate", "maxValue")),
        "intensityMinutes": moderate + 2 * vigorous,
        "moderateMinutes": moderate,
        "vigorousMinutes": vigorous,
        "intensityGoalWeekly": _int(_get(r, "intensityMinutes", "goal")),
        "stressAvg": _nonneg(stress.get("avgLevel")),
        "stressMax": _nonneg(stress.get("maxLevel")),
        "stressDurations": {
            "rest": _int(stress.get("restDurationInMillis")),
            "low": _int(stress.get("lowStressDurationInMillis")),
            "medium": _int(stress.get("mediumStressDurationInMillis")),
            "high": _int(stress.get("highStressDurationInMillis")),
        } if stress.get("totalDurationInMillis") else None,
        "bodyBattery": _nonneg(_get(r, "bodyBattery", "latestValue")),
        "bodyBatteryHigh": _nonneg(_get(r, "bodyBattery", "maxValue")),
        "bodyBatteryLow": _nonneg(_get(r, "bodyBattery", "minValue")),
        "bodyBatteryCharged": _nonneg(_get(r, "bodyBattery", "chargedValue")),
        "bodyBatteryDrained": _nonneg(_get(r, "bodyBattery", "drainedValue")),
        "respirationAvg": _num(_get(r, "respiration", "avgValue")),
        "spo2Avg": _int(_get(r, "pulseOx", "avgValue")),
        "spo2Low": _int(_get(r, "pulseOx", "minValue")),
    }


def normalize_sleep(r: dict) -> dict | None:
    total = _int(r.get("sleepTimeSeconds"))
    if not total:
        return None
    return {
        "date": _date(r.get("calendarDate")),
        "totalSec": total,
        "deepSec": _int(r.get("deepSleepSeconds")) or 0,
        "lightSec": _int(r.get("lightSleepSeconds")) or 0,
        "remSec": _int(r.get("remSleepSeconds")) or 0,
        "awakeSec": _int(r.get("awakeSleepSeconds")) or 0,
        "score": _int(_get(r, "sleepScores", "overall", "value")),
        "quality": _get(r, "sleepScores", "overall", "qualifierKey"),
        "feedback": r.get("sleepScoreFeedback"),
        "startLocalMs": _int(r.get("sleepStartTimestampLocal")),
        "endLocalMs": _int(r.get("sleepEndTimestampLocal")),
        "awakeCount": _int(r.get("awakeCount")),
        "avgSleepStress": _num(r.get("avgSleepStress")),
        "avgRespiration": _num(r.get("averageRespirationValue")),
    }


def normalize_hrv(s: dict) -> dict:
    return {
        "date": _date(s.get("calendarDate")),
        "lastNightAvg": _int(s.get("lastNightAvg")),
        "lastNight5MinHigh": _int(s.get("lastNight5MinHigh")),
        "weeklyAvg": _int(s.get("weeklyAvg")),
        "status": s.get("status"),
        "baselineLow": _int(_get(s, "baseline", "balancedLow")),
        "baselineHigh": _int(_get(s, "baseline", "balancedUpper")),
    }


def normalize_activity(a: dict) -> dict:
    return {
        "id": a.get("activityId"),
        "name": a.get("activityName") or "Activity",
        "type": _get(a, "activityType", "typeKey"),
        "start": a.get("startTimeLocal"),
        "durationSec": _int(a.get("duration")),
        "distanceM": _num(a.get("distance")),
        "calories": _int(a.get("calories")),
        "avgHR": _int(a.get("averageHR")),
        "maxHR": _int(a.get("maxHR")),
        "avgSpeed": _num(a.get("averageSpeed")),
        "elevationGain": _num(a.get("elevationGain")),
        "aerobicTE": _num(a.get("aerobicTrainingEffect")),
        "trainingLoad": _int(a.get("activityTrainingLoad")),
        "effectLabel": a.get("trainingEffectLabel"),
    }


def normalize_weight(raw: Any) -> dict | None:
    rows = []
    for e in _get(raw, "dailyWeightSummaries", default=[]) or []:
        w = e.get("latestWeight") if isinstance(e.get("latestWeight"), dict) else e
        grams = _num(w.get("weight"))
        day = _date(e.get("summaryDate") or e.get("calendarDate") or w.get("calendarDate"))
        if grams and day:
            rows.append({"date": day, "kg": round(grams / 1000, 1),
                         "bmi": _num(w.get("bmi")), "bodyFat": _num(w.get("bodyFat"))})
    if not rows:
        return None
    rows.sort(key=lambda x: x["date"])
    latest = rows[-1]
    return {**latest, "changeKg": round(latest["kg"] - rows[0]["kg"], 1) if len(rows) > 1 else None,
            "series": [{"date": r["date"], "kg": r["kg"]} for r in rows]}


def normalize_vo2(raw: Any) -> dict | None:
    """Split VO2 max points by sport.

    Garmin's ``generic`` field is not always running: on days with only a
    cycling estimate it carries the cycling value (sport == "CYCLING").
    """
    by_sport: dict[str, dict[str, float]] = {"running": {}, "cycling": {}}
    for e in raw or []:
        for field_name in ("generic", "cycling"):
            g = (e or {}).get(field_name) or {}
            v = _num(g.get("vo2MaxPreciseValue")) or _num(g.get("vo2MaxValue"))
            day = _date(g.get("calendarDate"))
            if not v or not day:
                continue
            sport = str(g.get("sport") or ("CYCLING" if field_name == "cycling" else "RUNNING")).upper()
            by_sport["cycling" if sport == "CYCLING" else "running"][day] = round(v, 1)
    if not any(by_sport.values()):
        return None
    series = {k: [{"date": d, "value": v} for d, v in sorted(pts.items())] for k, pts in by_sport.items()}
    run, cyc = series["running"], series["cycling"]
    return {
        "running": run[-1]["value"] if run else None,
        "runningDate": run[-1]["date"] if run else None,
        "cycling": cyc[-1]["value"] if cyc else None,
        "cyclingDate": cyc[-1]["date"] if cyc else None,
        "series": run,
        "cyclingSeries": cyc,
    }


# --------------------------------------------------------------------------- assembly

def _safe(fn: Callable[[], Any], label: str, errors: dict[str, str]) -> Any:
    try:
        return fn()
    except GarminAuthError:
        raise
    except Exception as exc:  # noqa: BLE001 - endpoints fail independently
        log.warning("Garmin %s failed: %s", label, exc)
        errors[label] = str(exc)
        return None


def _parallel(jobs: dict[str, Callable[[], Any]], errors: dict[str, str]) -> dict[str, Any]:
    with ThreadPoolExecutor(max_workers=min(8, len(jobs))) as pool:
        futures = {k: pool.submit(_safe, fn, k, errors) for k, fn in jobs.items()}
        return {k: f.result() for k, f in futures.items()}


def build_dashboard(client: Any, end: date, days: int = 14, snap_to_latest: bool = True) -> dict:
    """Dashboard for the window ending `end`.

    With snap_to_latest, if the newest synced data is older than `end` (the watch
    hasn't synced lately) the window is moved to end on that day instead.
    """
    days = max(7, min(MAX_TREND_DAYS, int(days)))
    start = end - timedelta(days=days - 1)
    errors: dict[str, str] = {}

    raw = _parallel({
        "profile": client.profile_settings,
        "summaries": lambda: client.daily_summaries(start, end),
        "sleep": lambda: client.sleep_summaries(start, end),
        "hrv": lambda: client.hrv_summaries(start, end),
        "bodyBattery": lambda: client.body_battery(start, end),
        "vo2": lambda: client.vo2_max(end - timedelta(days=180), end),
        "fitnessAge": lambda: client.fitness_age(end),
        "weight": lambda: client.weight(end - timedelta(days=365), end),
        "activities": lambda: client.activities(30),
    }, errors)

    summaries = {}
    for r in _get(raw, "summaries", "data", default=[]) or []:
        n = normalize_summary(r)
        if n["date"]:
            summaries[n["date"]] = n
    sleeps = {}
    for r in raw.get("sleep") or []:
        n = normalize_sleep(r) if isinstance(r, dict) else None
        if n and n["date"]:
            sleeps[n["date"]] = n
    hrvs = {}
    for s in _get(raw, "hrv", "hrvSummaries", default=[]) or []:
        n = normalize_hrv(s)
        if n["date"]:
            hrvs[n["date"]] = n

    # Anchor on the most recent day that actually has data: if the watch hasn't
    # synced for a few days, "today" would otherwise be an empty dashboard.
    candidates = [d for d, s in summaries.items() if s["hasData"] and (s["steps"] or s["restingHR"])]
    candidates += list(sleeps)
    anchor = max(candidates) if candidates else end.isoformat()
    if snap_to_latest and candidates and anchor < end.isoformat():
        result = build_dashboard(client, date.fromisoformat(anchor), days, snap_to_latest=False)
        result["requestedDate"] = end.isoformat()
        return result

    hr_raw = _parallel({"heartRate": lambda: client.daily_heart_rate(date.fromisoformat(anchor))}, errors)

    bb_day = next((e for e in raw.get("bodyBattery") or []
                   if isinstance(e, dict) and _date(e.get("date")) == anchor), None)

    trend = []
    for i in range(days):
        d = (start + timedelta(days=i)).isoformat()
        s, sl, hv = summaries.get(d) or {}, sleeps.get(d) or {}, hrvs.get(d) or {}
        trend.append({
            "date": d,
            "steps": s.get("steps"), "stepGoal": s.get("stepGoal"),
            "restingHR": s.get("restingHR"), "stressAvg": s.get("stressAvg"),
            "bodyBatteryHigh": s.get("bodyBatteryHigh"), "bodyBatteryLow": s.get("bodyBatteryLow"),
            "intensityMinutes": s.get("intensityMinutes"), "activeKcal": s.get("activeKcal"),
            "sleepSec": sl.get("totalSec"), "sleepScore": sl.get("score"),
            "deepSec": sl.get("deepSec"), "lightSec": sl.get("lightSec"),
            "remSec": sl.get("remSec"), "awakeSec": sl.get("awakeSec"),
            "hrv": hv.get("lastNightAvg"),
        })

    anchor_d = date.fromisoformat(anchor)
    week = [t for t in trend if anchor_d - timedelta(days=6) <= date.fromisoformat(t["date"]) <= anchor_d]
    fa = raw.get("fitnessAge") or {}
    profile = raw.get("profile") or {}
    hr = hr_raw.get("heartRate") or {}

    return {
        "demo": False,
        "requestedDate": end.isoformat(),
        "anchorDate": anchor,
        "days": days,
        "profile": {
            "displayName": profile.get("displayName"),
            "unitSystem": "imperial" if str(profile.get("measurementSystem", "")).startswith("statute")
            else "metric",
            "timeZone": profile.get("timeZone"),
        },
        "today": summaries.get(anchor),
        # Sleep falls back to the most recent night, so the card shows the last
        # sleep even when the anchor day's sleep hasn't synced yet.
        "sleep": sleeps.get(anchor) or (sleeps[max(sleeps)] if sleeps else None),
        "hrv": hrvs.get(anchor) or (hrvs[max(hrvs)] if hrvs else None),
        "weeklyIntensityMinutes": sum(t["intensityMinutes"] or 0 for t in week),
        "vo2max": normalize_vo2(raw.get("vo2")),
        "fitnessAge": {
            "fitnessAge": _num(fa.get("fitnessAge")),
            "chronologicalAge": _int(fa.get("chronologicalAge")),
        } if fa.get("fitnessAge") is not None else None,
        "weight": normalize_weight(raw.get("weight")),
        # Only activities on or before the day shown, newest 10.
        "activities": [normalize_activity(a) for a in raw.get("activities") or []
                       if isinstance(a, dict) and str(a.get("startTimeLocal") or "")[:10] <= anchor][:10],
        "intraday": {
            "heartRate": _series(hr.get("heartRateValues"), hr.get("heartRateValueDescriptors"), "heartrate"),
            "bodyBattery": _series(_get(bb_day, "bodyBatteryValuesArray"),
                                   _get(bb_day, "bodyBatteryValueDescriptorDTOList"), "bodyBatteryLevel"),
        },
        "trend": trend,
        "errors": errors,
        "fetchedAt": datetime.now(timezone.utc).isoformat(timespec="seconds"),
    }
