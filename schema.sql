CREATE TABLE IF NOT EXISTS tournaments (
  id TEXT PRIMARY KEY,
  guild_id TEXT NOT NULL,
  name TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'ACTIVE',
  team_size INTEGER NOT NULL DEFAULT 4,
  max_subs INTEGER NOT NULL DEFAULT 1,
  nickname_policy TEXT NOT NULL DEFAULT 'TAG_IGN',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS tournaments_active_idx
  ON tournaments (guild_id, status);

CREATE TABLE IF NOT EXISTS players (
  guild_id TEXT NOT NULL,
  discord_user_id TEXT NOT NULL,
  bgmi_uid TEXT NOT NULL,
  ign TEXT NOT NULL,
  registration_token TEXT,
  verification_status TEXT NOT NULL DEFAULT 'PENDING',
  verified_at TIMESTAMPTZ,
  verified_by TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (guild_id, discord_user_id),
  UNIQUE (guild_id, bgmi_uid)
);

CREATE TABLE IF NOT EXISTS teams (
  id TEXT PRIMARY KEY,
  tournament_id TEXT NOT NULL REFERENCES tournaments(id) ON DELETE CASCADE,
  guild_id TEXT NOT NULL,
  name TEXT NOT NULL,
  tag TEXT NOT NULL,
  captain_discord_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'DRAFT',
  roster_locked BOOLEAN NOT NULL DEFAULT FALSE,
  locked_at TIMESTAMPTZ,
  locked_by TEXT,
  role_id TEXT,
  join_code TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tournament_id, tag),
  UNIQUE (tournament_id, name)
);

CREATE TABLE IF NOT EXISTS team_members (
  team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  tournament_id TEXT NOT NULL,
  discord_user_id TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'PLAYER',
  joined_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (team_id, discord_user_id),
  UNIQUE (tournament_id, discord_user_id)
);

CREATE TABLE IF NOT EXISTS team_invites (
  id TEXT PRIMARY KEY,
  team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  tournament_id TEXT NOT NULL,
  discord_user_id TEXT NOT NULL,
  invited_by TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'PENDING',
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  responded_at TIMESTAMPTZ
);

CREATE UNIQUE INDEX IF NOT EXISTS team_invites_pending_unique
  ON team_invites (team_id, discord_user_id)
  WHERE status = 'PENDING';

CREATE TABLE IF NOT EXISTS roster_snapshots (
  team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  tournament_id TEXT NOT NULL,
  discord_user_id TEXT NOT NULL,
  bgmi_uid TEXT NOT NULL,
  frozen_ign TEXT NOT NULL,
  discord_nickname TEXT NOT NULL,
  expected_match_name TEXT NOT NULL,
  role TEXT NOT NULL,
  frozen_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (team_id, discord_user_id),
  UNIQUE (tournament_id, discord_user_id)
);

CREATE TABLE IF NOT EXISTS stages (
  id TEXT PRIMARY KEY,
  tournament_id TEXT NOT NULL REFERENCES tournaments(id) ON DELETE CASCADE,
  round_number INTEGER NOT NULL,
  name TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'ACTIVE',
  teams_per_match INTEGER NOT NULL DEFAULT 20,
  matches_per_day INTEGER NOT NULL DEFAULT 3,
  qualification_rule JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tournament_id, round_number)
);

CREATE TABLE IF NOT EXISTS matches (
  id TEXT PRIMARY KEY,
  stage_id TEXT NOT NULL REFERENCES stages(id) ON DELETE CASCADE,
  tournament_id TEXT NOT NULL,
  day_date DATE NOT NULL,
  match_number INTEGER NOT NULL,
  lobby_name TEXT NOT NULL,
  scheduled_at TIMESTAMPTZ NOT NULL,
  status TEXT NOT NULL DEFAULT 'DRAFT',
  room_id TEXT,
  room_password TEXT,
  notes TEXT,
  thread_id TEXT,
  proof_url TEXT,
  published_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (stage_id, day_date, match_number, lobby_name)
);

ALTER TABLE matches ADD COLUMN IF NOT EXISTS thread_id TEXT;
ALTER TABLE matches ADD COLUMN IF NOT EXISTS proof_url TEXT;

CREATE INDEX IF NOT EXISTS matches_schedule_idx
  ON matches (status, scheduled_at);

CREATE TABLE IF NOT EXISTS match_teams (
  match_id TEXT NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
  team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  slot INTEGER NOT NULL,
  check_in_status TEXT NOT NULL DEFAULT 'PENDING',
  PRIMARY KEY (match_id, team_id),
  UNIQUE (match_id, slot)
);

