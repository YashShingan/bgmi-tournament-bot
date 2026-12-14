# Manual Discord & End-to-End Test Checklist

Run through these checks in your test Discord server once the bot is running and `/panel` is deployed:

- [ ] **Create Tournament**: Staff clicks **Create Tournament** on the staff panel and creates an active tournament + Stage 1.
- [ ] **Verification Flow**: Two test users click **Verify BGMI ID** and submit BGMI UID + IGN.
- [ ] **Staff Verification Approval/Rejection**: Staff opens **Verification Queue**, approves one user and rejects the other. Verify the rejected user cannot create a team.
- [ ] **Team Creation**: Approved user clicks **Create Team**, enters team name and tag, and sees their team dashboard.
- [ ] **Team Invitations**: Captain uses the user-select menu to invite the second verified user; target user clicks **Accept** (via DM or **My Team**).
- [ ] **Duplicate BGMI UID Check**: A user attempts to verify with an already-registered BGMI UID and is rejected.
- [ ] **Single Team Constraint**: A user already on a team cannot join or be invited to a second team in the same tournament.
- [ ] **Roster Finalization & Lock**: Captain clicks **Finalize Roster**, sees the confirmation prompt, and clicks **Confirm Lock**.
- [ ] **Server-Side Lock Enforcement**: Clicking old **Add/Remove/Finalize** buttons on an earlier ephemeral message is rejected server-side after lock.
- [ ] **Role & Nickname Sync**: Outbox creates `TEAM | <TAG>`, assigns it to roster members, and updates nicknames according to `NICKNAME_POLICY` (or posts a clear role-hierarchy warning in `STAFF_CHANNEL_ID` for server owner / higher-ranked members).
- [ ] **Generate Day Plan (SPLIT Mode)**: With at least 40 dummy locked teams, staff generates a day plan in `SPLIT` mode and verifies lobbies are created in groups of 20.
- [ ] **Publish Schedule**: Staff clicks **Publish Schedule**, enters the date and `PUBLISH`, and confirms draft matches become `PUBLISHED`.
- [ ] **Room Credentials**: Staff clicks **Lobby Credentials**, picks a published match, and enters Room ID + Password (verify password is redacted in **Audit Log**).
- [ ] **Ephemeral Lobby Card**: Player clicks **My Schedule**, selects the match, and sees an ephemeral Lobby Card with Room ID, Password, Discord nickname, exact expected match name, and BGMI UID.
- [ ] **Upload Results**: Staff clicks **Upload Results**, picks a match, and pastes `TAG,rank,kills` rows for all teams in that match.
- [ ] **Result Validation**: Submitting a duplicate rank, unknown tag, or missing team is rejected with a clear error.
- [ ] **Publish Results**: Staff clicks **Publish Results** and publishes the draft result set.
- [ ] **Results & Standings Visibility**: Players click **My Results** and **Standings** and see only published values (no draft results).
- [ ] **Advance Bracket**: Staff clicks **Advance Bracket**, enters top N and next stage name, types `ADVANCE`, and confirms `QUALIFIED` / `ELIMINATED` rows are created and roles are synced.
- [ ] **Eliminated Account Permissions**: Eliminated test account can view **Brackets** but cannot open active lobby cards.
- [ ] **Two-Tier Permissions**: A Mod-only user (`STAFF_ROLE_ID` without `Manage Server`) can approve verifications, generate/publish schedules, and upload/publish results, while Admin-only buttons (`Bot Settings`, `Manage Teams`, `Edit Matches`, `Amend Results`, `Advance Bracket`) are blocked cleanly.
- [ ] **In-Discord Bot Settings**: Admin configures **Staff Channel**, **Public Announcements Channel**, **Roles**, **Scoring**, and **Auto-Post** via **Bot Settings (Admin)** without restarting containers.
- [ ] **Guided Staff Panel & Interactive Guide**: Click **▶ Run Next Step** on the 6-button Staff Hub and verify it opens the exact next tool (Bot Settings -> Create Tournament -> Verify Queue -> Plan Lobbies -> Publish Day -> Room ID/Pass -> Upload/Publish Scores); test all 4 private phase drawers (**1. Setup**, **2. Players**, **3. Lobbies**, **4. Scores & Bracket**) and **▶ Open Step Tool** inside `/guide`.
- [ ] **Visual Bracket Diagrams (Discord PNG + Web `/brackets`)**: Open **Brackets & Diagram** in Discord and post **Public Brackets** to verify `bracket-diagram.png` renders stage columns, lobbies, and curved connectors; open `http://localhost:3000/brackets` and `http://localhost:3000/overlay?mode=bracket&bg=dark` and click a lobby card to inspect slots.
- [ ] **Team & Match/Result Overrides**: Admin tests **Manage Teams** (Unlock Roster -> Remove Member / Disband Team / Verify Override), **Edit Matches** (Reschedule / Delete), and **Amend Results** (overwrite published score with `AMEND` + audit entry).
- [ ] **Bulk Verify & Check-In**: Mod uses multi-select / **Approve All** in **Verify Queue**; player taps **Check In Ready** on their Lobby Card and staff sees `✅ Checked In` count in **Brackets** and **Edit Matches**.
- [ ] **CSV Export & Tournament Finale**: Staff clicks **Export CSV** in **Brackets** and **Audit Log** to download `.csv` files; Admin clicks **Finish Event (Admin)** in **Brackets** (`FINISH`) to archive the tournament and post the `🥇🥈🥉` podium.
- [ ] **Live Stream & OBS Overlays**: Admin sets **Stream URL** in **Bot Settings**, opens `http://localhost:3000/studio` (scene builder & copyable URLs), `http://localhost:3000/standings`, `http://localhost:3000/casters`, `http://localhost:3000/overlay?mode=hud`, `http://localhost:3000/overlay?mode=match_result`, `http://localhost:3000/overlay?mode=leaderboard&lobby=A&cutline=12`, `http://localhost:3000/overlay?mode=fraggers`, and `http://localhost:3000/overlay?mode=podium`, confirming SSE updates trigger automatically (`GET /api/stream`) without exposing room passwords or player UIDs.
- [ ] **Player `/status`, Leave/Disband Team & Admin Transfer Captain**: Player runs `/status` to see verification, team, and next match check-in state; unlocked non-captain uses **Leave Team** (removes `TEAM | <TAG>` role cleanly); captain can **Disband Team** on draft teams; Admin uses **Transfer Captain** inside **Manage Teams**.
- [ ] **Pre-Filled Result CSV & JSON Backup/Restore**: Staff selects a match in **Upload Results** and confirms assigned team tags (`TAG,,`) or `DRAFT` rows prefill automatically; test `npm run backup` and `npm run restore -- backups/<file>.json --yes`.
- [ ] **Auto Threads, Check-In Ping & Team Swap**: Admin enables **Auto-Threads**, publishes schedule, tests **Ping Unchecked** and **Swap Team** in **Edit Matches**, and confirms **2-Person Review** blocks self-publishing when enabled.
- [ ] **Webhook Idempotency**: Sending a duplicate Google Forms `responseId` to `POST /webhooks/forms` returns `200` and does not create a second `pending_registrations` row.
- [ ] **Strict Channel Separation & 1-Message Ephemeral Workspaces**: Post Member Hub (`/panel type:member`) in `#tournaments` and Staff Control Center (`/panel type:staff`) in `#staff` (confirm `/panel type:both` blocks same-channel posting). Have two staff members click buttons simultaneously or run `/staff`: verify each user gets their own private ephemeral workspace that updates the **same 1 message in-place** on subsequent clicks without altering the pinned channel launcher.
- [ ] **Web Staff Admin Portal (`/admin`)**: Click **🌐 Web Admin** -> **Open Web Admin Portal**, verify `http://localhost:3000/admin` signs in via `/admin/auth?token=...` (`HttpOnly` cookie), confirm unauthenticated `curl http://localhost:3000/admin` returns `401`, and test tab switching + live mutations across Overview, Players, Lobbies, Scores, and Settings.
