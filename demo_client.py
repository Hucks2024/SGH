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

    def search_activities(self, activity_type=None, start=0, limit=100):
        """Made-up history. activity_type=None is the mixed all-sport feed the
        calendar reads; a sport name gives that sport's long history."""
        if activity_type is None:
            kinds = [("Morning Run", "running", 8200, 2700), ("Commute Ride", "cycling", 15400, 2400),
                     ("Lunch Walk", "walking", 3100, 2100), ("Strength", "strength_training", 0, 2900),
                     ("Evening Ride", "cycling", 24000, 3600), ("Easy Run", "running", 6000, 2100)]
            out = []
            for i in range(start, min(start + limit, 400)):
                name, typ, dist, dur = kinds[i % len(kinds)]
                when = datetime.combine(self.today, datetime.min.time()) - timedelta(days=i // 2, hours=-7 - (i % 2) * 9)
                out.append({"activityId": 2000 + i, "activityName": name, "activityType": {"typeKey": typ},
                            "startTimeLocal": when.strftime("%Y-%m-%d %H:%M:%S"), "duration": dur,
                            "distance": dist, "calories": dur // 6, "averageHR": 138,
                            "elevationGain": 40, "aerobicTrainingEffect": 3.1, "activityTrainingLoad": 90})
            return out
        total = {"running": 600, "cycling": 800}.get(activity_type or "", 0)
        out = []
        for i in range(start, min(start + limit, total)):
            r = _rng("hist", activity_type, i)
            when = datetime.combine(self.today, datetime.min.time()) - timedelta(days=i * (7 / 3 if activity_type == "running" else 7 / 4), hours=-7)
            if activity_type == "running":
                dist = r.choice([5000, 6000, 8000, 10000, 12000, 21100])
                pace = r.uniform(255, 330) * (1 + i / 4000)  # s/km, slowly faster over time
                a = {"distance": dist, "duration": dist / 1000 * pace, "averageSpeed": 1000 / pace,
                     "elevationGain": r.uniform(10, 150), "activityType": {"typeKey": "running"},
                     "fastestSplit_1000": pace * 0.92, "fastestSplit_1609": pace * 1.609 * 0.94,
                     "fastestSplit_5000": pace * 5 * 0.97 if dist >= 5000 else None,
                     "fastestSplit_10000": pace * 10 * 0.99 if dist >= 10000 else None,
                     "fastestSplit_21098": pace * 21.0975 if dist >= 21098 else None}
            else:
                dist = r.uniform(15000, 110000)
                speed = r.uniform(6.5, 8.8)
                ftp = 230 + r.uniform(-15, 15)
                a = {"distance": dist, "duration": dist / speed, "averageSpeed": speed,
                     "elevationGain": dist / 1000 * r.uniform(4, 14), "activityType": {"typeKey": "cycling"},
                     "fastestSplit_40000": 40000 / speed * 0.97 if dist >= 40000 else None, "maxFtp": round(ftp)}
                for sec, mult in [(1, 3.6), (2, 3.4), (5, 3.0), (10, 2.5), (20, 2.0), (30, 1.8), (60, 1.5), (120, 1.3),
                                  (300, 1.15), (600, 1.07), (1200, 1.03), (1800, 0.99), (3600, 0.95)]:
                    if dist / speed >= sec:
                        a[f"maxAvgPower_{sec}"] = round(ftp * mult * r.uniform(0.85, 1.0))
            a.update({"activityId": 50000 + i + (0 if activity_type == "running" else 100000),
                      "activityName": "Demo run" if activity_type == "running" else "Demo ride",
                      "startTimeLocal": when.strftime("%Y-%m-%d %H:%M:%S")})
            out.append(a)
        return out
