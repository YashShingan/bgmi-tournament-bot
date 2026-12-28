import { PermissionFlagsBits } from 'discord.js';

import { config } from '../config.js';
import { one, q } from '../db.js';
import { getGuildSettings } from '../settings.js';
import { cardPayload, formatWhen, notifyStaff, truncate } from '../shared.js';

/**
 * Create outbox and reminder worker bound to a Discord client instance.
 */
export function createOutboxWorkers(client) {
  let processingOutbox = false;

  async function addRole(member, roleId, label) {
    if (!roleId) return;
    try {
      await member.roles.add(roleId);
    } catch (error) {
      await notifyStaff(client, member.guild?.id, `Could not add ${label} to <@${member.id}>: ${error.message}`);
    }
  }

  async function removeRole(member, roleId, label) {
    if (!roleId) return;
    try {
      await member.roles.remove(roleId);
    } catch (error) {
      await notifyStaff(client, member.guild?.id, `Could not remove ${label} from <@${member.id}>: ${error.message}`);
    }
  }

  async function runOutboxJob(job) {
    if (!client.isReady()) throw new Error('Discord client is not ready.');

    if (job.type === 'ASSIGN_VERIFIED_ROLE') {
      const { guildId, discordUserId, verified } = job.payload;
      const settings = await getGuildSettings(guildId);
      if (!settings.verifiedRoleId) return;

      const guild = await client.guilds.fetch(guildId);
      const member = await guild.members.fetch(discordUserId).catch(() => null);
      if (!member) return;

      if (verified) {
        await addRole(member, settings.verifiedRoleId, 'Verified');
      } else {
        await removeRole(member, settings.verifiedRoleId, 'Verified');
      }
      return;
    }

    if (job.type === 'ASSIGN_TEAM_ROLES_AND_NICKNAMES') {
      const { teamId } = job.payload;

      const team = await one('SELECT * FROM teams WHERE id = $1', [teamId]);
      if (!team) return;

      const snapshots = await q('SELECT * FROM roster_snapshots WHERE team_id = $1', [teamId]);
      const guild = await client.guilds.fetch(team.guild_id);
      const me = guild.members.me;

      if (!me?.permissions.has(PermissionFlagsBits.ManageRoles)) {
        throw new Error('Bot lacks Manage Roles.');
      }
      if (!me?.permissions.has(PermissionFlagsBits.ManageNicknames)) {
        throw new Error('Bot lacks Manage Nicknames.');
      }

      let roleId = team.role_id;
      if (!roleId) {
        const role = await guild.roles.create({
          name: `TEAM | ${team.tag}`,
          reason: `Team role for ${team.name}`,
          permissions: []
        });
        roleId = role.id;
        await q('UPDATE teams SET role_id = $1 WHERE id = $2', [roleId, teamId]);
      }

      for (const snapshot of snapshots) {
        const member = await guild.members.fetch(snapshot.discord_user_id).catch(() => null);
        if (!member) {
          await notifyStaff(client, team.guild_id, `Roster member <@${snapshot.discord_user_id}> left the server.`);
          continue;
        }

        await addRole(member, roleId, `team role ${team.tag}`);

        if (member.manageable) {
          try {
            await member.setNickname(snapshot.discord_nickname);
          } catch (error) {
            await notifyStaff(client, team.guild_id, `Could not rename <@${member.id}>: ${error.message}`);
          }
        } else {
          await notifyStaff(
            client,
            team.guild_id,
            `Cannot change nickname for <@${member.id}>. Move the bot role above their highest role.`
          );
        }
      }
      return;
    }

    if (job.type === 'SYNC_QUALIFICATION_ROLES') {
      const { guildId, stageId } = job.payload;
      const settings = await getGuildSettings(guildId);
      const guild = await client.guilds.fetch(guildId);

      if (!settings.qualifiedRoleId || !settings.eliminatedRoleId || !settings.bracketViewerRoleId) {
        await notifyStaff(
          client,
          guildId,
          'Qualification role sync skipped because Qualified, Eliminated, or Bracket Viewer role ID is missing.'
        );
        return;
      }

      const qualifications = await q(
        `SELECT q.*, t.role_id
         FROM qualifications q
         JOIN teams t ON t.id = q.team_id
         WHERE q.stage_id = $1`,
        [stageId]
      );

      for (const qualification of qualifications) {
        const members = await q(
          'SELECT discord_user_id FROM roster_snapshots WHERE team_id = $1',
          [qualification.team_id]
        );

        for (const { discord_user_id: userId } of members) {
          const member = await guild.members.fetch(userId).catch(() => null);
          if (!member) continue;

          if (qualification.status === 'QUALIFIED') {
            await addRole(member, settings.qualifiedRoleId, 'Qualified');
            await removeRole(member, settings.eliminatedRoleId, 'Eliminated');
          } else {
            await addRole(member, settings.eliminatedRoleId, 'Eliminated');
            await addRole(member, settings.bracketViewerRoleId, 'Bracket Viewer');
            await removeRole(member, settings.qualifiedRoleId, 'Qualified');
            await removeRole(member, qualification.role_id, 'team role');
          }
        }
      }
      return;
    }

    if (job.type === 'REMOVE_TEAM_ROLE') {
      const { guildId, discordUserId, roleId } = job.payload;
      if (!guildId || !discordUserId || !roleId) return;
      const guild = await client.guilds.fetch(guildId);
      const member = await guild.members.fetch(discordUserId).catch(() => null);
      if (!member) return;
      await removeRole(member, roleId, 'team role');
      return;
    }

    throw new Error(`Unknown outbox job type: ${job.type}`);
  }

  async function processOutbox() {
    if (processingOutbox || !client.isReady()) return;
    processingOutbox = true;

    try {
      const jobs = await q(
        `UPDATE outbox_jobs
         SET status = 'PROCESSING'
         WHERE id IN (
           SELECT id
           FROM outbox_jobs
           WHERE status = 'PENDING'
             AND next_attempt_at <= now()
           ORDER BY created_at
           LIMIT 5
           FOR UPDATE SKIP LOCKED
         )
         RETURNING *`
      );

      for (const job of jobs) {
        try {
          await runOutboxJob(job);
          await q(
            `UPDATE outbox_jobs SET status = 'DONE', completed_at = now(), last_error = NULL WHERE id = $1`,
            [job.id]
          );
        } catch (error) {
          const attempts = Number(job.attempts) + 1;
          const failed = attempts >= 5;
          const delayMinutes = Math.min(attempts * 2, 30);

          await q(
            `UPDATE outbox_jobs
             SET status = $2,
                 attempts = $3,
                 last_error = $4,
                 next_attempt_at = now() + make_interval(mins => $5::int),
                 completed_at = CASE WHEN $2 = 'FAILED' THEN now() ELSE NULL END
             WHERE id = $1`,
            [
              job.id,
              failed ? 'FAILED' : 'PENDING',
              attempts,
              truncate(error.message, 1000),
              delayMinutes
            ]
          );

          await notifyStaff(
            client,
            job.payload?.guildId || config.guildId,
            `Outbox job ${job.type} failed (attempt ${attempts}/5): ${error.message}`
          );
        }
      }
    } finally {
      processingOutbox = false;
    }
  }

  async function sendReminders() {
    if (!client.isReady()) return;

    const upcoming = await q(
      `SELECT m.*, s.name AS stage_name, tr.guild_id
       FROM matches m
       JOIN stages s ON s.id = m.stage_id
       JOIN tournaments tr ON tr.id = m.tournament_id
       WHERE m.status = 'PUBLISHED'
         AND m.scheduled_at BETWEEN now() AND now() + interval '16 minutes'
       ORDER BY m.scheduled_at`
    );

    for (const match of upcoming) {
      const settings = await getGuildSettings(match.guild_id);
      const playerTargetId = match.thread_id || settings.publicChannelId;
      if (!settings.staffChannelId && !playerTargetId) continue;

      const minutes = Math.ceil((new Date(match.scheduled_at).getTime() - Date.now()) / 60000);
      const kind = minutes >= 6 && minutes <= 15 ? 'T15' : minutes >= 0 && minutes <= 5 ? 'T5' : null;
      if (!kind) continue;

      const inserted = await q(
        `INSERT INTO match_reminders (match_id, kind)
         VALUES ($1, $2)
         ON CONFLICT DO NOTHING
         RETURNING match_id`,
        [match.id, kind]
      );
      if (!inserted.length) continue;

      const basePayload = cardPayload({
        title: `Match Reminder (${kind}) — ${match.stage_name}`,
        subtitle: `M${match.match_number} · Lobby ${match.lobby_name} · ${formatWhen(match.scheduled_at, settings.timezone)}`,
        accentColor: 0xf0b232,
        blocks: ['Open **My Schedule** on the Member Hub, pick this match, and tap **Check In Ready**.'],
        allowedMentions: { parse: [] }
      });

      if (settings.staffChannelId) {
        const staffCh = await client.channels.fetch(settings.staffChannelId).catch(() => null);
        if (staffCh?.isTextBased()) {
          await staffCh.send(basePayload).catch(err => console.error('Staff reminder send failed:', err));
        }
      }

      if (playerTargetId) {
        const playerCh = await client.channels.fetch(playerTargetId).catch(() => null);
        if (playerCh?.isTextBased()) {
          const matchTeams = await q(
            `SELECT t.tag, t.role_id
             FROM match_teams mt
             JOIN teams t ON t.id = mt.team_id
             WHERE mt.match_id = $1`,
            [match.id]
          );
          const roleIds = matchTeams.map(t => t.role_id).filter(Boolean);
          const rolePing = roleIds.length ? roleIds.map(r => `<@&${r}>`).join(' ') : '';

          const playerPayload = cardPayload({
            title: `${kind} Match Alert — M${match.match_number} Lobby ${match.lobby_name}`,
            subtitle: `${match.stage_name} · ${formatWhen(match.scheduled_at, settings.timezone)}`,
            accentColor: 0x23a55a,
            blocks: [
              'Open **My Schedule** -> pick this match -> tap **Check In Ready**.',
              rolePing ? truncate(rolePing, 1600) : ''
            ],
            allowedMentions: { roles: roleIds }
          });

          await playerCh.send(playerPayload).catch(err => console.error('Player reminder send failed:', err));
        }
      }
    }
  }

  function scheduleOutboxKick() {
    setImmediate(() => {
      processOutbox().catch(error => console.error('Outbox error:', error));
    });
  }

  return { processOutbox, sendReminders, scheduleOutboxKick };
}
