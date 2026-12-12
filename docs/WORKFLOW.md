# BGMI Tournament Bot — Detailed Workflows

This document maps every interaction, background worker, HTTP webhook, and database table implemented in [src/index.js](../src/index.js) and [schema.sql](../schema.sql).

For an interactive clickable version, open [workflow-visualizer.html](./workflow-visualizer.html) in a browser.

---

## 1. System Architecture

```mermaid
flowchart TB
  subgraph Discord["Discord Guild"]
    Panel["Member & Staff Panels (/panel)"]
    Roles["Guild Roles (Verified, TEAM | TAG, Qualified, Eliminated, Bracket Viewer)"]
    Nicks["Member Nicknames ([TAG] IGN or IGN)"]
    StaffCh["Staff Channel (Warnings & T-15 / T-5 Reminders)"]
  end

  subgraph Bot["Node.js 20 Service (src/index.js)"]
    Router["Interaction Router (Button / Select / Modal / Command)"]
    Express["Express Server (:3000)"]
    Outbox["Outbox Worker (every 5s, batch 5)"]
    Reminders["Reminder Worker (every 30s)"]
  end

  subgraph Postgres["PostgreSQL 16"]
    DB[("bgmi database (12 tables)")]
  end

  GForms["Google Forms (apps-script.gs)"] -->|"POST /webhooks/forms + x-bgmi-signature"| Express
  Panel -->|"InteractionCreate"| Router
  Router <-->|"tx() / q() / one()"| DB
  Express -->|"INSERT pending_registrations"| DB
  Outbox <-->|"SELECT FOR UPDATE SKIP LOCKED"| DB
  Reminders <-->|"matches + match_reminders"| DB
  Outbox -->|"Discord REST"| Roles
  Outbox -->|"Discord REST"| Nicks
  Outbox -->|"Failure / Hierarchy Warning"| StaffCh
  Reminders -->|"T15 / T5 Embeds"| StaffCh
```

---

## 2. Player Verification & Team Roster Flow

```mermaid
stateDiagram-v2
  [*] --> Unregistered
  Unregistered --> PENDING : "Member clicks Verify BGMI ID (modal:verify)"
  PENDING --> VERIFIED : "Staff approves (staff:verify_action)"
  PENDING --> REJECTED : "Staff rejects (staff:verify_action)"
  REJECTED --> PENDING : "Player resubmits Verify BGMI ID"
  VERIFIED --> TeamDraft : "Captain clicks Create Team (modal:create_team)"
  TeamDraft --> TeamDraft : "Invite verified player (team:invite_select:) / Accept (invite:accept:)"
  TeamDraft --> RosterLocked : "Captain clicks Finalize Roster -> Confirm Lock (team:finalize_confirm:)"
  RosterLocked --> [*] : "roster_snapshots frozen + Outbox creates TEAM | TAG & syncs nicknames"
```

### Key Safeguards Enforced Server-Side
- **Unique BGMI UID per guild:** `players` enforces `UNIQUE (guild_id, bgmi_uid)` so two Discord accounts cannot claim the same BGMI UID.
- **Single team per tournament:** `team_members` and `roster_snapshots` both enforce `UNIQUE (tournament_id, discord_user_id)`.
- **Stale button protection:** `team:finalize_confirm:` locks the `teams` row with `FOR UPDATE` and rejects any post-lock invite/remove/finalize clicks.
- **Role hierarchy safety:** If a member is the server owner or outranks the bot role, `ASSIGN_TEAM_ROLES_AND_NICKNAMES` logs a warning to `STAFF_CHANNEL_ID` instead of failing the whole roster.

---

## 3. Tournament Lifecycle (Staff & Player Sequence)

```mermaid
sequenceDiagram
  autonumber
  actor Staff
  actor Captain
  actor Player
  participant Bot as "Discord Bot"
  participant DB as "PostgreSQL"
  participant Outbox as "Outbox Worker"

  Staff->>Bot: "Create Tournament (modal:create_tournament)"
  Bot->>DB: "INSERT tournaments (ACTIVE) + stages (Round 1)"

  Player->>Bot: "Verify BGMI ID (modal:verify)"
  Bot->>DB: "UPSERT players (PENDING)"
  Staff->>Bot: "Verification Queue -> Approve"
  Bot->>DB: "UPDATE players (VERIFIED) + enqueue ASSIGN_VERIFIED_ROLE"
  Outbox-->>Player: "Assign VERIFIED_ROLE_ID"

  Captain->>Bot: "Create Team + Invite Verified Teammates"
  Player->>Bot: "Accept Invite (invite:accept:)"
  Captain->>Bot: "Finalize Roster -> Confirm Lock"
  Bot->>DB: "Lock team + INSERT roster_snapshots + enqueue ASSIGN_TEAM_ROLES_AND_NICKNAMES"
  Outbox-->>Captain: "Create TEAM | TAG role & update nicknames"

  Staff->>Bot: "Generate Day Plan (FIXED or SPLIT)"
  Bot->>DB: "INSERT matches (DRAFT) + match_teams"
  Staff->>Bot: "Publish Schedule (confirm PUBLISH)"
  Bot->>DB: "UPDATE matches SET status = PUBLISHED"
  Staff->>Bot: "Lobby Credentials (Room ID + Password)"
  Bot->>DB: "UPDATE matches + audit_log (password REDACTED)"

  Player->>Bot: "My Schedule -> Select Match"
  Bot-->>Player: "Ephemeral Lobby Card (Room ID, Pass, Slot, Expected Match Name)"

  Staff->>Bot: "Upload Results (TAG,rank,kills CSV)"
  Bot->>DB: "INSERT results (DRAFT)"
  Staff->>Bot: "Publish Results"
  Bot->>DB: "UPDATE results SET status = PUBLISHED"
  Player->>Bot: "My Results / Standings"
  Bot-->>Player: "Published scores & tie-broken standings"

  Staff->>Bot: "Advance Bracket (top N + confirm ADVANCE)"
  Bot->>DB: "Close Stage, INSERT Round N+1, INSERT qualifications, enqueue SYNC_QUALIFICATION_ROLES"
  Outbox-->>Player: "Assign QUALIFIED_ROLE_ID or ELIMINATED_ROLE_ID + BRACKET_VIEWER_ROLE_ID"
```

