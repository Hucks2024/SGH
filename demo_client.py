"""A stand-in for PersonalApiClient that returns made-up data in Garmin's response shapes.

Used for "Try the demo" on the login page and for the tests. Values are
deterministic per date so the demo looks the same on every refresh.
"""

from __future__ import annotations

import random
from datetime import date, datetime, timedelta, timezone


def _rng(*parts: object) -> random.Random:
    return random.Random("|".join(map(str, parts)))


def _days(start: date, end: date):
    d = start
    while d <= end:
        yield d
        d += timedelta(days=1)


def _ms(d: date, hour: float) -> int:
    base = datetime(d.year, d.month, d.day, tzinfo=timezone.utc)
    return int((base + timedelta(hours=hour)).timestamp() * 1000)


class DemoClient:
    base_url = "demo"

    def __init__(self, today: date | None = None) -> None:
        self.today = today or date.today()

    def _valid(self, d: date) -> bool:
        return d <= self.today

    def authenticate(self, force: bool = False) -> None:
        return None

    def profile_settings(self):
        return {"displayName": "demo-athlete", "measurementSystem": "metric", "timeZone": "UTC"}

    def daily_summaries(self, start: date, end: date):
        data = []
        for d in _days(start, end):
            if not self._valid(d):
                continue
            r = _rng("sum", d)
            steps = r.randint(6000, 19000)
            data.append({
                "calendarDate": d.isoformat(), "includesWellnessData": True, "includesActivityData": True,
                "movement": {"steps": {"goal": 10000, "value": steps, "distanceInMeters": steps * 0.78},
                             "floorsAscended": {"goal": 10, "value": r.randint(2, 18)}},
                "calories": {"burnedResting": 1650, "burnedActive": r.randint(250, 1100)},
                "heartRate": {"minValue": 44, "maxValue": r.randint(120, 175), "restingValue": r.randint(46, 54)},
                "intensityMinutes": {"goal": 150, "moderate": r.randint(5, 45), "vigorous": r.randint(0, 30)},
                "stress": {"avgLevel": r.randint(18, 42), "maxLevel": 90, "totalDurationInMillis": 86_400_000,
                           "restDurationInMillis": 36_000_000, "lowStressDurationInMillis": 25_000_000,
                           "mediumStressDurationInMillis": 9_000_000, "highStressDurationInMillis": 3_000_000},
                "bodyBattery": {"minValue": r.randint(10, 30), "maxValue": r.randint(70, 100),
                                "chargedValue": r.randint(40, 75), "drainedValue": r.randint(40, 80),
                                "latestValue": r.randint(30, 80)},
                "respiration": {"avgValue": 14},
                "pulseOx": {"avgValue": r.randint(94, 98), "minValue": 89},
            })
        return {"data": data}

    def sleep_summaries(self, start: date, end: date):
        out = []
        for d in _days(start, end):
            if not self._valid(d):
                continue
            r = _rng("sleep", d)
            deep, light, rem, awake = (r.randint(3600, 7200), r.randint(12000, 17000),
                                       r.randint(4000, 7500), r.randint(600, 2400))
            out.append({
                "calendarDate": d.isoformat(), "sleepTimeSeconds": deep + light + rem,
                "deepSleepSeconds": deep, "lightSleepSeconds": light, "remSleepSeconds": rem,
                "awakeSleepSeconds": awake, "awakeCount": r.randint(0, 3), "avgSleepStress": 12.0,
                "averageRespirationValue": 14.0,
                "sleepStartTimestampLocal": _ms(d, -1.5), "sleepEndTimestampLocal": _ms(d, 6.75),
                "sleepScoreFeedback": "POSITIVE_RESTFUL",
                "sleepScores": {"overall": {"value": r.randint(60, 92), "qualifierKey": "GOOD"}},
            })
        return out

    def hrv_summaries(self, start: date, end: date):
        out = []
        for d in _days(start, end):
            if self._valid(d):
                v = _rng("hrv", d).randint(52, 78)
                out.append({"calendarDate": d.isoformat(), "lastNightAvg": v, "lastNight5MinHigh": v + 20,
                            "weeklyAvg": 65, "status": "BALANCED",
                            "baseline": {"balancedLow": 56, "balancedUpper": 74}})
        return {"hrvSummaries": out}

    def body_battery(self, start: date, end: date):
        out = []
        for d in _days(start, end):
            if not self._valid(d):
                continue
            r = _rng("bb", d)
            level, vals = r.randint(20, 35), []
            for i in range(0, 24 * 60, 15):
                hour = i / 60
                level += 1.4 if hour < 7 else -0.35 + r.uniform(-0.2, 0.2)
                level = max(5, min(100, level))
                vals.append([_ms(d, hour), round(level)])
            out.append({"date": d.isoformat(), "bodyBatteryValuesArray": vals,
                        "bodyBatteryValueDescriptorDTOList": [
                            {"bodyBatteryValueDescriptorIndex": 0, "bodyBatteryValueDescriptorKey": "timestamp"},
                            {"bodyBatteryValueDescriptorIndex": 1, "bodyBatteryValueDescriptorKey": "bodyBatteryLevel"}]})
        return out

    def daily_heart_rate(self, day: date):
        r = _rng("hr", day)
        vals = []
        for i in range(0, 24 * 60, 2):
            hour = i / 60
            base = 50 if hour < 7 else 68
            bump = 75 if 17.5 <= hour <= 18.5 else 0
            vals.append([_ms(day, hour), int(base + bump + r.uniform(-4, 8))])
        return {"calendarDate": day.isoformat(), "restingHeartRate": 50,
                "heartRateValueDescriptors": [{"index": 0, "key": "timestamp"}, {"index": 1, "key": "heartrate"}],
                "heartRateValues": vals}

    def vo2_max(self, start: date, end: date):
        return [{"generic": {"calendarDate": d.isoformat(), "vo2MaxPreciseValue": 50 + i * 0.05},
                 "cycling": None}
                for i, d in enumerate(_days(start, end)) if i % 5 == 0 and self._valid(d)]

    def fitness_age(self, day: date):
        return {"chronologicalAge": 34, "fitnessAge": 29.5}

    def weight(self, start: date, end: date):
        return {"dailyWeightSummaries": [
            {"summaryDate": (end - timedelta(days=k)).isoformat(),
             "latestWeight": {"weight": 72400 - k * 40, "bmi": 23.1, "bodyFat": 17.5}}
            for k in (60, 40, 20, 3)]}

    def activities(self, limit: int = 10):
        kinds = [("Morning Run", "running", 8200, 2700), ("Commute Ride", "cycling", 15400, 2400),
                 ("Lunch Walk", "walking", 3100, 2100), ("Strength", "strength_training", 0, 2900)]
        out = []
        for i in range(limit):
            name, typ, dist, dur = kinds[i % len(kinds)]
            when = datetime.combine(self.today - timedelta(days=i // 2), datetime.min.time()) + timedelta(hours=7 + 10 * (i % 2))
            out.append({"activityId": 1000 + i, "activityName": name, "activityType": {"typeKey": typ},
                        "startTimeLocal": when.strftime("%Y-%m-%d %H:%M:%S"), "duration": dur,
                        "distance": dist, "calories": dur // 6, "averageHR": 138, "maxHR": 168,
                        "averageSpeed": dist / dur if dur else 0, "elevationGain": 40,
                        "aerobicTrainingEffect": 3.1, "activityTrainingLoad": 90,
                        "trainingEffectLabel": "AEROBIC_BASE"})
        return out
