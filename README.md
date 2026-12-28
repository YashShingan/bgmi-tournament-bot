# BGMI Tournament Discord Bot

A self-hosted Discord bot and PostgreSQL workflow engine for running multi-stage BGMI (Battlegrounds Mobile India) tournaments directly inside Discord.

Players verify their BGMI UID/IGN, form and lock rosters, view schedules and private ephemeral Lobby Cards, track published results/standings, and progress across tournament stages — while staff manage approvals, day plans (`FIXED` or `SPLIT` lobbies), room credentials, result uploads, bracket advancement, and audit logs from a dedicated staff panel.

---

## Key Features

- **Live Stream & OBS Broadcast Suite:** Interactive **OBS Broadcast Studio Room** (`GET /studio` scene builder + live preview), transparent OBS Browser Source overlays (`GET /overlay?mode=hud|bracket|match_result|leaderboard|podium|fraggers|ticker|lobby`, supporting `&lobby=`, `&cutline=`, `&accent=`, and `&stageId=`), live public spectator portal (`GET /standings` with stage tabs), **Visual Bracket Progression Diagram** (`GET /brackets`), **Caster Prep Sheet** (`GET /casters` with live match countdowns & check-in progress), real-time SSE push updates (`GET /api/stream`), sanitized `GET /api/live` & `GET /api/brackets` JSON feeds, and configurable **Watch Live Stream** buttons on Discord public boards.
- **Authenticated Web Staff Admin Portal (`GET /admin`):** 1-click **Web Admin** magic-link button in Discord opens a browser dashboard signed with a 12-hour `HttpOnly` HMAC-SHA256 cookie (`/admin/auth`), letting staff & admins manage verification queues, lobbies, single/batch room credentials, match results CSV, point penalties/bonuses, bracket advancement, and settings on a desktop table UI.
- **Modular Discord Architecture & Native Components v2 UI:** Clean domain-separated handlers (`src/handlers/player.js`, `src/handlers/staff-ops.js`, `src/handlers/staff-settings.js`, `src/handlers/staff-overrides.js`, `src/workers/outbox-reminders.js`) powering decluttered **Components v2** cards, a 3-tab Bot Settings panel, 1-message per-user ephemeral workspaces (`/panel` + `/staff`), captain **Team Join Codes** (`Join with Code`), **Batch Room Credentials** (`DAY:` / `LOBBY:` / `ALL_UNSET`), and **Score Adjustments** (`team_adjustments`).
- **WWCD (`🍗`) & Tie-Breaker Leaderboards:** Standings track Matches Played, WWCD (`rank = 1`), Placement Points, Kill Points, and official BGMI tie-breakers.
- **Player Reminders, Auto Lobby Threads & No-Show Swap:** T-15 and T-5 alerts ping assigned `TEAM | <TAG>` roles; optional auto-created Discord lobby threads (`auto_threads`); **Ping Unchecked** and 2-step **Swap Team** for no-shows.
- **Security & Two-Person Result Review:** `room_password` is encrypted at rest with AES-256-GCM; optional **2-Person Review** blocks self-publishing scores; optional scoreboard screenshot proof URL on uploads; 1-click **Auto-Stage Team** from Google Forms `Import Queue`.
- **Guided Components v2 UI & Staff Guide:** Clean section-grouped Member & Staff panels (`/panel`) with live status counts, next-step hints, and interactive player/staff guides.
- **In-Discord Bot Settings (`guild_settings`):** Admins (`Manage Server`) configure Staff/Public channels, Discord roles, scoring points, timezone, and roster defaults directly inside Discord without touching `.env`.
- **Two-Tier Mod vs Admin Controls:** Mods (`STAFF_ROLE_ID`) handle queues, schedules, credentials, draft/publish results, and public boards; Admins (`Manage Server`) also manage Settings, Team/Roster overrides (Unlock/Remove/Disband/Verify Override), Schedule/Result amendments, and Bracket Advancement.
- **Full Stage & Lobby Brackets + Auto-Broadcasts:** Both players and staff can inspect stages, lobbies, slotted teams, and qualification outcomes; staff can post or auto-publish Schedule, Standings, and Brackets boards to a public channel.
- **Bulk Verification & Large-Tournament Paging:** Multi-select and page-level **Approve All / Reject All** in `Verify Queue`, plus `← Prev / Next →` pagination across Teams, Matches, Credentials, Results, and Brackets (supports 40–100+ teams cleanly).
- **Match Check-In & Map Rotation:** Players click **Check In Ready** on their Lobby Card (`match_teams.check_in_status`); staff view live ready counts (`✅ X/Y ready`) in **Brackets** and **Edit Matches**. Configurable map rotation (`Erangel,Miramar,Sanhok,Erangel`) tags matches automatically.
- **CSV Exports & Tournament Finale:** Download stage lobbies, standings, and audit logs as `.csv` attachments right inside Discord (`Export CSV`), and crown champions with **Finish Event** (`🥇🥈🥉` public podium).
- **In-Discord Registration & Verification:** Players submit BGMI UID + exact IGN via modal (`Verify BGMI ID`); staff approve or reject in `Verification Queue`, triggering automatic `Verified` role sync.
- **Team & Roster Locking:** Verified captains create teams, invite verified teammates, and lock rosters (`roster_snapshots`) with deterministic nickname formatting (`[TAG] IGN` or `IGN`) and automatic `TEAM | <TAG>` role creation.
- **Automated Lobby Generation (`FIXED` & `SPLIT`):** Generates match days for eligible locked teams (chunked by `TEAMS_PER_MATCH`, default 20) as `DRAFT` matches until published.
- **Private Ephemeral Lobby Cards & Reminders:** Players fetch Room ID, Password, slot, and exact expected match name privately via `My Schedule`; background loops post T-15 and T-5 reminders to `STAFF_CHANNEL_ID`.
- **Validated Scoring & Bracket Advancement:** Staff upload `TAG,rank,kills` CSV rows (validated for duplicate tags/ranks and full lobby coverage), publish results, and advance top `N` teams to the next round with automatic `Qualified` / `Eliminated` role sync.
- **Transactional Outbox & Audit Trail:** Role/nickname Discord API actions run reliably via `outbox_jobs` (`FOR UPDATE SKIP LOCKED` + exponential backoff), and staff actions are logged to `audit_log` with `room_password` redacted.
- **Optional Google Forms Webhook:** `POST /webhooks/forms` verifies HMAC-SHA256 signatures from `apps-script.gs` and stages submissions into `pending_registrations` for staff review.

