"""Ride heat map: every outdoor ride's GPS track, simplified, privacy-trimmed and
encoded as Google polylines for the Heat map tab.

Tracks come from Garmin's activity details (one request per ride), so they are kept
in a local cache (``.heat-cache/tracks.json``, restored between builds by the
workflow's actions/cache step) and only new rides are fetched on each build. A first
build back-fills history within a time budget and carries on in later builds.

The site is public, so before anything is published:
  * the first and last ~300 m of every ride are dropped, and
  * places where rides start or finish often (home, work, a relative's house) are
    found automatically and every point within ~700 m of them is removed.
Only the trimmed lines are published; the hidden places themselves are never written.
"""

from __future__ import annotations

import json
import logging
import math
import time
from pathlib import Path
from typing import Any

from garmin_client import GarminRateLimitError

log = logging.getLogger(__name__)

OUTDOOR = {"cycling", "road_biking", "mountain_biking", "gravel_cycling", "e_bike_mountain",
           "e_bike_fitness", "cyclocross", "bmx", "recumbent_cycling", "track_cycling"}
SIMPLIFY_M = 12          # Douglas-Peucker tolerance in metres
TRIM_ENDS_M = 300        # always drop this much from the start and end of every ride
ZONE_RADIUS_M = 700      # hide everything this close to a frequent start/finish
ZONE_CLUSTER_M = 400     # start/end points closer than this are the same place
ZONE_MIN_VISITS = 6      # a place becomes a hidden zone after this many starts/ends
EARTH_M = 6371000.0


# ---------------------------------------------------------------------------- geometry
def _dist(a: tuple[float, float], b: tuple[float, float]) -> float:
    lat1, lon1, lat2, lon2 = map(math.radians, (a[0], a[1], b[0], b[1]))
    x = (lon2 - lon1) * math.cos((lat1 + lat2) / 2)
    return math.hypot(x, lat2 - lat1) * EARTH_M


def _simplify(pts: list[tuple[float, float]], tol_m: float) -> list[tuple[float, float]]:
    """Iterative Douglas-Peucker on a local equirectangular projection."""
    if len(pts) < 3:
        return pts
    lat0 = math.radians(pts[0][0])
    xy = [(math.radians(p[1]) * math.cos(lat0) * EARTH_M, math.radians(p[0]) * EARTH_M) for p in pts]
    keep = [False] * len(pts)
    keep[0] = keep[-1] = True
    stack = [(0, len(pts) - 1)]
    while stack:
        i, j = stack.pop()
        (x1, y1), (x2, y2) = xy[i], xy[j]
        dx, dy = x2 - x1, y2 - y1
        norm = math.hypot(dx, dy) or 1e-9
        best, idx = -1.0, -1
        for k in range(i + 1, j):
            x0, y0 = xy[k]
            d = abs(dy * x0 - dx * y0 + x2 * y1 - y2 * x1) / norm
            if d > best:
                best, idx = d, k
        if best > tol_m and idx > 0:
            keep[idx] = True
            stack.append((i, idx))
            stack.append((idx, j))
    return [p for p, k in zip(pts, keep) if k]


def encode(pts: list[tuple[float, float]], precision: int = 5) -> str:
    """Google encoded polyline."""
    out, plat, plon, f = [], 0, 0, 10 ** precision
    for lat, lon in pts:
        ilat, ilon = round(lat * f), round(lon * f)
        for v in (ilat - plat, ilon - plon):
            v = ~(v << 1) if v < 0 else v << 1
            while v >= 0x20:
                out.append(chr((0x20 | (v & 0x1F)) + 63))
                v >>= 5
            out.append(chr(v + 63))
        plat, plon = ilat, ilon
    return "".join(out)


def decode(s: str, precision: int = 5) -> list[tuple[float, float]]:
    pts, i, lat, lon, f = [], 0, 0, 0, 10 ** precision
    while i < len(s):
        vals = []
        for _ in range(2):
            shift = result = 0
            while True:
                b = ord(s[i]) - 63
                i += 1
                result |= (b & 0x1F) << shift
                shift += 5
                if b < 0x20:
                    break
            vals.append(~(result >> 1) if result & 1 else result >> 1)
        lat += vals[0]
        lon += vals[1]
        pts.append((lat / f, lon / f))
    return pts