---

## 4. Asynchronous Outbox & Reminder Loops

```mermaid
flowchart LR
  subgraph OutboxLoop["Outbox Loop (every 5s + immediate kick)"]
    Pick["Pick up to 5 PENDING jobs (FOR UPDATE SKIP LOCKED)"] --> Run["Execute Job"]
    Run -->|"ASSIGN_VERIFIED_ROLE"| J1["Add/Remove VERIFIED_ROLE_ID"]
    Run -->|"ASSIGN_TEAM_ROLES_AND_NICKNAMES"| J2["Create TEAM | TAG role + Assign + Set Nickname"]
    Run -->|"SYNC_QUALIFICATION_ROLES"| J3["Apply Qualified / Eliminated + Bracket Viewer roles"]
    J1 & J2 & J3 -->|Success| Done["Mark DONE"]
    J1 & J2 & J3 -->|Error| Retry{"attempts + 1 >= 5?"}
    Retry -->|No| Backoff["Set PENDING + backoff min(attempts*2, 30)m"]
    Retry -->|Yes| Failed["Mark FAILED + notifyStaff()"]
  end

  subgraph ReminderLoop["Reminder Loop (every 30s)"]
    Scan["Query PUBLISHED matches within next 16 min"] --> Window{"Minutes left?"}
    Window -->|"14..15 min"| T15["INSERT match_reminders (kind = T15)"]
    Window -->|"4..5 min"| T5["INSERT match_reminders (kind = T5)"]
    T15 & T5 -->|"ON CONFLICT DO NOTHING"| Post["Post embed to STAFF_CHANNEL_ID"]
  end
```

---

## 5. Optional Google Forms Webhook Flow

```mermaid
flowchart LR
  GF["Google Form Submit"] --> AS["apps-script.gs (onFormSubmit)"]
  AS -->|"Sign raw JSON with HMAC-SHA256"| Hook["POST /webhooks/forms (x-bgmi-signature)"]
  Hook --> SigCheck{"timingSafeEqual valid?"}
  SigCheck -->|No| R401["401 Unauthorized"]
  SigCheck -->|Yes| Insert["INSERT pending_registrations ON CONFLICT (form_response_id) DO NOTHING"]
  Insert -->|"New row"| Notify["notifyStaff() -> Use Import Queue"]
  Insert -->|"Duplicate"| Dedup["200 OK (deduplicated: true)"]
  Notify --> Review["Staff: Import Queue (View / Approve / Reject)"]
  Review --> Note["Players still verify UID/IGN & lock team in Discord"]
```

---

## 6. PostgreSQL Schema Entity-Relationship Diagram

```mermaid
erDiagram
  tournaments ||--o{ teams : has
  tournaments ||--o{ stages : has
  teams ||--o{ team_members : contains
  teams ||--o{ team_invites : sends
  teams ||--o{ roster_snapshots : freezes
  stages ||--o{ matches : schedules
  stages ||--o{ qualifications : produces
  matches ||--o{ match_teams : assigns
  teams ||--o{ match_teams : plays_in
  matches ||--o{ results : records
  teams ||--o{ results : scores
  matches ||--o{ match_reminders : triggers

  tournaments {
    text id PK
    text guild_id
    text name
    text status
    int team_size
    int max_subs
    text nickname_policy
  }
  players {
    text guild_id PK
    text discord_user_id PK
    text bgmi_uid UK
    text ign
    text verification_status
  }
  teams {
    text id PK
    text tournament_id FK
    text tag
    text name
    bool roster_locked
    text role_id
  }
  stages {
    text id PK
    text tournament_id FK
    int round_number
    text name
    text status
  }
  matches {
    text id PK
    text stage_id FK
    date day_date
    int match_number
    text lobby_name
    text status
    text room_id
    text room_password
  }
  results {
    text match_id PK
    text team_id PK
    int rank
    int kills
    int total_points
    text status
  }
  guild_settings {
    text guild_id PK
    text staff_role_id
    text staff_channel_id
    text public_channel_id
    bool auto_announce
    text timezone
    int kill_points_per_kill
  }
```

---

## 7. Two-Tier Mod vs Admin Controls & In-Discord Settings

- **Live Guild Settings (`guild_settings`):** Admins (`Manage Server`) update channels, roles, timezone, roster limits, scoring, and `auto_announce` inside Discord (`s:settings`). Every worker, permission check, and UI builder reads `getGuildSettings(guildId)` live without container restarts.
- **Full Stage & Lobby Brackets (`s:brackets`, `m:brackets`):** Displays stage history, lobby-by-lobby team assignments, live standings/qualifications, and supports one-click or automatic public board posting (`Schedule`, `Standings`, `Brackets`).
- **Admin Overrides (`s:manage_teams`, `s:edit_matches`, `s:amend_results`):** Admins can unlock rosters, remove members, disband teams, override player verification, reschedule/delete matches, and amend published results—all guarded by confirmation steps and logged to `audit_log`.
