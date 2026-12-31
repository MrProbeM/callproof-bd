# CallProof BD

Sales call tracking for Bangladeshi teams that sell by phone. A small Android companion app reads the call log of the office SIM only, and a manager dashboard turns every call and missed call into a record the whole team can act on.

**Live demo:** https://mrprobem.github.io/callproof-bd/

The demo is the manager dashboard with sample team data (sample mode is the default whenever no server is reachable, so the public page always works). It also accepts a real JSON export from the app, so you can see your own calls on the callback board. Connected to a pilot server it shows your own workspace instead. The article behind this build: https://yeasinahammed.com/insights/sales-call-tracking-bangladesh/

## The problem

When a team sells by phone, the real record lives on scattered handsets. Missed calls leave no trace. A customer who could not reach anyone simply calls a competitor. Managers ask who called whom and get memory, not proof. CRM entry never happens, because nobody types up a call after making the next one.

The usual fix asks staff to replace their dialer or log every call by hand. Both create resistance. CallProof BD takes the other route: keep the phone and SIM the team already uses, and capture the proof automatically.

## How it works

1. Install the companion app on each staff phone. It does not replace the dialer.
2. Pick the office SIM once. Only calls on that SIM are read, shown, exported or sent. Personal SIM calls are never touched.
3. The app lists recent office calls with number, direction, time and duration, plus a simple stats row.
4. The manager creates a workspace on the dashboard and gives each staff member a single-use invite code. Staff join in the app with the server URL + code; the app stores a staff token and syncs with it.
5. Sync is automatic: every 15 minutes in the background, shortly after a call ends, and after reboot, sending only calls newer than the last sync. Failed syncs wait in an offline queue and retry. Manual Sync now and JSON export still work.
6. The dashboard shows team stats, a missed-call callback board, a staff list with a per-staff view, a leaderboard and a searchable call table. A new missed call can also alert the manager instantly on Telegram.

## What this helps a business do

- **Recover missed calls.** Every missed office call lands on a shared callback board until someone calls back. Leads stop vanishing overnight.
- **See real activity without spying.** Managers get call counts, talk time and answer rate per person. Staff keep their personal line fully private, which makes the system fair enough to accept.
- **Call back faster.** The board makes the oldest unanswered customer visible to everyone, so follow-up happens in minutes, not at month-end review.
- **Skip CRM data entry.** The record builds itself from calls. No forms after every conversation, no empty CRM.
- **Start on existing phones.** No PBX, no new numbers, no hardware. The team keeps its phones, SIMs and habits.
- **Work in Bangla.** The app and dashboard speak Bangla and English, so field staff are not blocked by language.

## Full suite (v1 dashboard, app 0.4.0)

The dashboard is a 29-view app: dashboard KPIs, call log, live monitor, callback board, Call AI insights, devices, staff/departments/branches, assignments, office hours/holidays, live tracking, field updates, expense & income, CRM, pipeline kanban, CSV import, campaigns, lead sources, blacklist, reminders, SMS templates, notices, WhatsApp inbox, walkie-talkie, reports/analytics/leaderboard, plan & billing, integrations, access/deletion logs, settings.

Honest feature matrix:

| Area | Status |
|---|---|
| Office-SIM call capture, background sync, workspace/invites, Telegram alert | Real (pilot) |
| CRM, pipeline, finance, reminders, blacklist, field updates, org, audit/deletion logs, API keys, webhooks | Real server APIs (workspace-scoped, tested) + dashboard UI |
| CSV client import, caller-ID match | Real (client + server lookup) |
| Call AI insights, WhatsApp AI auto-reply | Rule/keyword-based, labelled — not trained ML |
| WhatsApp inbox, bulk SMS campaigns | Simulator only — no real WhatsApp/SMS sending yet |
| Live tracking map, presence, billing/payment | Sample/placeholder UI |
| Walkie-talkie | Placeholder — needs realtime voice (WebRTC/SFU) infrastructure |
| Field update photo + location (app 0.4.0) | Real capture, syncs to server or queues offline |
| Firebase | Not connected (no credentials); server is the data source, data layer is Firebase-ready |

## Pilot features

