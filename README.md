# Detention

## **[https://detention.services](https://detention.services)**

[![smoke](https://github.com/hkaug17/detention/actions/workflows/smoke.yml/badge.svg)](https://github.com/hkaug17/detention/actions/workflows/smoke.yml)

Remote, schedulable **Membean Normal Session automation** - a StudyOutlaws-style
training bot as your own website. Detention signs in to a student's Membean
account, trains for 5-60 minutes at an accuracy range you pick, with human-like
pacing, on demand or on a repeating schedule - all from a web dashboard that
runs sessions server-side.

## Quick start

    cd detention
    npm install
    npm start
    # open http://localhost:3000

On first boot the app reads `.env` (already created for you). Key settings:

- `DETENTION_SECRET` - 32-byte hex key. Membean passwords are encrypted at rest
  with AES-256-GCM using this key. Losing it makes stored passwords unreadable.
- `DETENTION_REAL_DRIVER` - `1` to use the live Playwright driver, `0` for the simulator.
- `MOCK_TIME_SCALE` - how many times faster the simulator runs than real time (default 30).
- `CONCURRENCY` - how many sessions may run at once (default 2).

## Deploy it with one click

The repo includes `render.yaml`: open https://render.com/deploy?repo=https://github.com/hkaug17/detention
in a browser, connect your GitHub account, and Render builds and hosts Detention for you.
Pick the Starter plan so the SQLite data disk and the scheduler run 24/7; the free plan
sleeps when idle, which pauses schedules and clears the database on wake.

## What is implemented

- **Accounts** - register/sign in; link one or more Membean accounts
  (username + password, encrypted, one marked "in use"), reconnect after a
  password change, delete (removes its schedules too).
- **Normal Session** - length 5-60 min in Membean's own steps, accuracy range
  50-100% (default 75-90%), answer-delay range 0-20s (default 7.5-20s),
  learning-page dwell 0-240s (default 30-90s). The planner picks a target
  inside the range and pre-decides which questions to miss so the final score
  lands in the range.
- **Assessment Session** - three modes:
  *Answers Only* opens the assessment, lists every question with its answer in
  the run log, and never submits (the attempt stays open for you to take
  yourself); *Backend Only* answers everything and submits unattended;
  *Controlled View* does the same but gives you a live hosted page at
  `/runs/<id>/view` with the countdown, progress, and score. All modes respect
  the real timer: runs refuse to start with under 45 seconds left, and timed-out
  attempts are excluded from the list. You can target a score (50-100) and pick
  when to submit (automatic 20-60% of remaining time, or a custom 30-7200s
  range). Assessments can also be scheduled (they always run unattended).
- **Run cards** - live logs (every answered question, learning pages, length
  fallbacks), progress bar, cancel queued/running sessions, final
  "Session accuracy: X of Y correct (Z%); target T%" line.
- **Schedules** - once (exact time), daily, or weekly (pick weekdays) with a
  random start time inside a start-time window, so runs never start at the same
  minute every day. Pause/resume/delete. Repeating schedules recompute their
  next run after every fire.
- **Discord notifications** - optional webhook per account; pings on start,
  finish, failure, cancel.
- **Sessions run on the server** - queued jobs survive page closes; runs left
  "running" by a restart are marked failed.

## Simulator vs live driver

By default sessions run against a **built-in simulator** (`src/drivers/mock.js`):
same logs, same result shape, no real Membean traffic - perfect for trying the
product. Run cards are tagged `SIM`.

For **real** Membean training:

    npm install playwright
    npx playwright install chromium
    # set DETENTION_REAL_DRIVER=1 in .env, then restart

The live driver (`src/drivers/membean.js`) is an **experimental scaffold**:
Membean has no public API and undocumented markup, so its DOM selectors
(`SEL` at the top of the file) must be verified/adjusted against a real
account. It logs in, picks the closest offered session length, dwells on
learning pages, and answers with the planned accuracy. Answer resolution
(which choice is correct) works like this: the verified answer bank first
(`data/answer-bank.json`, question -> correct answer), then the StudyOutlaws
solver, then an optional AI fallback (`AI_API_KEY` with any OpenAI-compatible
API, `AI_BASE_URL`, `AI_MODEL`), then "I'm not sure" instead of a blind guess.
The driver banks answers the page marks correct, so the bank grows as sessions
run - "verified answers first, then solver/AI".

The driver also handles the word pages themselves: it answers the unanswered
Context Memlet quiz on brand-new words (same bank -> solver -> AI order), and
on the "Spell the word you saw" intro it types the correct spelling (Membean
leaks the word in the pronounce link's audio path). The "New words" setting on
the Run/Schedule forms controls this: *Study* (normal) or *Minimize* - check
"I Know This" on every new word and move on, so the session mostly cycles old
words (Membean's trainer still picks which words appear; this just skips the
study pages). Sessions are also kept "clean" for Membean's dubious-minute
detection: human-like randomized dwell times, no long inactive stretches
(breaks are waited out, spell screens are interacted with), sessions end
gracefully, and unresolved questions never get random-clicked.

Assessment sessions on the live driver are **scaffolded but not verified yet**:
`listRealAssessments` scrapes `/assessments` with a best-effort selector and
`runRealAssessment` fails cleanly with a clear message. Run assessments on the
simulator until a real account is used to verify the selectors.

## Chrome extension: on-page answer hints

The `extension/` folder is a small Chrome extension that outlines the correct
answer while a student trains in their own browser. It never clicks anything -
the student still answers themselves. Answers come from the same source the
server-side driver uses: the verified answer bank first, then the StudyOutlaws
solver (the extension sends the page HTML, your server proxies the solve), then
the AI fallback if `AI_API_KEY` is set.

1. Load it: open `chrome://extensions`, enable Developer mode, click
   "Load unpacked", and pick the `extension/` folder.
2. Open its Options page and paste your server URL and extension token. Copy
   both from the dashboard: Settings -> "Membean answer hints".
3. Start a Membean training session - the correct choice gets a green outline
   (bank hit), blue for a solver or AI answer, and learning pages highlight the
   choice Membean itself marks. Writing and fill-in-the-blank questions show
   the answer word on the input box, and the "Spell the word you saw" intro
   shows the exact spelling on the input too.

Note: if your server URL is a `localhost` address, Chrome asks once for
"local network access" - click Allow. Pointing the extension at your public
URL (for example `https://detention.services`) avoids that prompt entirely.

The extension talks to `POST /api/extension/answer` with a per-user token you
can regenerate from Settings. Requests are rate-limited (120/minute) and any
signed-in user on any plan can use it.

## Architecture

- `src/scheduler.js` - computes `next_run_at` (random minute inside the window
  on an allowed day) and enqueues due schedules every 20s. Times are stored as
  UTC ISO strings; windows are interpreted in the server's local timezone.
- `src/runner.js` - executes runs through a pluggable driver, streams logs into
  `run_logs`, handles cancel flags, failures, and Discord notifications.
- `src/drivers/plan.js` - shared accuracy planner (target + miss set).
- `src/routes/api.js` - the JSON API the dashboard polls (`/api/state` every 2.5s).
- `views/` + `public/` - server-rendered shell plus a vanilla JS dashboard.
- SQLite via the Node built-in `node:sqlite` (WAL mode), so there are no native deps.

## Making it truly remote

Sessions already run on the server; the browser only polls. To use Detention
from anywhere, host it on a small VPS (Node 22.13+) behind a reverse proxy with
HTTPS, managed by PM2 or systemd - or expose a local instance with an HTTPS
tunnel. Set the server timezone to your students' timezone, since schedule
windows follow the server clock.

## Plans: free, full, owner

| Role  | Linked accounts | Schedules | Sessions/day | Discord | Admin panel |
|-------|-----------------|-----------|--------------|---------|-------------|
| free  | 1               | 2         | 5            | no      | no          |
| full  | unlimited       | unlimited | unlimited    | yes     | no          |
| owner | unlimited       | unlimited | unlimited    | yes     | yes         |

Pricing: Free $0, Full $4.99/mo or $49/yr (yearly = 2 months free). Full
undercuts the StudyOutlaws Membean plan ($7.99/mo, $62.91/yr). Billing runs on
Stripe - see "Stripe billing setup" below. Only Free and Full are for sale:
Owner is a private operator rank granted by email, never advertised or sold.
Limits are enforced server-side in `src/plans.js` (edit the LIMITS table to
change them). Anyone whose email is in `OWNER_EMAILS` (comma-separated,
default `hkaug17@gmail.com`) becomes Owner automatically on register or sign
in. The Owner's display name comes from `OWNER_NAME` (default `Haris`) and is
used in the dashboard's time-of-day greeting ("Good morning, Haris"), which
every signed-in user sees for their own name (users can set their own display
name in Settings). Owners also get an oversight panel on the dashboard:
site-wide stats (users, accounts, sessions, success rate, minutes trained),
per-user detail (role, usage, last activity), role switching for anyone, and
a live feed of recent sessions across all users. Owners cannot demote
themselves, which prevents locking yourself out.

## Stripe billing setup

Billing uses Stripe Checkout (hosted) plus webhooks. Minimum setup:

    # .env
    STRIPE_SECRET_KEY=sk_live_...   (or sk_test_...)

With only the secret key set, the first checkout click creates the two Full
prices automatically ($4.99/mo, $49/yr) and caches their IDs. To reuse prices
you already made in Stripe, set STRIPE_PRICE_FULL_MONTHLY and
STRIPE_PRICE_FULL_YEARLY instead.

Webhooks (required for renewals and cancellations that happen while nobody is
watching): point a Stripe webhook endpoint at

    https://YOUR-APP.example/api/stripe/webhook

subscribing to `checkout.session.completed`, `customer.subscription.updated`,
and `customer.subscription.deleted`, then set STRIPE_WEBHOOK_SECRET to its
signing secret. Unsigned requests are rejected with 400 and handler failures
with 500 so Stripe retries. As a fallback, the checkout success page confirms
the session directly, so a first subscription activates even before the
webhook arrives.

Behavior:

- active/trialing subscriptions grant the purchased plan; canceled, unpaid,
  or incomplete_expired revoke it back to Free; past_due keeps it as a grace
  period.
- Emails in OWNER_EMAILS are never demoted by billing.
- "Manage billing" opens the Stripe customer portal - enable the portal in
  the Stripe dashboard (Settings > Billing > Customer portal) or the button
  reports that it is not available.

## Google sign-in setup

The sign-in and register pages have a "Sign in with Google" button. It goes
live once you add OAuth credentials (read from `GOOGLE_CLIENT_ID` /
`GOOGLE_CLIENT_SECRET`, or Render env vars on the hosted copy):

1. Go to console.cloud.google.com and create a project.
2. OAuth consent screen: choose External, fill in the app name, and add your
   own account as a test user while the app is unverified.
3. Credentials -> Create credentials -> OAuth client ID -> Web application.
4. Add both redirect URIs:
   - http://localhost:3000/auth/google/callback
   - https://YOUR-APP.onrender.com/auth/google/callback
5. Copy the client ID and secret into `.env` (or the Render environment),
   then restart the server (or redeploy).

Google accounts are created with a `(google)` password hash, so they sign in
with Google only. Roles work the same for Google accounts.

## Security and legal notes

- Stored Membean passwords are encrypted with `DETENTION_SECRET`; plaintext
  only ever goes to Membean's own login. Users are trusting you with their
  credentials - say so on your signup page.
- Automated training may violate school rules or Membean's terms; the footer
  on every page says so.
- Pacing defaults (7.5-20s per answer) are deliberately human-like. Running
  sessions back-to-back at minimum delays is a good way to get noticed.

## Roadmap

- Answer bank + AI fallback for question resolution
- Multi-user hardening (rate limits, CSRF tokens, email verification)
