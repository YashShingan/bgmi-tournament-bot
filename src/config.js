import 'dotenv/config';

function int(value, fallback) {
  const n = Number.parseInt(String(value ?? '').trim(), 10);
  return Number.isFinite(n) ? n : fallback;
}

function csvNumbers(value, fallback) {
  const raw = String(value ?? '').trim();
  if (!raw) return fallback;

  const parsed = raw.split(',').map(x => Number.parseInt(x.trim(), 10));
  if (parsed.some(n => !Number.isFinite(n) || n < 0)) return fallback;
  return parsed;
}

export const config = {
  token: process.env.DISCORD_TOKEN || '',
  clientId: process.env.DISCORD_CLIENT_ID || '',
  guildId: process.env.DISCORD_GUILD_ID || '',
  databaseUrl: process.env.DATABASE_URL || '',

  port: int(process.env.PORT, 3000),
  publicUrl: process.env.PUBLIC_URL || '',
  formsSecret: process.env.FORMS_WEBHOOK_SECRET || '',
  roomEncryptionKey: process.env.ROOM_ENCRYPTION_KEY || '',

  staffRoleId: process.env.STAFF_ROLE_ID || '',
  verifiedRoleId: process.env.VERIFIED_ROLE_ID || '',
  qualifiedRoleId: process.env.QUALIFIED_ROLE_ID || '',
  eliminatedRoleId: process.env.ELIMINATED_ROLE_ID || '',
  bracketViewerRoleId: process.env.BRACKET_VIEWER_ROLE_ID || '',
  staffChannelId: process.env.STAFF_CHANNEL_ID || '',

  timezone: process.env.TIMEZONE || 'Asia/Kolkata',
  teamSize: int(process.env.TEAM_SIZE, 4),
  maxSubs: int(process.env.MAX_SUBS, 1),
  teamsPerMatch: int(process.env.TEAMS_PER_MATCH, 20),
  matchesPerDay: int(process.env.MATCHES_PER_DAY, 3),

  nicknamePolicy:
    String(process.env.NICKNAME_POLICY || 'TAG_IGN').toUpperCase() === 'IGN'
      ? 'IGN'
      : 'TAG_IGN',

  placementPoints: csvNumbers(
    process.env.PLACEMENT_POINTS,
    [10, 6, 5, 4, 3, 2, 1, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]
  ),

  killPointsPerKill: int(process.env.KILL_POINTS_PER_KILL, 1)
};

export function assertConfig() {
  const required = ['token', 'clientId', 'guildId', 'databaseUrl'];
  const missing = required.filter(k => !config[k]);

  if (missing.length) {
    throw new Error(`Missing required environment values: ${missing.join(', ')}`);
  }

  if (config.teamSize < 1 || config.teamSize > 8) {
    throw new Error('TEAM_SIZE must be between 1 and 8.');
  }

  if (config.teamsPerMatch < 1 || config.teamsPerMatch > 25) {
    throw new Error('TEAMS_PER_MATCH must be between 1 and 25.');
  }

  if (config.matchesPerDay < 1 || config.matchesPerDay > 10) {
    throw new Error('MATCHES_PER_DAY must be between 1 and 10.');
  }
}