# Garmin health dashboard

A small self-hosted web app that signs in with your **Garmin Connect Personal API key** and shows your current health at a glance:

- **Overview tiles:** sleep score, overnight HRV (with status and baseline), resting heart rate, Body Battery, stress, steps, weekly intensity minutes, VO2 max with fitness age, weight and respiration. Each tile compares against your average for the period.
- **Trends (7, 14 or 28 days):** sleep stages, HRV against your baseline band, resting HR, steps against goal, Body Battery daily range, stress, intensity minutes.
- **Day detail:** heart rate and Body Battery through the day, and a stress breakdown.
- **VO2 max** history (running and cycling) and your **last 10 activities** with pace, heart rate and training effect.
- **Running bests** tab: all-time fastest 1 km, mile, 5 km, 10 km, half and full marathon; longest run; most climbing; fastest 5 km per year; top 10 fastest 5 km; distance per year.
- **Cycling bests** tab: longest ride, most climbing, fastest 40 km, fastest average speed, best 5 s / 1 min / 5 min / 20 min / 1 hour power, highest FTP, an all-time power curve, top 10 longest rides and distance per year.
- **Shux Calendar** tab: a TrainingPeaks-style month calendar of your planned sessions, which tick off automatically when a Garmin activity of the same sport lands on the day. Unplanned activities show too, with a monthly compliance summary. The plan is kept in your browser; Export it as JSON to publish it in `plan.json`.
- **5 years** tab: your trajectory month by month (cycling and running distance, 20-minute power, pace, VO2 max, resting heart rate, HRV, sleep, steps, stress, weight), each with a 6-month rolling average and a "then vs now" comparison.
- Light and dark mode, plus a **Table** view on every chart for exact values and screen readers.

If your watch hasn't synced recently, the dashboard shows your latest synced day and says how stale it is.

## Setup

Requires Python 3.10+.

```bash
python -m venv .venv && source .venv/bin/activate
pip install -r requirements.txt
python app.py
```

Open http://127.0.0.1:5000 and paste your Personal API key.

### Getting a Personal API key

In Garmin Connect (web), go to your profile settings, then **Personal API Key**, and generate one. Copy it immediately: Garmin only shows it once. Keys last a year, and deleting the key in Garmin Connect revokes access straight away. See Garmin's [Personal API FAQ](https://developer.garmin.com/gc-developer-program/personal/personal-faq/).

### Optional: one-click sign-in

Copy `.env.example` to `.env` (git-ignored) and set `GARMIN_PERSONAL_API_KEY`. The login page then offers **Continue with saved Garmin key**. If anyone else can reach the server, also set `DASHBOARD_PASSWORD`.

### Demo mode

**Try it with demo data** on the login page shows made-up numbers, so you can explore without a key. Set `DEMO_ENABLED=0` to hide it.

## Publish it as a live website (GitHub Pages)

`build_static.py` builds a static copy of the dashboard: an `index.html`, a `data.json` holding 28 days of data and a `records.json` with your all-time bests. The 7/14/28-day switch filters that data in the browser. The workflow `.github/workflows/pages.yml` rebuilds it and deploys it to GitHub Pages when you run it by hand. It has no schedule and doesn't run on pushes, so the site only refreshes when you ask.

One-time setup, in the repository's **Settings**:

1. **Secrets and variables → Actions → New repository secret**: name it `GARMIN_PERSONAL_API_KEY` and paste your key.
2. **Pages → Build and deployment → Source**: choose **GitHub Actions**.
3. Make sure the workflow file is on the **default branch**. Then run it from **Actions → Garmin dashboard (GitHub Pages) → Run workflow**.

The site appears at **https://hucks2024.github.io/SGH/**.

Things to know:

- **Everything on the page is public**, including activity names, which contain place names, and start times. The data lives only in the Pages deployment, not in the git history.
- The page asks search engines not to index it (`noindex`). Build with `--no-noindex` to allow indexing.
- The key is used only inside the workflow run and is never written to the site.
- If a run gets no data from Garmin (expired key, outage), the build fails and the previous version stays up.
- To refresh the site, run the workflow again from the Actions tab. To make it automatic, add a `schedule:` trigger back to the workflow.

Build locally with `python build_static.py --out _site` (add `--date YYYY-MM-DD` to show data only up to that day; the workflow has the same **date** box under **Run workflow**), or `--demo` for made-up data. Then serve `_site/` with any static server.

## How it works

| File | Role |
| --- | --- |
| `garmin_client.py` | Exchanges the API key for a 24-hour bearer token at `personal.connectapi.garmin.com` and calls the data endpoints. It refreshes the token automatically. |
| `coros_data.py` | COROS sleep, heart rate, HRV and session summaries (no GPS), kept in `coros/coros.json` and merged after Garmin's last day. `python coros_data.py < update.json` checks and adds new values. |
| `intervals_client.py` | Optional: COROS data through a free Intervals.icu account (secret `INTERVALS_API_KEY`). Garmin stays the source for history; from `INTERVALS_SINCE` (default 2026-12-25) sessions and days Garmin lacks are filled in. |
| `garmin_service.py` | Fetches all endpoints in parallel and normalises them into one dashboard payload. A failing endpoint only blanks its own card. |
| `records.py` | Reads your whole running and cycling history (100 activities per request) and keeps the best of Garmin's per-activity best efforts. The API has no personal-records endpoint. Impossible values are dropped, such as GPS glitches, power-meter spikes, ski days or rides saved as runs, and a watch left recording. Older runs without split data use their average pace, marked as estimated. |
| `calendar_data.py` | Reads your recent activities (all sports, paged) in a compact shape so the calendar can match planned sessions to what you actually did. |
| `history.py` | Builds the 5-year view: health data in 28-day chunks, fetched one at a time because Garmin rate-limits bursts (this takes a few minutes), plus monthly training totals from the activity history. |
| `build_static.py` | Builds the static site (page + `data.json`) for GitHub Pages or any static host. |
| `app.py` | Flask app: login, logout, a CSRF-protected demo login, and `/api/dashboard?date=YYYY-MM-DD&days=14` and `/api/records` (cached 6 hours). Results are cached for 5 minutes per session; **Refresh** bypasses the cache. |
| `demo_client.py` | Fake client returning Garmin-shaped responses, used by demo mode and the tests. |
| `static/`, `templates/` | Plain HTML, CSS and JS frontend. Chart.js is vendored, so there are no external requests. |

### Security notes

- The API key and bearer token live **only in server memory**. The browser gets a random session id in an HttpOnly, SameSite cookie, and the key never reaches the browser or the API responses.
- Sessions expire after 12 hours and are cleared on restart. Set `FLASK_SECRET_KEY` to keep cookies valid across restarts, but you'll still need to sign in again.
- The server binds to `127.0.0.1` by default. To expose it, put it behind HTTPS and set `SESSION_COOKIE_SECURE=1` and `DASHBOARD_PASSWORD`.
- A strict Content-Security-Policy is set (`'self'` only).

## Tests

```bash
pip install -r requirements-dev.txt
python -m pytest
```

Data comes from the Garmin Connect Personal API. This app is not medical advice.