---

## Architecture Overview

```mermaid
flowchart TB
  subgraph Discord["Discord Server"]
    Member["Players & Captains (Member Panel)"]
    Staff["Tournament Staff (Staff Panel)"]
    Channels["Roles, Nicknames & Staff Channel"]
  end

  subgraph App["Node.js 20 Bot Container (src/index.js)"]
    GW["Discord.js Gateway Client (InteractionCreate)"]
    HTTP["Express HTTP Server (:3000 /health & /webhooks/forms)"]
    Outbox["Outbox Worker (5s interval)"]
    Remind["Reminder Worker (30s interval)"]
  end

  subgraph DB["PostgreSQL 16 (db)"]
    Tables[("12 Tables: tournaments, players, teams, matches, results, outbox_jobs, audit_log...")]
  end

  Forms["Optional Google Forms (apps-script.gs)"] -->|"POST /webhooks/forms (HMAC-SHA256)"| HTTP
  Member -->|"Buttons / Selects / Modals"| GW
  Staff -->|"Buttons / Selects / Modals"| GW
  GW <-->|"Transactions & Queries"| Tables
  HTTP -->|"Insert pending_registrations"| Tables
  Outbox <-->|"SKIP LOCKED Jobs"| Tables
  Remind <-->|"Published Matches + match_reminders"| Tables
  Outbox -->|"Create Roles, Assign Roles, Set Nicknames"| Channels
  Remind -->|"T-15 & T-5 Embeds"| Channels
```

## End-to-End Tournament Workflow