# ---------------------------------------------------------------------------- privacy
def find_zones(rides: list[dict]) -> list[tuple[float, float]]:
    """Places where rides start or finish often (greedy clustering of endpoints)."""
    ends = []
    for r in rides:
        for a, b in (("startLatitude", "startLongitude"), ("endLatitude", "endLongitude")):
            if r.get(a) is not None and r.get(b) is not None:
                ends.append((float(r[a]), float(r[b])))
    clusters: list[list] = []  # [sum_lat, sum_lon, n]
    for p in ends:
        for c in clusters:
            if _dist(p, (c[0] / c[2], c[1] / c[2])) <= ZONE_CLUSTER_M:
                c[0] += p[0]; c[1] += p[1]; c[2] += 1
                break
        else:
            clusters.append([p[0], p[1], 1])
    return [(c[0] / c[2], c[1] / c[2]) for c in clusters if c[2] >= ZONE_MIN_VISITS]


def privatise(pts: list[tuple[float, float]], zones: list[tuple[float, float]]) -> list[list[tuple[float, float]]]:
    """Trim the ends and cut out hidden zones; returns the visible pieces."""
    if len(pts) < 2:
        return []
    cum = [0.0]
    for a, b in zip(pts, pts[1:]):
        cum.append(cum[-1] + _dist(a, b))
    total = cum[-1]
    pieces, cur = [], []
    for p, d in zip(pts, cum):
        hidden = d < TRIM_ENDS_M or d > total - TRIM_ENDS_M or any(_dist(p, z) < ZONE_RADIUS_M for z in zones)
        if hidden:
            if len(cur) >= 2:
                pieces.append(cur)
            cur = []
        else:
            cur.append(p)
    if len(cur) >= 2:
        pieces.append(cur)
    return pieces


# ---------------------------------------------------------------------------- fetching
def _track(client: Any, activity_id: Any) -> list[tuple[float, float]]:
    d = client.get(f"/activity-service/activity/{activity_id}/details", {"maxPolylineSize": 1500, "maxChartSize": 1})
    poly = ((d or {}).get("geoPolylineDTO") or {}).get("polyline") or []
    pts = [(float(p["lat"]), float(p["lon"])) for p in poly
           if p.get("lat") is not None and p.get("lon") is not None and p.get("valid", True)]
    # drop GPS glitches: jumps of more than 2 km between consecutive points
    clean = pts[:1]
    for p in pts[1:]:
        if _dist(clean[-1], p) < 2000:
            clean.append(p)
    return _simplify(clean, SIMPLIFY_M)


def is_outdoor_ride(r: dict) -> bool:
    t = ((r.get("activityType") or {}).get("typeKey") or "").lower()
    return t in OUTDOOR and (r.get("startLatitude") is not None or bool(r.get("hasTrack")))


