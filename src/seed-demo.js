import { config } from './config.js';
import { pool, tx } from './db.js';
import { activeTournament, formatNames } from './shared.js';

const args = process.argv.slice(2);
const cleanOnly = args.includes('--clean');
const countIdx = args.indexOf('--count');
const count = countIdx >= 0 ? Math.max(1, Math.min(80, Number.parseInt(args[countIdx + 1], 10) || 40)) : 40;

const guildId = config.guildId;
if (!guildId) {
  console.error('DISCORD_GUILD_ID is required in .env');
  process.exit(1);
}

await tx(async c => {
  await c.query(`DELETE FROM teams WHERE id LIKE 'demo_%' AND guild_id = $1`, [guildId]);
  await c.query(`DELETE FROM players WHERE guild_id = $1 AND discord_user_id LIKE '990000000000%'`, [guildId]);

  if (cleanOnly) {
    console.log('Cleaned all demo players and [DMxx] teams.');
    return;
  }

  const tournament = await activeTournament(guildId, c);
  if (!tournament) {
    throw new Error('No ACTIVE tournament found. Click New Event in Discord first.');
  }

  for (let i = 1; i <= count; i += 1) {
    const pad = String(i).padStart(2, '0');
    const userId = `990000000000${pad}`;
    const bgmiUid = `55500000${pad}`;
    const ign = `DemoPlayer${pad}`;
    const tag = `DM${pad}`;
    const name = `Demo Squad ${pad}`;
    const teamId = `demo_team_${tournament.id}_${pad}`;

    await c.query(
      `INSERT INTO players (
         guild_id, discord_user_id, bgmi_uid, ign, verification_status, verified_at, verified_by
       ) VALUES ($1, $2, $3, $4, 'VERIFIED', now(), 'seed-demo')
       ON CONFLICT (guild_id, discord_user_id) DO UPDATE SET
         bgmi_uid = EXCLUDED.bgmi_uid,
         ign = EXCLUDED.ign,
         verification_status = 'VERIFIED'`,
      [guildId, userId, bgmiUid, ign]
    );

    await c.query(
      `INSERT INTO teams (
         id, tournament_id, guild_id, name, tag, captain_discord_id,
         status, roster_locked, locked_at, locked_by
       ) VALUES ($1, $2, $3, $4, $5, $6, 'CONFIRMED', TRUE, now(), 'seed-demo')`,
      [teamId, tournament.id, guildId, name, tag, userId]
    );

    await c.query(
      `INSERT INTO team_members (team_id, tournament_id, discord_user_id, role)
       VALUES ($1, $2, $3, 'CAPTAIN')`,
      [teamId, tournament.id, userId]
    );

    const { discordNickname, expectedMatchName } = formatNames(tag, ign, tournament.nickname_policy);
    await c.query(
      `INSERT INTO roster_snapshots (
         team_id, tournament_id, discord_user_id, bgmi_uid,
         frozen_ign, discord_nickname, expected_match_name, role
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, 'CAPTAIN')`,
      [teamId, tournament.id, userId, bgmiUid, ign, discordNickname, expectedMatchName]
    );
  }

  console.log(`Seeded ${count} locked demo teams ([DM01]..[DM${String(count).padStart(2, '0')}]) into "${tournament.name}".`);
});

await pool.end();