CREATE TABLE IF NOT EXISTS results (
  match_id TEXT NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
  team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  rank INTEGER NOT NULL,
  kills INTEGER NOT NULL DEFAULT 0,
  placement_points INTEGER NOT NULL DEFAULT 0,
  kill_points INTEGER NOT NULL DEFAULT 0,
  total_points INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'DRAFT',
  submitted_by TEXT,
  published_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  published_at TIMESTAMPTZ,
  PRIMARY KEY (match_id, team_id),
  UNIQUE (match_id, rank)
);

CREATE INDEX IF NOT EXISTS results_published_idx
  ON results (status, match_id);

CREATE TABLE IF NOT EXISTS qualifications (
  stage_id TEXT NOT NULL REFERENCES stages(id) ON DELETE CASCADE,
  team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  tournament_id TEXT NOT NULL,
  next_stage_id TEXT,
  status TEXT NOT NULL,
  cumulative_points INTEGER NOT NULL DEFAULT 0,
  placement_points INTEGER NOT NULL DEFAULT 0,
  total_kills INTEGER NOT NULL DEFAULT 0,
  best_rank INTEGER,
  position INTEGER,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (stage_id, team_id)
);

CREATE TABLE IF NOT EXISTS pending_registrations (
  id TEXT PRIMARY KEY,
  guild_id TEXT,
  source TEXT NOT NULL DEFAULT 'GOOGLE_FORMS',
  form_response_id TEXT UNIQUE,
  token TEXT,
  raw_payload JSONB NOT NULL,
  status TEXT NOT NULL DEFAULT 'PENDING',
  validation_errors JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  reviewed_by TEXT,
  reviewed_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS audit_log (
  id TEXT PRIMARY KEY,
  guild_id TEXT NOT NULL,
  actor_discord_id TEXT,
  action TEXT NOT NULL,
  entity_type TEXT,
  entity_id TEXT,
  before JSONB,
  after JSONB,
  reason TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS audit_created_idx
  ON audit_log (guild_id, created_at DESC);

CREATE TABLE IF NOT EXISTS outbox_jobs (
  id TEXT PRIMARY KEY,
  type TEXT NOT NULL,
  payload JSONB NOT NULL,
  status TEXT NOT NULL DEFAULT 'PENDING',
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  completed_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS outbox_pending_idx
  ON outbox_jobs (status, next_attempt_at);

CREATE TABLE IF NOT EXISTS match_reminders (
  match_id TEXT NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  sent_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (match_id, kind)
);

CREATE TABLE IF NOT EXISTS guild_settings (
  guild_id TEXT PRIMARY KEY,
  staff_role_id TEXT,
  verified_role_id TEXT,
  qualified_role_id TEXT,
  eliminated_role_id TEXT,
  bracket_viewer_role_id TEXT,
  staff_channel_id TEXT,
  public_channel_id TEXT,
  auto_announce BOOLEAN NOT NULL DEFAULT TRUE,
  timezone TEXT,
  team_size INTEGER,
  max_subs INTEGER,
  teams_per_match INTEGER,
  matches_per_day INTEGER,
  nickname_policy TEXT,
  placement_points JSONB,
  kill_points_per_kill INTEGER,
  map_rotation TEXT,
  stream_url TEXT,
  auto_threads BOOLEAN NOT NULL DEFAULT FALSE,
  require_two_person_approval BOOLEAN NOT NULL DEFAULT FALSE,
  panel_member_channel_id TEXT,
  panel_member_message_id TEXT,
  panel_staff_channel_id TEXT,
  panel_staff_message_id TEXT,
  panel_staff_owner_id TEXT,
  updated_by TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE guild_settings ADD COLUMN IF NOT EXISTS map_rotation TEXT;
ALTER TABLE guild_settings ADD COLUMN IF NOT EXISTS stream_url TEXT;
ALTER TABLE guild_settings ADD COLUMN IF NOT EXISTS auto_threads BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE guild_settings ADD COLUMN IF NOT EXISTS require_two_person_approval BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE guild_settings ADD COLUMN IF NOT EXISTS panel_staff_owner_id TEXT;
ALTER TABLE pending_registrations ADD COLUMN IF NOT EXISTS guild_id TEXT;
ALTER TABLE teams ADD COLUMN IF NOT EXISTS join_code TEXT;

CREATE TABLE IF NOT EXISTS team_adjustments (
  id TEXT PRIMARY KEY,
  stage_id TEXT NOT NULL REFERENCES stages(id) ON DELETE CASCADE,
  team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  points INTEGER NOT NULL,
  reason TEXT NOT NULL,
  created_by TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS team_adjustments_stage_idx
  ON team_adjustments (stage_id, team_id);