```mermaid
flowchart LR
  S1["Staff: Create Tournament"] --> P1["Player: Verify BGMI ID"]
  P1 --> S2["Staff: Verification Queue"]
  S2 -->|Approve| P2["Captain: Create Team & Invite"]
  P2 --> P3["Captain: Finalize & Confirm Lock"]
  P3 --> O1["Outbox: Team Role + Nicknames"]
  P3 --> S3["Staff: Generate Day Plan"]
  S3 --> S4["Staff: Publish Schedule"]
  S4 --> S5["Staff: Set Lobby Credentials"]
  S5 --> P4["Player: Ephemeral Lobby Card"]
  P4 --> S6["Staff: Upload & Publish Results"]
  S6 --> P5["Players: My Results & Standings"]
  S6 --> S7["Staff: Advance Bracket"]
  S7 --> O2["Outbox: Qualified / Eliminated Roles"]
```

> Explore every flow in detail:
> - **Animated Staff How-To Guide:** Open [docs/staff-guide.html](./docs/staff-guide.html) locally in any web browser (or run `/guide` in Discord).
> - **Detailed Mermaid Diagrams:** [docs/WORKFLOW.md](./docs/WORKFLOW.md)
> - **Interactive Browser Visualizer:** Open [docs/workflow-visualizer.html](./docs/workflow-visualizer.html) locally in any web browser.

---

## Quickstart: Run Locally with Docker Desktop (Windows / macOS / Linux)

### 1. Prerequisites
- **Docker Desktop** (or Docker Engine + Docker Compose v2)
- A **Discord Application & Bot** configured per [DISCORD_SETUP.md](./DISCORD_SETUP.md)

### 2. Configure Environment Variables
Copy `.env.example` to `.env` and fill in your values (never commit `.env`):

```powershell
Copy-Item .env.example .env
```

Required keys in `.env` for Docker Compose:
- `DISCORD_TOKEN`, `DISCORD_CLIENT_ID`, `DISCORD_GUILD_ID`
- `POSTGRES_PASSWORD` and matching `DATABASE_URL=postgres://bgmi:<password>@db:5432/bgmi`
- Role & channel IDs: `STAFF_ROLE_ID`, `VERIFIED_ROLE_ID`, `QUALIFIED_ROLE_ID`, `ELIMINATED_ROLE_ID`, `BRACKET_VIEWER_ROLE_ID`, `STAFF_CHANNEL_ID`
- Leave `PUBLIC_URL` and `FORMS_WEBHOOK_SECRET` blank unless configuring the optional Google Forms webhook.

### 3. Build, Migrate, Deploy Commands & Start
```powershell
docker compose config
docker compose up -d --build
docker compose exec bot npm run migrate
docker compose exec bot npm run deploy
```

Verify the bot is running:
```powershell
curl.exe -fsS http://localhost:3000/health
docker compose logs -f bot
```

### Testing Solo with Demo Teams & Unit Tests
```powershell
npm test
docker compose exec bot npm run backup                            # Exports all 16 tables to gitignored backups/
docker compose exec bot npm run restore -- backups/<file>.json --yes  # Restores a JSON snapshot atomically
docker compose exec bot npm run seed:demo   # Seeds 40 locked [DM01]..[DM40] teams into active tournament
docker compose exec bot npm run seed:clean  # Removes all demo teams when finished
```

Then run `/panel` in your Discord member channel and follow [TEST_CHECKLIST.md](./TEST_CHECKLIST.md) to test every feature end-to-end.

---

## Optional Google Forms Integration

Google Forms submissions do **not** prove Discord identity; they are queued in `pending_registrations` for staff review (`Import Queue`), and players still verify and lock teams in Discord. See [FORMS_SETUP.md](./FORMS_SETUP.md) and [apps-script.gs](./apps-script.gs) for setup instructions.

If running on your local PC and you want Google Forms to reach your machine, expose port `3000` over HTTPS (e.g., Cloudflare Tunnel or ngrok) and set `PUBLIC_URL` + `FORMS_WEBHOOK_SECRET` in `.env`.

---