def build_heatmap(client: Any, rides: list[dict], cache_dir: Path, budget_s: float = 1500,
                  sleep=time.sleep, clock=time.monotonic) -> dict:
    cache_dir.mkdir(parents=True, exist_ok=True)
    cache_file = cache_dir / "tracks.json"
    try:
        cache = json.loads(cache_file.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        cache = {}
    rides = [r for r in rides if is_outdoor_ride(r)]
    rides.sort(key=lambda r: str(r.get("startTimeLocal") or ""), reverse=True)  # newest first
    todo = [r for r in rides if str(r.get("activityId")) not in cache]
    start, fetched, errors = clock(), 0, 0
    for r in todo:
        if clock() - start > budget_s:
            break
        aid = str(r.get("activityId"))
        for attempt in range(4):
            try:
                pts = _track(client, aid)
                cache[aid] = {"d": str(r.get("startTimeLocal") or "")[:10], "p": encode(pts) if len(pts) >= 2 else ""}
                fetched += 1
                break
            except GarminRateLimitError:
                sleep(30 * (attempt + 1))
            except Exception as exc:  # noqa: BLE001 - one bad ride shouldn't stop the map
                log.warning("Track %s failed: %s", aid, exc)
                errors += 1
                break
        if fetched and fetched % 50 == 0:
            cache_file.write_text(json.dumps(cache, separators=(",", ":")), encoding="utf-8")
    cache_file.write_text(json.dumps(cache, separators=(",", ":")), encoding="utf-8")
    return publishable(rides, cache, fetched=fetched, errors=errors)


def publishable(rides: list[dict], cache: dict, fetched: int = 0, errors: int = 0) -> dict:
    from collections import Counter
    for r in rides:  # COROS rides carry no start/end position: take it from the track, so hidden zones see them
        entry = cache.get(str(r.get("activityId")))
        if r.get("startLatitude") is None and entry and entry.get("p"):
            pts = decode(entry["p"])
            r["startLatitude"], r["startLongitude"] = pts[0]
            r["endLatitude"], r["endLongitude"] = pts[-1]
    zones = find_zones(rides)
    segs, km, n, years = [], 0.0, 0, set()
    regions: dict[tuple, dict] = {}
    for r in rides:
        entry = cache.get(str(r.get("activityId")))
        if not entry or not entry.get("p"):
            continue
        n += 1
        km += (r.get("distance") or 0) / 1000
        years.add(entry.get("d", "")[:4])
        pieces = privatise(decode(entry["p"]), zones)
        for piece in pieces:
            segs.append(encode(piece))
        pts = [p for piece in pieces for p in piece]
        if not pts:
            continue
        # group rides into ~300 km regions for the quick-jump buttons
        lat = sum(p[0] for p in pts) / len(pts); lon = sum(p[1] for p in pts) / len(pts)
        key = (round(lat / 3), round(lon / 3))
        g = regions.setdefault(key, {"n": 0, "names": Counter(), "s": 90.0, "w": 180.0, "n_": -90.0, "e": -180.0})
        g["n"] += 1
        if r.get("locationName"):
            g["names"][r["locationName"]] += 1
        g["s"] = min(g["s"], min(p[0] for p in pts)); g["n_"] = max(g["n_"], max(p[0] for p in pts))
        g["w"] = min(g["w"], min(p[1] for p in pts)); g["e"] = max(g["e"], max(p[1] for p in pts))
    top = sorted(regions.values(), key=lambda g: -g["n"])[:6]
    region_list = [{"name": (g["names"].most_common(1)[0][0] if g["names"] else "Rides"), "rides": g["n"],
                    "bounds": [[round(g["s"], 3), round(g["w"], 3)], [round(g["n_"], 3), round(g["e"], 3)]]}
                   for g in top if g["n"] >= 3]
    pending = sum(1 for r in rides if str(r.get("activityId")) not in cache)
    return {
        "segments": segs, "rides": n, "km": round(km), "pending": pending,
        "years": sorted(y for y in years if y), "hiddenPlaces": len(zones), "regions": region_list,
        "fetched": fetched, "errors": errors,
    }


def demo_heatmap() -> dict:
    """Made-up loops around London and the Chilterns for the demo build."""
    import random
    rnd = random.Random(7)
    segs = []
    for _ in range(140):
        lat, lon = 51.48 + rnd.uniform(-0.05, 0.05), -0.2 + rnd.uniform(-0.08, 0.08)
        hdg, pts = rnd.uniform(0, 2 * math.pi), []
        for _ in range(rnd.randint(60, 220)):
            hdg += rnd.uniform(-0.35, 0.35)
            lat += math.cos(hdg) * 0.0012
            lon += math.sin(hdg) * 0.0018
            pts.append((lat, lon))
        segs.append(encode(pts))
    return {"segments": segs, "rides": 140, "km": 6200, "pending": 0, "years": ["2024", "2025", "2026"],
            "hiddenPlaces": 2, "fetched": 0, "errors": 0}