- **Background sync.** A 15-minute periodic job, a sync shortly after each call ends, and re-arm after reboot. Only calls newer than the last-synced timestamp are sent (the first sync looks back at most 7 days), the office-SIM filter is applied at query time, and failed batches sit in an offline queue file that retries on the next sync. The app includes a battery-optimisation exemption button plus Bangla/English autostart guidance for Xiaomi, Oppo, Realme, Vivo and Samsung phones.
- **Workspace + staff invite.** One business never sees another's calls. `POST /api/workspaces` returns an admin token (shown once, stored sha256-hashed); the admin creates single-use invite codes; staff join with a code and get a staff token. Posting calls requires a staff token, reads are workspace-scoped, and dedupe is per workspace.
- **Telegram missed-call alert.** The admin saves a Telegram bot token + chat ID in the dashboard; the token lives only in the server's `data.json` and is never shown back. Each new missed call (last 24 hours, so a first history sync cannot flood) sends the manager the staff name, number and time. Unconfigured workspaces skip alerts silently.

### Telegram setup (your own bot)

1. In Telegram, open **@BotFather**, send `/newbot`, and follow the prompts. BotFather gives you a bot token.
2. Start a chat with your new bot (or add it to a group) and send it any message.
3. Open `https://api.telegram.org/bot<YOUR_TOKEN>/getUpdates` in a browser and copy the `chat.id` value — that is your chat ID.
4. On the dashboard, connect with the admin token and save the bot token + chat ID under "Telegram missed-call alert".
5. Make a missed call to a staff office SIM; the alert should arrive after the next sync.

For testing without sending anything, run the server with `TELEGRAM_DRY_RUN=1` — it logs the message it would have sent.

## Architecture

- `app/` — Android companion app in plain Java, no AndroidX. Permissions: `READ_CALL_LOG`, `READ_PHONE_STATE`, `INTERNET`, `RECEIVE_BOOT_COMPLETED`, `REQUEST_IGNORE_BATTERY_OPTIMIZATIONS` (no foreground service). Office-SIM filtering happens at query time, before anything is shown or sent.
- `index.html` — self-contained manager dashboard, no external dependencies. Sample mode by default, workspace setup, staff list + per-staff view, invite generation, Telegram settings, JSON import, callback board with claim state, staff filter, leaderboard.
- `server.js` — zero-dependency Node server: workspaces, invites, token auth, workspace-scoped calls/staff, Telegram alerts, and it serves the dashboard. Data lives in `data.json` next to it.
- `tests/` — logic tests (callback detection, stats, leaderboard, dedupe, import parsing) plus server tests (workspace/invite/auth scoping, per-workspace dedupe, Telegram message format and dry-run).
- `callproof-pilot.apk` — signed pilot build, version 0.4.0, install directly (sideload, not on Google Play).

## Run it

Dashboard only: open `index.html`, or try the live demo above.

With the sync server:

```bash
node server.js
# dashboard at http://localhost:8787 — create a workspace there,
# then invite staff and give them the server URL + invite code
```

Tests:

```bash
node tests/test.js
node tests/server.test.js
```

Build the APK (needs JDK 17 and Android SDK platform/build-tools 34):

```bash
./build.sh
```

The same build runs in GitHub Actions via `.github/workflows/build-apk.yml`.

## Install the app

1. Copy `callproof-pilot.apk` to the phone and tap it. Allow install from that source when asked.
2. Open CallProof BD and grant call log and phone permissions.
3. Select the office SIM and check the list against the phone's real call log. Confirm personal SIM calls are absent.
4. Enter the server URL and the invite code from your manager, and join the workspace.
5. Tap the battery button and allow unrestricted battery, then follow the in-app autostart guidance for the phone brand. Background sync runs from then on; Sync now and JSON export remain available.

## Honest pilot limits

This is a pilot build for a small team, not a finished product.

- Background sync reliability varies by phone brand. Aggressive OEM battery managers can still delay or kill background work; the in-app autostart/battery guidance helps, but each pilot handset brand needs a real check, and manual Sync now remains the fallback.
- The server needs real hosting with HTTPS in front of it before a pilot. Tokens travel as bearer headers, so plain HTTP on the open internet is not safe; `data.json` is a single file with no backup or multi-process safety.
- Telegram alerts need your own bot (BotFather steps above). No bot configured means no alerts, silently.
- The APK is sideloaded, not on Google Play, and staff onboarding is manual: install, permissions, office-SIM pick, invite code, battery settings.
- Admin and staff tokens are shown once and cannot be recovered; losing the admin token means starting a new workspace.
- No call recording, no WhatsApp inbox, no AI voice yet.
- SIM identification must be verified on each pilot handset brand before trusting the filter in production.

## Roadmap after pilot

1. Callback assignment and per-number notes / lead stage inside the dashboard.
2. Proper hosting story: HTTPS, backups, token reset.
3. Bangla AI summary of the day, then WhatsApp follow-up and AI voice callback for missed calls.

Built by Yeasin Ahammed, product manager in Dhaka. More at https://yeasinahammed.com/ and consulting at https://yeasinahammed.com/consulting/