## Hosting Guide

Because `src/index.js` maintains a persistent **Discord Gateway WebSocket** connection and runs background `setInterval` workers (`processOutbox` every 5s, `sendReminders` every 30s), **serverless request-response hosts (such as Vercel Functions or AWS Lambda) cannot run this bot.**

| Option | Best For | Notes |
| --- | --- | --- |
| **Local PC + Docker Compose** | Trying out the bot & running scheduled weekend/evening tournaments | Zero cloud cost; turn containers on with `docker compose up -d` during events. |
| **PaaS with Docker (Railway / Fly.io)** | Always-on 24/7 hosting with minimal ops | Supports persistent Docker containers + managed Postgres + HTTPS URL for Google Forms webhook. |
| **Cloud VM / VPS (Oracle Cloud Free Tier, Hetzner, DigitalOcean)** | Low-cost or free 24/7 Docker Compose hosting | Run `docker compose up -d` directly on Linux with full control and persistent Postgres volume. |

---

## Privacy & Open-Source Hygiene

- **Never commit `.env`:** `.gitignore` excludes `.env`, `.env.*` (except `.env.example`), `node_modules/`, `pgdata/`, database backups (`backup*.sql`, `*.dump`), and logs.
- **No hardcoded IDs or tokens:** All Discord tokens, Guild IDs, Role IDs, DB passwords, and webhook secrets load from environment variables via [src/config.js](./src/config.js).
- **Redacted audit logs:** `room_password` is automatically stored as `[REDACTED]` in `audit_log` snapshots.

---

## Repository Structure

```text
.
├── src/
│   ├── index.js               # Discord interactions, Express server, outbox & reminder workers
│   ├── config.js              # Environment parsing & startup validation
│   ├── crypto.js              # AES-256-GCM room password encryption/decryption
│   ├── settings.js            # Per-guild live settings merged over .env defaults
│   ├── shared.js              # Shared helpers, DB lookups, permissions & CSV scoring
│   ├── migrate.js             # Executes schema.sql against PostgreSQL
│   ├── deploy-commands.js     # Registers /panel, /guide, and /status guild slash commands
│   ├── backup.js              # Exports all PostgreSQL tables to gitignored backups/
│   ├── restore.js             # Restores a JSON snapshot into PostgreSQL atomically (--yes)
│   ├── seed-demo.js           # Optional CLI helper to seed/clean [DMxx] test teams
│   ├── ui/
│   │   ├── panels.js          # Slim Guided Staff Hub, 4 phase workspaces, Member panel & guides
│   │   ├── bracket-diagram.js # Stage progression tree SVG + @resvg/resvg-js PNG renderer
│   │   └── brackets.js        # Discord Brackets viewer (+ PNG diagram), CSV exports & public boards
│   ├── web/
│   │   └── broadcast.js       # OBS overlays (/overlay), Studio (/studio), Brackets (/brackets), Spectator (/standings), Casters (/casters), SSE & /api/live
│   └── handlers/
│       └── staff-admin.js     # Bot Settings, Team Manager, Match/Result Overrides & Public Post
├── tests/
│   └── core.test.js           # Built-in node --test unit test suite
├── docs/
│   ├── WORKFLOW.md            # Detailed Mermaid workflow & ER diagrams
│   ├── staff-guide.html       # Animated offline How-To Guide & CSV tester for staff
│   └── workflow-visualizer.html  # Offline interactive HTML workflow explorer
├── schema.sql                 # PostgreSQL 16 schema (16 tables)
├── apps-script.gs             # Optional Google Forms HMAC-SHA256 webhook script
├── Dockerfile                 # Node 20 Alpine production image
├── docker-compose.yml         # Postgres 16 + Bot services
├── DISCORD_SETUP.md           # Discord Developer Portal & server role setup
├── FORMS_SETUP.md             # Optional Google Forms webhook setup
├── TEST_CHECKLIST.md          # End-to-end verification checklist
├── .env.example               # Safe environment template
└── LICENSE                    # MIT License
```

## License

MIT — see [LICENSE](./LICENSE).
