"""Build a static copy of the dashboard (for GitHub Pages or any static host).

    GARMIN_PERSONAL_API_KEY=... python build_static.py --out _site

Fetches 28 days of data with the Personal API key, writes it to
``<out>/data.json``, computes all-time running and cycling bests into
``<out>/records.json`` and renders the dashboard page next to it. The page reads
data.json and filters it to 7/14/28 days in the browser. The key itself is
never written to the output.

Use ``--demo`` to build with made-up data (no key needed).
"""

from __future__ import annotations

import argparse
import json
import os
import shutil
import sys
from datetime import date
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))

from app import _load_dotenv, create_app  # noqa: E402
from demo_client import DemoClient  # noqa: E402
from garmin_client import GarminError, PersonalApiClient  # noqa: E402
from garmin_service import MAX_TREND_DAYS, build_dashboard  # noqa: E402
from records import build_records  # noqa: E402


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--out", default="_site", help="output directory (replaced)")
    parser.add_argument("--demo", action="store_true", help="use made-up demo data")
    parser.add_argument("--date", type=date.fromisoformat, default=None,
                        help="show data up to this day (YYYY-MM-DD), e.g. yesterday to hide today; default: today")
    parser.add_argument("--noindex", action=argparse.BooleanOptionalAction, default=True,
                        help="ask search engines not to index the page (default: on)")
    args = parser.parse_args()

    if args.demo:
        client, demo = DemoClient(), True
    else:
        _load_dotenv(HERE / ".env")
        key = os.environ.get("GARMIN_PERSONAL_API_KEY", "").strip()
        if not key:
            print("GARMIN_PERSONAL_API_KEY is not set (use --demo for made-up data).", file=sys.stderr)
            return 2
        client, demo = PersonalApiClient(key), False

    end = min(args.date or date.today(), date.today())
    try:
        payload = build_dashboard(client, end, MAX_TREND_DAYS)
    except GarminError as exc:
        print(f"Garmin error: {exc}", file=sys.stderr)
        return 1
    if not payload.get("today") and not payload.get("sleep"):
        # Fail the build so the previously published site stays up.
        print(f"No usable data returned (errors: {payload.get('errors')}).", file=sys.stderr)
        return 1
    payload["demo"] = demo

    # Records are a bonus: if they fail, publish the health data anyway.
    try:
        records = build_records(client, end)
    except Exception as exc:  # noqa: BLE001
        records = {"running": None, "cycling": None, "errors": {"all": str(exc)}}
    records["demo"] = demo

    out = Path(args.out).resolve()
    if out.exists():
        shutil.rmtree(out)
    shutil.copytree(HERE / "static", out / "static")

    app = create_app({"SERVER_API_KEY": "", "DASHBOARD_PASSWORD": ""})
    with app.test_request_context("/"):
        html = app.jinja_env.get_template("dashboard.html").render(
            demo=demo, max_days=MAX_TREND_DAYS, static_src="data.json", records_src="records.json", csrf_token=lambda: "",
            url_for=lambda endpoint, filename=None, **_: f"static/{filename}",
        )
    if args.noindex:
        html = html.replace("<head>", '<head>\n  <meta name="robots" content="noindex">', 1)
    (out / "index.html").write_text(html, encoding="utf-8")
    (out / "data.json").write_text(json.dumps(payload, separators=(",", ":")), encoding="utf-8")
    (out / "records.json").write_text(json.dumps(records, separators=(",", ":")), encoding="utf-8")
    (out / ".nojekyll").write_text("")
    print(f"Built {out} for {payload['anchorDate']} ({len(payload['activities'])} activities, "
          f"errors: {payload['errors'] or 'none'}; records errors: {records['errors'] or 'none'})")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
