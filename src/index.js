import {
  AttachmentBuilder,
  ChannelType,
  Client,
  ContainerBuilder,
  GatewayIntentBits,
  Events,
  ButtonStyle,
  TextDisplayBuilder,
  TextInputStyle,
  StringSelectMenuBuilder,
  UserSelectMenuBuilder,
  PermissionFlagsBits,
  MessageFlags,
  SeparatorBuilder
} from 'discord.js';
import express from 'express';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { DateTime } from 'luxon';

import { config, assertConfig } from './config.js';
import { pool, q, one, tx, audit, enqueue, shortId } from './db.js';
import { encryptSecret, decryptSecret } from './crypto.js';
import { getGuildSettings, upsertGuildSettings } from './settings.js';
import { applySchemaMigrations } from './migrate.js';
import { notifyBroadcastUpdate, registerBroadcastRoutes } from './web/broadcast.js';
import { registerAdminRoutes, signAdminSessionToken } from './web/admin.js';
import {
  userError,
  truncate,
  chunk,
  intField,
  parseDateTime,
  formatWhen,
  formatNames,
  seededOrder,
  isAdmin,
  isStaff,
  requireStaff,
  requireAdmin,
  replyEphemeral,
  deferEphemeral,
  deferInPlace,
  errorReply,
  notifyStaff,
  lobbyLabelForIndex,
  btn,
  row,
  text,
  makeModal,
  embed,
  requireTournament,
  requireStage,
  getPlayer,
  getTeamForUser,
  standingsRows,
  parseResultCsv
} from './shared.js';
import {
  buildMemberPanelPayload,
  buildStaffGuidePayload,
  buildStaffPanelPayload,
  buildStaffPhasePayload,
  fetchGuildLiveStats,
  refreshPanels,
  resolveNextStaffAction
} from './ui/panels.js';
import {
  buildBracketsOverview,
  postPublicBoard
} from './ui/brackets.js';
import {
  handleStaffAdminButton,
  handleStaffAdminSelect,
  handleStaffAdminModal
} from './handlers/staff-admin.js';

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMembers,
    GatewayIntentBits.DirectMessages
  ]
});

/* -------------------------------------------------------------------------- */
/* Team dashboard and lobby card                                               */
/* -------------------------------------------------------------------------- */

async function buildTeamDashboard(teamId, actorId, allowManage = false) {
  const team = await one('SELECT * FROM teams WHERE id = $1', [teamId]);
  if (!team) throw userError('That team no longer exists.');

  const members = await q(
    `SELECT tm.*, p.ign, p.bgmi_uid, p.verification_status
     FROM team_members tm
     LEFT JOIN players p
       ON p.guild_id = $2
      AND p.discord_user_id = tm.discord_user_id
     WHERE tm.team_id = $1
     ORDER BY tm.joined_at`,
    [teamId, team.guild_id]
  );

  const canManage = allowManage || team.captain_discord_id === actorId;

  const roster = members.length
    ? members
        .map(m =>
          `<@${m.discord_user_id}> — \`${m.bgmi_uid || 'NO UID'}\` / \`${m.ign || 'NO IGN'}\` — ${m.verification_status || 'UNVERIFIED'} (${m.role})`
        )
        .join('\n')
    : 'No members yet.';

  const panel = embed(
    `Team ${team.name} [${team.tag}]`,
    `Status: **${team.status}**\nRoster locked: **${team.roster_locked ? 'YES' : 'NO'}**\nCaptain: <@${team.captain_discord_id}>`
  ).addFields({
    name: 'Roster',
    value: truncate(roster, 1000)
  });

  const components = [];

  if (canManage && !team.roster_locked) {
    components.push(
      row(
        new UserSelectMenuBuilder()
          .setCustomId(`team:invite_select:${teamId}`)
          .setPlaceholder('Select a server member to invite')
          .setMinValues(1)
          .setMaxValues(1)
      )
    );

    components.push(
      row(
        btn(`team:remove_prompt:${teamId}`, 'Remove Member'),
        btn(`team:finalize:${teamId}`, 'Finalize Roster', ButtonStyle.Success),
        btn(`team:disband:${teamId}`, 'Disband Team', ButtonStyle.Danger),
        btn(`team:refresh:${teamId}`, 'Refresh')
      )
    );
  } else {
    const isMember = members.some(m => m.discord_user_id === actorId);
    const rowButtons = [btn(`team:refresh:${teamId}`, 'Refresh')];
    if (!team.roster_locked && actorId !== team.captain_discord_id && isMember) {
      rowButtons.push(btn(`team:leave:${teamId}`, 'Leave Team', ButtonStyle.Danger));
    }
    components.push(row(...rowButtons));
  }

  return { embeds: [panel], components };
}

async function lobbyCardPayload(matchId, discordUserId) {
  const match = await one(
    `SELECT m.*, s.name AS stage_name, s.status AS stage_status
     FROM matches m
     JOIN stages s ON s.id = m.stage_id
     WHERE m.id = $1`,
    [matchId]
  );

  if (!match) throw userError('That match no longer exists.');
  if (match.status !== 'PUBLISHED') {
    throw userError('This schedule has not been published yet.');
  }
  if (match.stage_status !== 'ACTIVE') {
    throw userError('This stage is no longer active.');
  }

  const team = await getTeamForUser(match.tournament_id, discordUserId);
  if (!team) throw userError('You are not in a team for this tournament.');

  const eliminated = await one(
    `SELECT 1 FROM qualifications
     WHERE tournament_id = $1 AND team_id = $2 AND status = 'ELIMINATED'
     LIMIT 1`,
    [match.tournament_id, team.id]
  );
  if (eliminated) {
    throw userError('Your team has been eliminated and cannot access active lobby cards.');
  }

  const assigned = await one(
    `SELECT slot, check_in_status FROM match_teams
     WHERE match_id = $1 AND team_id = $2`,
    [matchId, team.id]
  );

  if (!assigned) throw userError('Your team is not assigned to this lobby.');

  const snapshot = await one(
    `SELECT * FROM roster_snapshots
     WHERE team_id = $1 AND discord_user_id = $2`,
    [team.id, discordUserId]
  );

  if (!snapshot) {
    throw userError('Your roster is not finalized, so no match-name policy exists yet.');
  }

  const settings = await getGuildSettings(team.guild_id);
  const checkedIn = assigned.check_in_status === 'CHECKED_IN';
  const decryptedPassword = match.room_password ? decryptSecret(match.room_password) : '';

  const card = embed(
    `Lobby Card — ${match.stage_name}`,
    'Use the exact configured match name. Staff verifies your BGMI UID and in-game name.'
  ).addFields(
    { name: 'When', value: formatWhen(match.scheduled_at, settings.timezone), inline: true },
    { name: 'Match', value: `M${match.match_number} • Lobby ${match.lobby_name}`, inline: true },
    { name: 'Slot', value: String(assigned.slot), inline: true },
    { name: 'Team', value: `${team.name} [${team.tag}]`, inline: true },
    { name: 'Check-In', value: checkedIn ? '✅ CHECKED IN' : '⏳ PENDING (Tap Check In Ready)', inline: true },
    { name: 'Room ID', value: match.room_id || 'Not entered yet', inline: true },
    { name: 'Password', value: decryptedPassword || 'Not entered yet', inline: true },
    { name: 'Discord nickname', value: `\`${snapshot.discord_nickname}\``, inline: false },
    { name: 'Expected match name', value: `\`${snapshot.expected_match_name}\``, inline: false },
    { name: 'BGMI UID', value: `\`${snapshot.bgmi_uid}\``, inline: true }
  );

  if (match.notes) {
    card.addFields({ name: 'Map / Notes', value: truncate(match.notes, 1000) });
  }

  return {
    embeds: [card],
    components: [
      row(
        btn(
          `match:checkin:${match.id}`,
          checkedIn ? 'Checked In ✅' : 'Check In Ready',
          checkedIn ? ButtonStyle.Secondary : ButtonStyle.Success,
          checkedIn
        )
      )
    ]
  };
}

async function buildVerificationQueuePayload(guildId, page = 0) {
  const pageSize = 25;
  const countRow = await one(
    `SELECT COUNT(*)::int AS cnt FROM players
     WHERE guild_id = $1 AND verification_status = 'PENDING'`,
    [guildId]
  );
  const total = countRow?.cnt || 0;

  if (!total) {
    return { content: 'Verification queue is empty.', embeds: [], components: [row(btn('s:home', '← Hub'))] };
  }

  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  const safePage = Math.max(0, Math.min(totalPages - 1, page));

  const pending = await q(
    `SELECT * FROM players
     WHERE guild_id = $1 AND verification_status = 'PENDING'
     ORDER BY updated_at
     LIMIT $2 OFFSET $3`,
    [guildId, pageSize, safePage * pageSize]
  );

  const approveOptions = pending.map(p => ({
    label: truncate(`Approve ${p.ign} • ${p.bgmi_uid}`, 100),
    value: p.discord_user_id,
    description: truncate(`User ID ${p.discord_user_id}`, 100)
  }));

  const rejectOptions = pending.map(p => ({
    label: truncate(`Reject ${p.ign} • ${p.bgmi_uid}`, 100),
    value: p.discord_user_id,
    description: truncate(`User ID ${p.discord_user_id}`, 100)
  }));

  const lines = pending.slice(0, 25).map(p =>
    `• <@${p.discord_user_id}> — \`${p.bgmi_uid}\` / \`${p.ign}\``
  );

  const actionRow = [
    btn(`s:verify_bulk_approve:${safePage}`, `Approve All (${pending.length})`, ButtonStyle.Success),
    btn(`s:verify_bulk_reject:${safePage}`, `Reject All (${pending.length})`, ButtonStyle.Danger)
  ];
  if (totalPages > 1) {
    actionRow.push(
      btn(`s:verify_page:${safePage - 1}`, '← Prev', ButtonStyle.Secondary, safePage <= 0),
      btn(`s:verify_page:${safePage + 1}`, 'Next →', ButtonStyle.Secondary, safePage >= totalPages - 1)
    );
  }
  actionRow.push(btn('s:home', '← Hub'));

  return {
    embeds: [
      embed(
        `Verification Queue (Page ${safePage + 1}/${totalPages} • ${total} pending)`,
        lines.join('\n')
      )
    ],
    components: [
      row(
        new StringSelectMenuBuilder()
          .setCustomId('staff:verify_bulk_approve')
          .setPlaceholder('Select 1 or more players to APPROVE')
          .setMinValues(1)
          .setMaxValues(pending.length)
          .addOptions(approveOptions)
      ),
      row(
        new StringSelectMenuBuilder()
          .setCustomId('staff:verify_bulk_reject')
          .setPlaceholder('Select 1 or more players to REJECT')
          .setMinValues(1)
          .setMaxValues(pending.length)
          .addOptions(rejectOptions)
      ),
      row(...actionRow)
    ]
  };
}

async function applyBulkVerification(interaction, userIds, approved) {
  const nextStatus = approved ? 'VERIFIED' : 'REJECTED';

  const processed = await tx(async c => {
    const out = [];
    for (const targetUserId of userIds) {
      const existing = await getPlayer(interaction.guildId, targetUserId, c);
      if (!existing) continue;

      const res = await c.query(
        `UPDATE players
         SET verification_status = $3,
             verified_at = now(),
             verified_by = $4,
             updated_at = now()
         WHERE guild_id = $1 AND discord_user_id = $2
         RETURNING *`,
        [interaction.guildId, targetUserId, nextStatus, interaction.user.id]
      );
      if (!res.rows.length) continue;

      await audit(
        {
          guildId: interaction.guildId,
          actorId: interaction.user.id,
          action: approved ? 'PLAYER_VERIFIED' : 'PLAYER_REJECTED',
          entityType: 'player',
          entityId: targetUserId,
          before: {
            bgmiUid: existing.bgmi_uid,
            ign: existing.ign,
            status: existing.verification_status
          },
          after: {
            bgmiUid: existing.bgmi_uid,
            ign: existing.ign,
            status: nextStatus
          }
        },
        c
      );

      await enqueue(
        'ASSIGN_VERIFIED_ROLE',
        {
          guildId: interaction.guildId,
          discordUserId: targetUserId,
          verified: approved
        },
        c
      );
      out.push(res.rows[0]);
    }
    return out;
  });

  scheduleOutboxKick();
  await refreshPanels(client, interaction.guildId);
  return processed;
}

async function buildStaffMatchPickerPayload(guildId, mode, page = 0) {
  const settings = await getGuildSettings(guildId);
  const tournament = await requireTournament(guildId);
  const stage = await requireStage(tournament.id);
  const pageSize = 25;

  const isDraftResults = mode === 'publish_result';
  const countSql = isDraftResults
    ? `SELECT COUNT(DISTINCT m.id)::int AS cnt
       FROM results r JOIN matches m ON m.id = r.match_id
       WHERE r.status = 'DRAFT' AND m.stage_id = $1`
    : `SELECT COUNT(*)::int AS cnt FROM matches
       WHERE stage_id = $1 AND status = 'PUBLISHED'`;

  const countRow = await one(countSql, [stage.id]);
  const total = countRow?.cnt || 0;
  if (!total) {
    return {
      content: isDraftResults ? 'No draft result sets to publish.' : 'No published matches yet.',
      components: [row(btn('s:home', '← Hub'))]
    };
  }

  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  const safePage = Math.max(0, Math.min(totalPages - 1, page));

  const listSql = isDraftResults
    ? `SELECT DISTINCT m.*
       FROM results r JOIN matches m ON m.id = r.match_id
       WHERE r.status = 'DRAFT' AND m.stage_id = $1
       ORDER BY m.scheduled_at
       LIMIT $2 OFFSET $3`
    : `SELECT * FROM matches
       WHERE stage_id = $1 AND status = 'PUBLISHED'
       ORDER BY scheduled_at
       LIMIT $2 OFFSET $3`;

  const matches = await q(listSql, [stage.id, pageSize, safePage * pageSize]);

  const customIdMap = {
    lobby: 'staff:lobby_select',
    result: 'staff:result_select',
    publish_result: 'staff:publish_results_select'
  };
  const pageIdMap = {
    lobby: 'staff:lobby_page',
    result: 'staff:result_page',
    publish_result: 'staff:pub_result_page'
  };
  const titleMap = {
    lobby: `Choose a match to enter room credentials (Page ${safePage + 1}/${totalPages}):`,
    result: `Choose a match to upload results (Page ${safePage + 1}/${totalPages}):`,
    publish_result: `Choose a match whose results should become visible (Page ${safePage + 1}/${totalPages}):`
  };

  const components = [
    row(
      new StringSelectMenuBuilder()
        .setCustomId(customIdMap[mode])
        .setPlaceholder(`Choose a match (Page ${safePage + 1}/${totalPages})`)
        .setMinValues(1)
        .setMaxValues(1)
        .addOptions(
          matches.map(m => ({
            label: truncate(`${formatWhen(m.scheduled_at, settings.timezone)} • M${m.match_number} ${m.lobby_name}`, 100),
            value: m.id,
            description: mode === 'lobby'
              ? (m.room_id ? truncate(`Room set: ${m.room_id}`, 100) : 'Room not set')
              : mode === 'result'
                ? 'Enter TAG,rank,kills rows'
                : 'Publish all draft rows for this match'
          }))
        )
    )
  ];

  if (totalPages > 1) {
    components.push(
      row(
        btn(`${pageIdMap[mode]}:${safePage - 1}`, '← Prev', ButtonStyle.Secondary, safePage <= 0),
        btn(`${pageIdMap[mode]}:${safePage + 1}`, 'Next →', ButtonStyle.Secondary, safePage >= totalPages - 1),
        btn('s:home', '← Hub')
      )
    );
  } else {
    components.push(row(btn('s:home', '← Hub')));
  }

  return { content: titleMap[mode], components };
}

/* -------------------------------------------------------------------------- */
/* Background jobs and reminders                                               */
/* -------------------------------------------------------------------------- */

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

    const snapshots = await q(
      'SELECT * FROM roster_snapshots WHERE team_id = $1',
      [teamId]
    );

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
      const member = await guild.members
        .fetch(snapshot.discord_user_id)
        .catch(() => null);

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
          `Cannot change nickname for <@${member.id}>. Put the bot role above their highest role; server owners cannot be renamed by bots.`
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
          `UPDATE outbox_jobs
           SET status = 'DONE', completed_at = now(), last_error = NULL
           WHERE id = $1`,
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

    const kind =
      minutes >= 6 && minutes <= 15
        ? 'T15'
        : minutes >= 0 && minutes <= 5
          ? 'T5'
          : null;

    if (!kind) continue;

    const inserted = await q(
      `INSERT INTO match_reminders (match_id, kind)
       VALUES ($1, $2)
       ON CONFLICT DO NOTHING
       RETURNING match_id`,
      [match.id, kind]
    );

    if (!inserted.length) continue;

    const reminder = embed(
      `Match reminder (${kind}) — ${match.stage_name}`,
      `M${match.match_number} • Lobby ${match.lobby_name} starts at ${formatWhen(match.scheduled_at, settings.timezone)}.`
    ).addFields({
      name: 'Player action',
      value: 'Open **My Schedule**, select this match, tap **Check In Ready**, and follow the exact match-name instruction.'
    });

    if (settings.staffChannelId) {
      const staffCh = await client.channels.fetch(settings.staffChannelId).catch(() => null);
      if (staffCh?.isTextBased()) {
        await staffCh.send({
          embeds: [reminder],
          allowedMentions: { parse: [] }
        }).catch(error => console.error('Staff reminder send failed:', error));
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

        await playerCh.send({
          content: rolePing
            ? `⏰ **${kind} Alert — M${match.match_number} Lobby ${match.lobby_name}**\n${truncate(rolePing, 1600)}`
            : `⏰ **${kind} Alert — M${match.match_number} Lobby ${match.lobby_name}**`,
          embeds: [reminder],
          allowedMentions: { roles: roleIds }
        }).catch(error => console.error('Player reminder send failed:', error));
      }
    }
  }
}

function scheduleOutboxKick() {
  setImmediate(() => {
    processOutbox().catch(error => console.error('Outbox error:', error));
  });
}

/* -------------------------------------------------------------------------- */
/* Interaction handlers                                                        */
/* -------------------------------------------------------------------------- */

async function handleCommand(interaction) {
  if (!interaction.isChatInputCommand()) return;

  if (interaction.commandName === 'guide') {
    if (!await requireStaff(interaction)) return;
    await deferEphemeral(interaction);
    return replyEphemeral(interaction, buildStaffGuidePayload(1));
  }

  if (interaction.commandName === 'staff') {
    if (!await requireStaff(interaction)) return;
    await deferEphemeral(interaction);
    return replyEphemeral(interaction, await buildStaffPanelPayload(interaction.guildId));
  }

  if (interaction.commandName === 'status') {
    await deferEphemeral(interaction);
    const settings = await getGuildSettings(interaction.guildId);
    const player = await getPlayer(interaction.guildId, interaction.user.id);
    const tournament = await one(
      `SELECT * FROM tournaments
       WHERE guild_id = $1 AND status = 'ACTIVE'
       ORDER BY created_at DESC
       LIMIT 1`,
      [interaction.guildId]
    );

    const statusEmbed = embed(
      'My Tournament Status',
      tournament
        ? `Active Event: **${tournament.name}**`
        : 'No active tournament right now.'
    ).addFields({
      name: 'BGMI Verification',
      value: player
        ? `**${player.verification_status}** (\`${player.bgmi_uid}\` / \`${player.ign}\`)`
        : '**NOT SUBMITTED** — click **Verify BGMI ID** on the Member Panel.'
    });

    const actionButtons = [];

    if (tournament) {
      const stage = await one(
        `SELECT * FROM stages
         WHERE tournament_id = $1 AND status = 'ACTIVE'
         ORDER BY round_number DESC
         LIMIT 1`,
        [tournament.id]
      );
      const team = await getTeamForUser(tournament.id, interaction.user.id);

      if (team) {
        const countRow = await one(
          'SELECT COUNT(*)::int AS cnt FROM team_members WHERE team_id = $1',
          [team.id]
        );
        const qualRow = await one(
          `SELECT status FROM qualifications
           WHERE tournament_id = $1 AND team_id = $2
           ORDER BY created_at DESC
           LIMIT 1`,
          [tournament.id, team.id]
        );
        const qualNote = qualRow ? ` • Bracket: **${qualRow.status}**` : '';
        statusEmbed.addFields({
          name: 'Team Roster',
          value: `**${team.name} [${team.tag}]** (${countRow?.cnt || 0} member(s)) • ${team.roster_locked ? '🔒 LOCKED' : '📝 DRAFT'}${qualNote}`
        });

        actionButtons.push(btn('m:my_team', 'My Team', ButtonStyle.Secondary));

        if (stage && qualRow?.status !== 'ELIMINATED') {
          const nextMatch = await one(
            `SELECT m.*, mt.slot, mt.check_in_status
             FROM match_teams mt
             JOIN matches m ON m.id = mt.match_id
             WHERE mt.team_id = $1
               AND m.stage_id = $2
               AND m.status = 'PUBLISHED'
               AND NOT EXISTS (
                 SELECT 1 FROM results r WHERE r.match_id = m.id AND r.status = 'PUBLISHED'
               )
             ORDER BY m.scheduled_at ASC
             LIMIT 1`,
            [team.id, stage.id]
          );

          if (nextMatch) {
            const checkedIn = nextMatch.check_in_status === 'CHECKED_IN';
            statusEmbed.addFields({
              name: `Next Match — ${stage.name}`,
              value: `M${nextMatch.match_number} • Lobby **${nextMatch.lobby_name}** (Slot #${nextMatch.slot})\nWhen: ${formatWhen(nextMatch.scheduled_at, settings.timezone)}\nCheck-In: ${checkedIn ? '✅ **CHECKED IN**' : '⏳ **PENDING**'}`
            });
            actionButtons.push(btn(`match:lobby:${nextMatch.id}`, 'Open Lobby Card', ButtonStyle.Primary));
            if (!checkedIn) {
              actionButtons.push(btn(`match:checkin:${nextMatch.id}`, 'Check In Ready', ButtonStyle.Success));
            }
          } else {
            statusEmbed.addFields({
              name: `Schedule — ${stage.name}`,
              value: 'No upcoming unpublished match assigned yet.'
            });
          }
        }
      } else {
        const inviteRow = await one(
          `SELECT COUNT(*)::int AS cnt
           FROM team_invites i
           JOIN teams t ON t.id = i.team_id
           WHERE i.tournament_id = $1
             AND i.discord_user_id = $2
             AND i.status = 'PENDING'
             AND i.expires_at > now()
             AND t.roster_locked = FALSE`,
          [tournament.id, interaction.user.id]
        );
        const pendingInv = inviteRow?.cnt || 0;
        statusEmbed.addFields({
          name: 'Team Roster',
          value: pendingInv
            ? `Not on a team yet — you have **${pendingInv}** pending invite(s)!`
            : 'Not on a team yet.'
        });
        if (!player) {
          actionButtons.push(btn('m:verify', 'Verify BGMI ID', ButtonStyle.Primary));
        }
        actionButtons.push(btn('m:my_team', pendingInv ? 'View Invites' : 'My Team', ButtonStyle.Secondary));
      }

      actionButtons.push(btn('m:standings', 'Standings', ButtonStyle.Secondary));
    }

    if (settings.streamUrl) {
      statusEmbed.addFields({
        name: 'Live Stream',
        value: `[Watch Broadcast](${settings.streamUrl})`
      });
    }

    return replyEphemeral(interaction, {
      embeds: [statusEmbed],
      components: actionButtons.length ? [row(...actionButtons.slice(0, 5))] : []
    });
  }

  if (interaction.commandName === 'panel') {
    if (!await requireAdmin(interaction)) return;
    await deferEphemeral(interaction);

    const settings = await getGuildSettings(interaction.guildId);
    const typeChoice = interaction.options.getString('type');
    const chosenChannel = interaction.options.getChannel('channel');
    const targetChannel = chosenChannel?.isTextBased() ? chosenChannel : interaction.channel;

    const hasDistinctStaffChannel = Boolean(settings.staffChannelId && settings.staffChannelId !== targetChannel.id);

    if (!typeChoice && !chosenChannel) {
      const postButtons = [
        btn('panel:post:member', 'Post Member Hub Here', ButtonStyle.Primary),
        btn('panel:post:staff', 'Post Staff Panel Here', ButtonStyle.Success)
      ];
      if (hasDistinctStaffChannel) {
        postButtons.push(btn('panel:post:both', `Post Both (Staff → #staff)`, ButtonStyle.Secondary));
      }
      return replyEphemeral(interaction, {
        embeds: [
          embed(
            'Choose Which Panel to Post Here',
            hasDistinctStaffChannel
              ? `Member & Staff panels are kept in separate channels.\nStaff Channel is set to <#${settings.staffChannelId}>.`
              : 'Member & Staff panels are kept in separate channels. Configure a separate **Staff Channel** in **Bot Settings** or pick one below (or use `/panel type:... channel:...`):'
          )
        ],
        components: [row(...postButtons)]
      });
    }

    const mode = typeChoice || 'both';
    if (mode === 'both' && (!settings.staffChannelId || settings.staffChannelId === targetChannel.id)) {
      throw userError(
        settings.staffChannelId === targetChannel.id
          ? 'Member Hub and Staff Control Center must be in separate channels. Pick a different channel or run `/panel type:member` and `/panel type:staff` separately.'
          : 'Configure a separate **Staff Channel** in **Bot Settings** first before posting both panels at once, or run `/panel type:member` and `/panel type:staff` separately.'
      );
    }

    const patch = {};

    if (mode === 'member' || mode === 'both') {
      const memberMsg = await targetChannel.send(await buildMemberPanelPayload(interaction.guildId));
      patch.panelMemberChannelId = memberMsg.channelId;
      patch.panelMemberMessageId = memberMsg.id;
    }

    if (mode === 'staff' || mode === 'both') {
      const staffTarget = (mode === 'both' && !chosenChannel && settings.staffChannelId)
        ? await client.channels.fetch(settings.staffChannelId).catch(() => null)
        : targetChannel;
      if (!staffTarget?.isTextBased()) {
        throw userError('Configured Staff Channel is missing or unreadable. Re-select it in **Bot Settings**.');
      }
      const staffMsg = await staffTarget.send(await buildStaffPanelPayload(interaction.guildId));
      patch.panelStaffChannelId = staffMsg.channelId;
      patch.panelStaffMessageId = staffMsg.id;
      patch.panelStaffOwnerId = null;
    }

    await upsertGuildSettings(interaction.guildId, patch, interaction.user.id, false);

    return replyEphemeral(interaction, {
      content: mode === 'member'
        ? `✅ Posted **Member Panel** in <#${patch.panelMemberChannelId}>.`
        : mode === 'staff'
          ? `✅ Posted **Staff Control Center** in <#${patch.panelStaffChannelId}>.`
          : `✅ Posted Member Panel in <#${patch.panelMemberChannelId}> and Staff Control Center in <#${patch.panelStaffChannelId}>.`
    });
  }
}

async function handleButton(interaction) {
  let id = interaction.customId;

  if (id === 's:next_step') {
    if (!await requireStaff(interaction)) return;
    const [stats, settings] = await Promise.all([
      fetchGuildLiveStats(interaction.guildId),
      getGuildSettings(interaction.guildId)
    ]);
    id = resolveNextStaffAction(stats, settings).actionId;
  } else if (id.startsWith('s:guide_launch:')) {
    if (!await requireStaff(interaction)) return;
    const pageNum = Number(id.slice('s:guide_launch:'.length)) || 1;
    const pageActionMap = {
      1: 's:settings',
      2: 's:verification_queue',
      3: 's:generate_day_plan',
      4: 's:upload_results',
      5: 's:phase:scores'
    };
    id = pageActionMap[pageNum] || 's:phase:setup';
  }

  if (await handleStaffAdminButton(interaction, client, id)) return;

  /* Buttons that must call showModal directly, without deferring. */

  if (id === 'm:verify') {
    const modal = makeModal('modal:verify', 'Verify BGMI ID', [
      row(text('bgmi_uid', 'BGMI UID / Character ID', TextInputStyle.Short, {
        maxLength: 20,
        placeholder: 'Digits only'
      })),
      row(text('ign', 'Exact in-game name (IGN)', TextInputStyle.Short, {
        maxLength: 32
      })),
      row(text('token', 'Registration token (optional)', TextInputStyle.Short, {
        required: false,
        maxLength: 64
      }))
    ]);

    return interaction.showModal(modal);
  }

  if (id === 'm:create_team') {
    const tournament = await requireTournament(interaction.guildId);
    const player = await getPlayer(interaction.guildId, interaction.user.id);

    if (!player || player.verification_status !== 'VERIFIED') {
      throw userError('Verify your BGMI ID and wait for staff approval before creating a team.');
    }

    const existing = await getTeamForUser(tournament.id, interaction.user.id);
    if (existing) {
      const dashboard = await buildTeamDashboard(
        existing.id,
        interaction.user.id,
        await isStaff(interaction)
      );
      return replyEphemeral(interaction, dashboard);
    }

    const modal = makeModal('modal:create_team', 'Create Team', [
      row(text('name', 'Team name', TextInputStyle.Short, { maxLength: 48 })),
      row(text('tag', 'Team tag, 2-5 characters', TextInputStyle.Short, {
        maxLength: 5,
        placeholder: 'ABCD'
      }))
    ]);

    return interaction.showModal(modal);
  }

  if (id === 's:create_tournament') {
    if (!await requireAdmin(interaction)) return;
    const settings = await getGuildSettings(interaction.guildId);

    const modal = makeModal('modal:create_tournament', 'Create Tournament', [
      row(text('name', 'Tournament name', TextInputStyle.Short, { maxLength: 64 })),
      row(text('team_size', 'Players per team', TextInputStyle.Short, {
        value: settings.teamSize,
        maxLength: 2
      })),
      row(text('max_subs', 'Maximum substitutes', TextInputStyle.Short, {
        value: settings.maxSubs,
        maxLength: 2
      })),
      row(text('nickname_policy', 'TAG_IGN or IGN', TextInputStyle.Short, {
        value: settings.nicknamePolicy,
        maxLength: 10
      })),
      row(text('first_stage_name', 'First stage name', TextInputStyle.Short, {
        value: 'Qualifiers',
        maxLength: 40
      }))
    ]);

    return interaction.showModal(modal);
  }

  if (id === 's:generate_day_plan') {
    if (!await requireStaff(interaction)) return;
    const settings = await getGuildSettings(interaction.guildId);
    const tournament = await requireTournament(interaction.guildId);
    await requireStage(tournament.id);

    const tomorrow = DateTime.now().setZone(settings.timezone).plus({ days: 1 }).toISODate();

    const modal = makeModal('modal:generate_plan', 'Generate Day Plan', [
      row(text('day_date', 'Date YYYY-MM-DD', TextInputStyle.Short, {
        value: tomorrow,
        maxLength: 10
      })),
      row(text('start_time', 'Start time HH:mm', TextInputStyle.Short, {
        value: '19:00',
        maxLength: 5
      })),
      row(text('mode', 'FIXED or SPLIT', TextInputStyle.Short, {
        value: 'SPLIT',
        maxLength: 6,
        placeholder: 'FIXED = same 20 teams for 3 matches; SPLIT = 3 lobbies'
      })),
      row(text('teams_per_match', 'Teams per match', TextInputStyle.Short, {
        value: settings.teamsPerMatch,
        maxLength: 2
      })),
      row(text('matches_per_day', 'Matches per day', TextInputStyle.Short, {
        value: settings.matchesPerDay,
        maxLength: 2
      }))
    ]);

    return interaction.showModal(modal);
  }

  if (id === 's:publish_schedule') {
    if (!await requireStaff(interaction)) return;

    const modal = makeModal('modal:publish_schedule', 'Publish Schedule', [
      row(text('day_date', 'Date YYYY-MM-DD', TextInputStyle.Short, { maxLength: 10 })),
      row(text('confirm', 'Type PUBLISH', TextInputStyle.Short, { maxLength: 10 }))
    ]);

    return interaction.showModal(modal);
  }

  if (id === 's:advance_bracket') {
    if (!await requireAdmin(interaction)) return;
    const settings = await getGuildSettings(interaction.guildId);

    const modal = makeModal('modal:advance_bracket', 'Advance Bracket', [
      row(text('top_n', 'Teams qualifying', TextInputStyle.Short, {
        value: 20,
        maxLength: 3
      })),
      row(text('next_stage_name', 'Next stage name', TextInputStyle.Short, {
        value: 'Semifinals',
        maxLength: 40
      })),
      row(text('next_teams_per_match', 'Teams per match', TextInputStyle.Short, {
        value: settings.teamsPerMatch,
        maxLength: 2
      })),
      row(text('next_matches_per_day', 'Matches per day', TextInputStyle.Short, {
        value: settings.matchesPerDay,
        maxLength: 2
      })),
      row(text('confirm', 'Type ADVANCE', TextInputStyle.Short, { maxLength: 10 }))
    ]);

    return interaction.showModal(modal);
  }

  /* All remaining buttons can be deferred (or updated in-place). */
  const inPlacePlayerStaffButtons = [
    's:verify_page:',
    's:verify_bulk_approve:',
    's:verify_bulk_reject:',
    'staff:lobby_page:',
    'staff:result_page:',
    'staff:pub_result_page:',
    'match:checkin:',
    'team:leave:',
    'team:disband:',
    'team:disband_confirm:'
  ];
  const isEphemeralSource = Boolean(interaction.message?.flags?.has?.(MessageFlags.Ephemeral));
  if (isEphemeralSource || inPlacePlayerStaffButtons.some(p => id.startsWith(p))) {
    await deferInPlace(interaction);
  } else {
    await deferEphemeral(interaction);
  }

  if (id === 'm:my_team') {
    const tournament = await requireTournament(interaction.guildId);
    const team = await getTeamForUser(tournament.id, interaction.user.id);

    if (!team) {
      const player = await getPlayer(interaction.guildId, interaction.user.id);
      const statusText = player
        ? `BGMI Verification: **${player.verification_status}** (\`${player.bgmi_uid}\` / \`${player.ign}\`)`
        : 'BGMI Verification: **NOT SUBMITTED** — click **Verify BGMI ID** first.';

      const pendingInvites = await q(
        `SELECT i.*, t.name AS team_name, t.tag AS team_tag
         FROM team_invites i
         JOIN teams t ON t.id = i.team_id
         WHERE i.tournament_id = $1
           AND i.discord_user_id = $2
           AND i.status = 'PENDING'
           AND i.expires_at > now()
           AND t.roster_locked = FALSE
         ORDER BY i.created_at DESC
         LIMIT 2`,
        [tournament.id, interaction.user.id]
      );

      if (!pendingInvites.length) {
        return replyEphemeral(interaction, {
          embeds: [embed('My Team & Verification Status', `${statusText}\n\nYou are not on a team yet.`)]
        });
      }

      const inviteLines = pendingInvites.map(inv =>
        `• **${inv.team_name} [${inv.team_tag}]** — invited by <@${inv.invited_by}>`
      );
      const actionRows = pendingInvites.map(inv =>
        row(
          btn(`invite:accept:${inv.id}`, `Accept [${inv.team_tag}]`, ButtonStyle.Success),
          btn(`invite:decline:${inv.id}`, `Decline [${inv.team_tag}]`, ButtonStyle.Danger)
        )
      );

      return replyEphemeral(interaction, {
        embeds: [embed('Pending Team Invitations', `${statusText}\n\n${inviteLines.join('\n')}`)],
        components: actionRows
      });
    }

    const dashboard = await buildTeamDashboard(
      team.id,
      interaction.user.id,
      await isStaff(interaction)
    );
    return replyEphemeral(interaction, dashboard);
  }

  if (id === 'm:my_schedule') {
    const settings = await getGuildSettings(interaction.guildId);
    const tournament = await requireTournament(interaction.guildId);
    const stage = await requireStage(tournament.id);
    const team = await getTeamForUser(tournament.id, interaction.user.id);

    if (!team) throw userError('You are not in a team yet.');

    const eliminated = await one(
      `SELECT 1 FROM qualifications
       WHERE tournament_id = $1 AND team_id = $2 AND status = 'ELIMINATED'
       LIMIT 1`,
      [tournament.id, team.id]
    );
    if (eliminated) {
      return replyEphemeral(interaction, {
        content: 'Your team has been eliminated. You can still view **Brackets** and **Standings**.'
      });
    }

    const matches = await q(
      `SELECT m.*, s.name AS stage_name
       FROM match_teams mt
       JOIN matches m ON m.id = mt.match_id
       JOIN stages s ON s.id = m.stage_id
       WHERE mt.team_id = $1
         AND m.stage_id = $2
         AND m.status = 'PUBLISHED'
       ORDER BY m.scheduled_at
       LIMIT 25`,
      [team.id, stage.id]
    );

    if (!matches.length) {
      return replyEphemeral(interaction, { content: 'No published schedule for your team yet.' });
    }

    const lines = matches.map(m =>
      `• ${formatWhen(m.scheduled_at, settings.timezone)} — M${m.match_number} • Lobby ${m.lobby_name}`
    );

    const select = new StringSelectMenuBuilder()
      .setCustomId('match:lobby_select')
      .setPlaceholder('Open a lobby card')
      .setMinValues(1)
      .setMaxValues(1)
      .addOptions(matches.map(m => ({
        label: truncate(`${formatWhen(m.scheduled_at, settings.timezone)} • M${m.match_number} ${m.lobby_name}`, 100),
        value: m.id,
        description: truncate(m.stage_name, 100)
      })));

    return replyEphemeral(interaction, {
      embeds: [embed('My Schedule', lines.join('\n'))],
      components: [row(select)]
    });
  }

  if (id === 'm:my_results') {
    const tournament = await requireTournament(interaction.guildId);
    const stage = await requireStage(tournament.id);
    const team = await getTeamForUser(tournament.id, interaction.user.id);

    if (!team) throw userError('You are not in a team yet.');

    const results = await q(
      `SELECT m.day_date, m.match_number, m.lobby_name,
              r.rank, r.kills, r.placement_points, r.kill_points, r.total_points
       FROM results r
       JOIN matches m ON m.id = r.match_id
       JOIN stages s ON s.id = m.stage_id
       WHERE r.team_id = $1
         AND r.status = 'PUBLISHED'
         AND s.id = $2
       ORDER BY m.scheduled_at`,
      [team.id, stage.id]
    );

    if (!results.length) {
      return replyEphemeral(interaction, { content: 'No published results yet.' });
    }

    const total = results.reduce((sum, r) => sum + Number(r.total_points), 0);
    const lines = results.map(r =>
      `• M${r.match_number}/${r.lobby_name}: rank #${r.rank}, ${r.kills} kills, ${r.total_points} pts`
    );

    return replyEphemeral(interaction, {
      embeds: [
        embed(`My Results — ${team.name} [${team.tag}]`, lines.join('\n'))
          .addFields({ name: 'Stage total', value: `${total} points`, inline: true })
      ]
    });
  }

  if (id === 'm:standings') {
    const tournament = await requireTournament(interaction.guildId);
    const stage = await requireStage(tournament.id);
    const rows = await standingsRows(stage.id, tournament.id, pool, stage.round_number);

    if (!rows.length) {
      return replyEphemeral(interaction, { content: 'No confirmed teams yet.' });
    }

    const lines = rows.slice(0, 20).map((r, index) => {
      const wwcd = r.wwcd ? ` • 🍗${r.wwcd}` : '';
      return `**${index + 1}.** [${r.tag}] ${r.name} — **${r.cumulative_points} pts** (${r.total_kills} kills${wwcd})`;
    });

    return replyEphemeral(interaction, {
      embeds: [embed(`${stage.name} Standings`, lines.join('\n'))]
    });
  }

  if (id === 'm:brackets') {
    const payload = await buildBracketsOverview(interaction.guildId, interaction.user.id, {
      staffView: false
    });
    return replyEphemeral(interaction, payload);
  }

  if (id === 's:home') {
    if (!await requireStaff(interaction)) return;
    return replyEphemeral(interaction, await buildStaffPanelPayload(interaction.guildId));
  }

  if (id === 's:web_admin') {
    if (!await requireStaff(interaction)) return;
    const base = (process.env.PUBLIC_URL || `http://localhost:${config.port || 3000}`).replace(/\/+$/, '');
    const token = signAdminSessionToken({
      guildId: interaction.guildId,
      userId: interaction.user.id,
      username: interaction.member?.displayName || interaction.user.username,
      isAdmin: isAdmin(interaction)
    });
    const loginUrl = `${base}/admin/auth?token=${encodeURIComponent(token)}`;
    const card = new ContainerBuilder()
      .setAccentColor(0x5865f2)
      .addTextDisplayComponents(
        new TextDisplayBuilder().setContent(
          `### 🌐 BGMI Web Staff Portal\n`
          + `Signed session prepared for **${truncate(interaction.user.username, 32)}** (${isAdmin(interaction) ? 'Admin — Manage Server' : 'Staff / Mod'}).\n`
          + `• **Valid for:** 12 hours (HttpOnly signed cookie)\n`
          + `• **Portal URL:** \`${base}/admin\`\n`
          + `Click **Open Web Admin Portal** below to manage verification queues, lobbies, room credentials, scores CSV upload, bracket advancement, and Discord settings in your browser.`
        )
      )
      .addSeparatorComponents(new SeparatorBuilder())
      .addActionRowComponents(
        row(
          btn(loginUrl, 'Open Web Admin Portal', ButtonStyle.Link),
          btn('s:home', '← Hub', ButtonStyle.Secondary)
        )
      );
    return replyEphemeral(interaction, {
      flags: MessageFlags.IsComponentsV2,
      components: [card]
    });
  }

  if (id.startsWith('s:phase:')) {
    if (!await requireStaff(interaction)) return;
    const phase = id.slice('s:phase:'.length);
    return replyEphemeral(interaction, await buildStaffPhasePayload(interaction.guildId, phase));
  }

  if (id === 's:verification_queue' || id.startsWith('s:verify_page:')) {
    if (!await requireStaff(interaction)) return;
    const page = id.startsWith('s:verify_page:') ? Number(id.slice('s:verify_page:'.length)) || 0 : 0;
    return replyEphemeral(interaction, await buildVerificationQueuePayload(interaction.guildId, page));
  }

  if (id.startsWith('s:verify_bulk_approve:') || id.startsWith('s:verify_bulk_reject:')) {
    if (!await requireStaff(interaction)) return;
    const approved = id.startsWith('s:verify_bulk_approve:');
    const page = Number(id.split(':').pop()) || 0;
    const pending = await q(
      `SELECT discord_user_id FROM players
       WHERE guild_id = $1 AND verification_status = 'PENDING'
       ORDER BY updated_at
       LIMIT 25 OFFSET $2`,
      [interaction.guildId, page * 25]
    );
    const ids = pending.map(p => p.discord_user_id);
    if (!ids.length) {
      return replyEphemeral(interaction, { content: 'Verification queue is empty.', embeds: [], components: [row(btn('s:home', '← Hub'))] });
    }
    await applyBulkVerification(interaction, ids, approved);
    return replyEphemeral(interaction, await buildVerificationQueuePayload(interaction.guildId, 0));
  }

  if (id === 's:import_queue') {
    if (!await requireStaff(interaction)) return;

    const pending = await q(
      `SELECT * FROM pending_registrations
       WHERE status = 'PENDING' AND (guild_id = $1 OR guild_id IS NULL)
       ORDER BY created_at
       LIMIT 6`,
      [interaction.guildId]
    );

    if (!pending.length) {
      return replyEphemeral(interaction, {
        content: 'Google Forms import queue is empty.',
        components: [row(btn('s:home', '← Hub'))]
      });
    }

    const options = [];
    for (const registration of pending) {
      const token = truncate(registration.token || registration.form_response_id || registration.id, 16);
      options.push({
        label: truncate(`View ${token}`, 100),
        value: `view:${registration.id}`,
        description: 'Show raw form payload'
      });
      options.push({
        label: truncate(`Auto-Stage Team ${token}`, 100),
        value: `stage:${registration.id}`,
        description: 'Create verified players & DRAFT team automatically'
      });
      options.push({
        label: truncate(`Approve ${token}`, 100),
        value: `approve:${registration.id}`,
        description: 'Mark as reviewed only'
      });
      options.push({
        label: truncate(`Reject ${token}`, 100),
        value: `reject:${registration.id}`,
        description: 'Reject this submission'
      });
    }

    const select = new StringSelectMenuBuilder()
      .setCustomId('staff:import_action')
      .setPlaceholder('Review a form submission')
      .setMinValues(1)
      .setMaxValues(1)
      .addOptions(options.slice(0, 25));

    const lines = pending.map(r =>
      `• \`${r.form_response_id || r.id}\` — token \`${r.token || 'none'}\` — ${r.created_at.toISOString()}`
    );

    return replyEphemeral(interaction, {
      embeds: [embed('Pending Form Registrations', lines.join('\n'))],
      components: [row(select), row(btn('s:home', '← Hub'))]
    });
  }

  if (id === 's:lobby_credentials' || id.startsWith('staff:lobby_page:')) {
    if (!await requireStaff(interaction)) return;
    const page = id.startsWith('staff:lobby_page:') ? Number(id.slice('staff:lobby_page:'.length)) || 0 : 0;
    return replyEphemeral(interaction, await buildStaffMatchPickerPayload(interaction.guildId, 'lobby', page));
  }

  if (id === 's:upload_results' || id.startsWith('staff:result_page:')) {
    if (!await requireStaff(interaction)) return;
    const page = id.startsWith('staff:result_page:') ? Number(id.slice('staff:result_page:'.length)) || 0 : 0;
    return replyEphemeral(interaction, await buildStaffMatchPickerPayload(interaction.guildId, 'result', page));
  }

  if (id === 's:publish_results' || id.startsWith('staff:pub_result_page:')) {
    if (!await requireStaff(interaction)) return;
    const page = id.startsWith('staff:pub_result_page:') ? Number(id.slice('staff:pub_result_page:'.length)) || 0 : 0;
    return replyEphemeral(interaction, await buildStaffMatchPickerPayload(interaction.guildId, 'publish_result', page));
  }

  if (id === 's:audit_log') {
    if (!await requireStaff(interaction)) return;

    const entries = await q(
      `SELECT * FROM audit_log
       WHERE guild_id = $1
       ORDER BY created_at DESC
       LIMIT 10`,
      [interaction.guildId]
    );

    if (!entries.length) {
      return replyEphemeral(interaction, {
        content: 'Audit log is empty.',
        components: [row(btn('s:home', '← Hub'))]
      });
    }

    const lines = entries.map(e =>
      `• ${e.created_at.toISOString()} — \`${e.action}\` — ${e.entity_type || ''} \`${e.entity_id || ''}\` — <@${e.actor_discord_id || '0'}>`
    );

    return replyEphemeral(interaction, {
      embeds: [embed('Recent Audit Log', lines.join('\n'))],
      components: [row(btn('s:audit_export', 'Export Full Audit CSV', ButtonStyle.Primary), btn('s:home', '← Hub'))]
    });
  }

  if (id === 's:audit_export') {
    if (!await requireStaff(interaction)) return;
    const entries = await q(
      `SELECT created_at, action, entity_type, entity_id, actor_discord_id, reason
       FROM audit_log
       WHERE guild_id = $1
       ORDER BY created_at DESC
       LIMIT 500`,
      [interaction.guildId]
    );
    if (!entries.length) {
      return replyEphemeral(interaction, {
        content: 'Audit log is empty.',
        components: [row(btn('s:home', '← Hub'))]
      });
    }
    const esc = v => {
      const s = String(v ?? '');
      return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    };
    const csvLines = ['created_at,action,entity_type,entity_id,actor_discord_id,reason'];
    for (const e of entries) {
      csvLines.push([
        e.created_at.toISOString(),
        e.action,
        e.entity_type || '',
        e.entity_id || '',
        e.actor_discord_id || '',
        e.reason || ''
      ].map(esc).join(','));
    }
    return replyEphemeral(interaction, {
      content: `📎 Exported **${entries.length}** audit log entries:`,
      files: [new AttachmentBuilder(Buffer.from(csvLines.join('\n'), 'utf8'), { name: 'audit-log.csv' })],
      components: [row(btn('s:audit_log', '← Audit Log'), btn('s:home', '← Hub'))]
    });
  }

  if (id.startsWith('team:refresh:')) {
    const teamId = id.slice('team:refresh:'.length);
    const team = await one('SELECT * FROM teams WHERE id = $1', [teamId]);
    if (!team) throw userError('That team no longer exists.');

    const dashboard = await buildTeamDashboard(
      teamId,
      interaction.user.id,
      await isStaff(interaction)
    );
    return replyEphemeral(interaction, dashboard);
  }

  if (id.startsWith('team:remove_prompt:')) {
    const teamId = id.slice('team:remove_prompt:'.length);
    const team = await one('SELECT * FROM teams WHERE id = $1', [teamId]);
    if (!team) throw userError('That team no longer exists.');

    if (team.roster_locked) throw userError('Roster is locked.');
    if (team.captain_discord_id !== interaction.user.id && !await isStaff(interaction)) {
      throw userError('Only the captain or staff can remove members.');
    }

    const members = await q(
      `SELECT tm.*, p.ign
       FROM team_members tm
       LEFT JOIN players p
         ON p.guild_id = $3
        AND p.discord_user_id = tm.discord_user_id
       WHERE tm.team_id = $1 AND tm.discord_user_id <> $2
       ORDER BY tm.joined_at
       LIMIT 25`,
      [teamId, team.captain_discord_id, team.guild_id]
    );

    if (!members.length) {
      return replyEphemeral(interaction, { content: 'No removable members.' });
    }

    const select = new StringSelectMenuBuilder()
      .setCustomId(`team:remove_select:${teamId}`)
      .setPlaceholder('Choose a member to remove')
      .setMinValues(1)
      .setMaxValues(1)
      .addOptions(members.map(m => ({
        label: truncate(`Remove ${m.ign || m.discord_user_id}`, 100),
        value: m.discord_user_id,
        description: truncate(`${m.role} • ID ${m.discord_user_id}`, 100)
      })));

    return replyEphemeral(interaction, {
      content: 'Choose a member to remove.',
      components: [row(select)]
    });
  }

  if (id.startsWith('team:finalize:')) {
    const teamId = id.slice('team:finalize:'.length);
    const team = await one('SELECT * FROM teams WHERE id = $1', [teamId]);
    if (!team) throw userError('That team no longer exists.');

    if (team.roster_locked) throw userError('Roster is already locked.');
    if (team.captain_discord_id !== interaction.user.id && !await isStaff(interaction)) {
      throw userError('Only the captain or staff can finalize the roster.');
    }

    return replyEphemeral(interaction, {
      embeds: [
        embed(
          'Finalize roster?',
          'After confirmation, members, team name, tag, BGMI UIDs, and frozen IGNs cannot be changed without a logged admin override.'
        )
      ],
      components: [
        row(
          btn(`team:finalize_confirm:${teamId}`, 'Confirm Lock', ButtonStyle.Danger),
          btn(`team:finalize_cancel:${teamId}`, 'Cancel')
        )
      ]
    });
  }

  if (id.startsWith('team:finalize_cancel:')) {
    const teamId = id.slice('team:finalize_cancel:'.length);
    const dashboard = await buildTeamDashboard(
      teamId,
      interaction.user.id,
      await isStaff(interaction)
    );
    return replyEphemeral(interaction, dashboard);
  }

  if (id.startsWith('team:disband:')) {
    const teamId = id.slice('team:disband:'.length);
    const team = await one('SELECT * FROM teams WHERE id = $1', [teamId]);
    if (!team) throw userError('That team no longer exists.');
    if (team.roster_locked) {
      throw userError('Locked teams can only be disbanded by an Admin in Manage Teams.');
    }
    if (team.captain_discord_id !== interaction.user.id && !await isStaff(interaction)) {
      throw userError('Only the team captain or staff can disband a draft team.');
    }

    return replyEphemeral(interaction, {
      embeds: [
        embed(
          'Disband Draft Team?',
          `This permanently deletes **[${team.tag}] ${team.name}** and frees all roster members to join or create another team.`,
          0xf23f43
        )
      ],
      components: [
        row(
          btn(`team:disband_confirm:${teamId}`, 'Confirm Disband', ButtonStyle.Danger),
          btn(`team:finalize_cancel:${teamId}`, 'Cancel')
        )
      ]
    });
  }

  if (id.startsWith('team:disband_confirm:')) {
    const teamId = id.slice('team:disband_confirm:'.length);
    const staffActor = await isStaff(interaction);

    const deletedTeam = await tx(async c => {
      const teamRes = await c.query('SELECT * FROM teams WHERE id = $1 FOR UPDATE', [teamId]);
      const team = teamRes.rows[0];
      if (!team) throw userError('That team no longer exists.');
      if (team.roster_locked) {
        throw userError('Locked teams can only be disbanded by an Admin.');
      }
      if (team.captain_discord_id !== interaction.user.id && !staffActor) {
        throw userError('Only the team captain or staff can disband a draft team.');
      }

      await c.query('DELETE FROM teams WHERE id = $1', [teamId]);
      await audit(
        {
          guildId: team.guild_id,
          actorId: interaction.user.id,
          action: 'TEAM_DISBANDED_CAPTAIN',
          entityType: 'team',
          entityId: teamId,
          before: { tag: team.tag, name: team.name, captain: team.captain_discord_id }
        },
        c
      );
      return team;
    });

    if (deletedTeam.role_id && interaction.guild) {
      await interaction.guild.roles.delete(deletedTeam.role_id, 'Draft team disbanded').catch(() => {});
    }

    await refreshPanels(client, interaction.guildId);
    return replyEphemeral(interaction, {
      content: `✅ Disbanded draft team **[${deletedTeam.tag}] ${deletedTeam.name}**.`,
      embeds: [],
      components: []
    });
  }

  if (id.startsWith('team:finalize_confirm:')) {
    const teamId = id.slice('team:finalize_confirm:'.length);
    const staffActor = await isStaff(interaction);

    await tx(async c => {
      const teamResult = await c.query(
        'SELECT * FROM teams WHERE id = $1 FOR UPDATE',
        [teamId]
      );
      const team = teamResult.rows[0];

      if (!team) throw userError('That team no longer exists.');
      if (team.roster_locked) throw userError('Roster is already locked.');

      if (team.captain_discord_id !== interaction.user.id && !staffActor) {
        throw userError('Only the captain or staff can finalize the roster.');
      }

      const tournamentResult = await c.query(
        'SELECT * FROM tournaments WHERE id = $1',
        [team.tournament_id]
      );
      const tournament = tournamentResult.rows[0];
      if (!tournament) throw userError('Tournament no longer exists.');

      const membersResult = await c.query(
        `SELECT tm.*, p.bgmi_uid, p.ign, p.verification_status
         FROM team_members tm
         LEFT JOIN players p
           ON p.guild_id = $2
          AND p.discord_user_id = tm.discord_user_id
         WHERE tm.team_id = $1
         ORDER BY tm.joined_at`,
        [teamId, team.guild_id]
      );
      const members = membersResult.rows;

      if (!members.length) {
        throw userError('Cannot finalize an empty roster.');
      }

      const maxRoster = Number(tournament.team_size) + Number(tournament.max_subs);
      if (members.length > maxRoster) {
        throw userError(`Roster exceeds maximum allowed size (${maxRoster}).`);
      }

      const unverified = members.filter(
        m => m.verification_status !== 'VERIFIED' || !m.bgmi_uid || !m.ign
      );
      if (unverified.length) {
        throw userError('Every roster member must have an approved BGMI verification before locking.');
      }

      await c.query(
        `UPDATE team_invites
         SET status = 'CANCELLED', responded_at = now()
         WHERE team_id = $1 AND status = 'PENDING'`,
        [teamId]
      );

      await c.query(
        `UPDATE teams
         SET roster_locked = TRUE,
             status = 'CONFIRMED',
             locked_at = now(),
             locked_by = $2
         WHERE id = $1`,
        [teamId, interaction.user.id]
      );

      for (const member of members) {
        const { discordNickname, expectedMatchName } = formatNames(
          team.tag,
          member.ign,
          tournament.nickname_policy
        );

        await c.query(
          `INSERT INTO roster_snapshots (
             team_id, tournament_id, discord_user_id, bgmi_uid,
             frozen_ign, discord_nickname, expected_match_name, role
           ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
          [
            teamId,
            team.tournament_id,
            member.discord_user_id,
            member.bgmi_uid,
            member.ign,
            discordNickname,
            expectedMatchName,
            member.role
          ]
        );
      }

      await audit(
        {
          guildId: team.guild_id,
          actorId: interaction.user.id,
          action: 'TEAM_ROSTER_FINALIZED',
          entityType: 'team',
          entityId: teamId,
          after: {
            tag: team.tag,
            memberCount: members.length,
            nicknamePolicy: tournament.nickname_policy
          }
        },
        c
      );

      await enqueue('ASSIGN_TEAM_ROLES_AND_NICKNAMES', { teamId }, c);
    });

    scheduleOutboxKick();
    await refreshPanels(client, interaction.guildId);
    notifyBroadcastUpdate(interaction.guildId);

    const dashboard = await buildTeamDashboard(
      teamId,
      interaction.user.id,
      staffActor
    );
    return replyEphemeral(interaction, dashboard);
  }

  if (id.startsWith('invite:accept:')) {
    const inviteId = id.slice('invite:accept:'.length);

    const acceptedTeam = await tx(async c => {
      const inviteRes = await c.query(
        'SELECT * FROM team_invites WHERE id = $1 FOR UPDATE',
        [inviteId]
      );
      const invite = inviteRes.rows[0];
      if (!invite) throw userError('That invitation no longer exists.');
      if (invite.discord_user_id !== interaction.user.id) {
        throw userError('This invitation is not for your Discord account.');
      }
      if (invite.status !== 'PENDING') {
        throw userError(`This invitation has already been ${invite.status.toLowerCase()}.`);
      }
      if (new Date(invite.expires_at).getTime() <= Date.now()) {
        await c.query(
          `UPDATE team_invites SET status = 'EXPIRED', responded_at = now() WHERE id = $1`,
          [inviteId]
        );
        throw userError('This invitation has expired.');
      }

      const teamRes = await c.query(
        'SELECT * FROM teams WHERE id = $1 FOR UPDATE',
        [invite.team_id]
      );
      const team = teamRes.rows[0];
      if (!team) throw userError('That team no longer exists.');
      if (team.roster_locked) throw userError('That team roster is already locked.');

      const tournamentRes = await c.query(
        'SELECT * FROM tournaments WHERE id = $1',
        [team.tournament_id]
      );
      const tournament = tournamentRes.rows[0];
      if (!tournament || tournament.status !== 'ACTIVE') {
        throw userError('This tournament is no longer active.');
      }

      const player = await getPlayer(team.guild_id, interaction.user.id, c);
      if (!player || player.verification_status !== 'VERIFIED') {
        throw userError('You must have an approved BGMI verification before joining a team.');
      }

      const existingTeam = await getTeamForUser(team.tournament_id, interaction.user.id, c);
      if (existingTeam) {
        throw userError(`You are already on team ${existingTeam.name} [${existingTeam.tag}].`);
      }

      const countRes = await c.query(
        'SELECT COUNT(*)::int AS cnt FROM team_members WHERE team_id = $1',
        [team.id]
      );
      const currentCount = countRes.rows[0].cnt;
      const maxRoster = Number(tournament.team_size) + Number(tournament.max_subs);
      if (currentCount >= maxRoster) {
        throw userError(`That team is already full (${maxRoster} players max).`);
      }

      const role = currentCount < Number(tournament.team_size) ? 'PLAYER' : 'SUB';

      await c.query(
        `INSERT INTO team_members (team_id, tournament_id, discord_user_id, role)
         VALUES ($1, $2, $3, $4)`,
        [team.id, team.tournament_id, interaction.user.id, role]
      );

      await c.query(
        `UPDATE team_invites
         SET status = 'ACCEPTED', responded_at = now()
         WHERE id = $1`,
        [inviteId]
      );

      await audit(
        {
          guildId: team.guild_id,
          actorId: interaction.user.id,
          action: 'TEAM_INVITE_ACCEPTED',
          entityType: 'team',
          entityId: team.id,
          after: { inviteId, role }
        },
        c
      );

      return team;
    });

    return replyEphemeral(interaction, {
      content: `✅ You joined **${acceptedTeam.name} [${acceptedTeam.tag}]**.`
    });
  }

  if (id.startsWith('invite:decline:')) {
    const inviteId = id.slice('invite:decline:'.length);

    const team = await tx(async c => {
      const inviteRes = await c.query(
        'SELECT * FROM team_invites WHERE id = $1 FOR UPDATE',
        [inviteId]
      );
      const invite = inviteRes.rows[0];
      if (!invite) throw userError('That invitation no longer exists.');
      if (invite.discord_user_id !== interaction.user.id) {
        throw userError('This invitation is not for your Discord account.');
      }
      if (invite.status !== 'PENDING') {
        throw userError(`This invitation has already been ${invite.status.toLowerCase()}.`);
      }

      await c.query(
        `UPDATE team_invites
         SET status = 'DECLINED', responded_at = now()
         WHERE id = $1`,
        [inviteId]
      );

      const teamRes = await c.query('SELECT * FROM teams WHERE id = $1', [invite.team_id]);
      const foundTeam = teamRes.rows[0];

      if (foundTeam) {
        await audit(
          {
            guildId: foundTeam.guild_id,
            actorId: interaction.user.id,
            action: 'TEAM_INVITE_DECLINED',
            entityType: 'team',
            entityId: foundTeam.id,
            after: { inviteId }
          },
          c
        );
      }

      return foundTeam;
    });

    return replyEphemeral(interaction, {
      content: team
        ? `Declined invitation to **${team.name} [${team.tag}]**.`
        : 'Invitation declined.'
    });
  }

  if (id.startsWith('team:leave:')) {
    const teamId = id.slice('team:leave:'.length);

    const leftTeam = await tx(async c => {
      const teamRes = await c.query('SELECT * FROM teams WHERE id = $1 FOR UPDATE', [teamId]);
      const team = teamRes.rows[0];
      if (!team) throw userError('That team no longer exists.');
      if (team.roster_locked) {
        throw userError('This roster is locked. Ask an Admin to unlock the roster before leaving.');
      }
      if (team.captain_discord_id === interaction.user.id) {
        throw userError('Team captains cannot leave directly. Ask an Admin to transfer captaincy or disband the team.');
      }

      const removed = await c.query(
        `DELETE FROM team_members
         WHERE team_id = $1 AND discord_user_id = $2
         RETURNING *`,
        [teamId, interaction.user.id]
      );
      if (!removed.rows.length) {
        throw userError('You are no longer on this team.');
      }

      if (team.role_id) {
        await enqueue(
          'REMOVE_TEAM_ROLE',
          { guildId: team.guild_id, discordUserId: interaction.user.id, roleId: team.role_id },
          c
        );
      }

      await audit(
        {
          guildId: team.guild_id,
          actorId: interaction.user.id,
          action: 'TEAM_MEMBER_LEFT',
          entityType: 'team',
          entityId: team.id,
          before: { role: removed.rows[0].role }
        },
        c
      );

      return team;
    });

    scheduleOutboxKick();
    await refreshPanels(client, interaction.guildId);
    return replyEphemeral(interaction, {
      content: `✅ You left **${leftTeam.name} [${leftTeam.tag}]**. You can now join or create another team.`,
      embeds: [],
      components: []
    });
  }

  if (id.startsWith('match:lobby:')) {
    const matchId = id.slice('match:lobby:'.length);
    return replyEphemeral(interaction, await lobbyCardPayload(matchId, interaction.user.id));
  }

  if (id.startsWith('match:checkin:')) {
    const matchId = id.slice('match:checkin:'.length);

    await tx(async c => {
      const matchRes = await c.query(
        `SELECT m.*, s.status AS stage_status, tr.guild_id
         FROM matches m
         JOIN stages s ON s.id = m.stage_id
         JOIN tournaments tr ON tr.id = m.tournament_id
         WHERE m.id = $1`,
        [matchId]
      );
      const match = matchRes.rows[0];
      if (!match) throw userError('That match no longer exists.');
      if (match.status !== 'PUBLISHED' || match.stage_status !== 'ACTIVE') {
        throw userError('Check-in is only open for active published matches.');
      }

      const team = await getTeamForUser(match.tournament_id, interaction.user.id, c);
      if (!team) throw userError('You are not on a team for this tournament.');

      const elimRes = await c.query(
        `SELECT 1 FROM qualifications
         WHERE tournament_id = $1 AND team_id = $2 AND status = 'ELIMINATED' LIMIT 1`,
        [match.tournament_id, team.id]
      );
      if (elimRes.rows.length) {
        throw userError('Eliminated teams cannot check in.');
      }

      const upd = await c.query(
        `UPDATE match_teams
         SET check_in_status = 'CHECKED_IN'
         WHERE match_id = $1 AND team_id = $2
         RETURNING *`,
        [matchId, team.id]
      );
      if (!upd.rows.length) {
        throw userError('Your team is not assigned to this lobby.');
      }

      await audit(
        {
          guildId: match.guild_id,
          actorId: interaction.user.id,
          action: 'MATCH_TEAM_CHECKED_IN',
          entityType: 'match',
          entityId: matchId,
          after: { teamId: team.id, tag: team.tag }
        },
        c
      );
    });

    notifyBroadcastUpdate(interaction.guildId);
    return replyEphemeral(interaction, await lobbyCardPayload(matchId, interaction.user.id));
  }

  return replyEphemeral(interaction, { content: 'Unknown button action.' });
}

async function handleStringSelect(interaction) {
  const id = interaction.customId;
  const value = interaction.values[0];

  if (await handleStaffAdminSelect(interaction, client)) return;

  /* Select menus that open modals MUST NOT defer first. */

  if (id === 'staff:lobby_select') {
    if (!await requireStaff(interaction)) return;

    const match = await one('SELECT * FROM matches WHERE id = $1', [value]);
    if (!match) throw userError('That match no longer exists.');

    const modal = makeModal(
      `modal:lobby_credentials:${match.id}`,
      truncate(`Lobby — M${match.match_number} ${match.lobby_name}`, 45),
      [
        row(text('room_id', 'BGMI Room ID', TextInputStyle.Short, {
          value: match.room_id || '',
          maxLength: 64
        })),
        row(text('room_password', 'Room Password', TextInputStyle.Short, {
          value: match.room_password ? decryptSecret(match.room_password) : '',
          maxLength: 64
        })),
        row(text('notes', 'Notes (optional)', TextInputStyle.Paragraph, {
          required: false,
          value: match.notes || '',
          maxLength: 400
        }))
      ]
    );

    return interaction.showModal(modal);
  }

  if (id === 'staff:result_select') {
    if (!await requireStaff(interaction)) return;

    const match = await one('SELECT * FROM matches WHERE id = $1', [value]);
    if (!match) throw userError('That match no longer exists.');
    if (match.status !== 'PUBLISHED') {
      throw userError('Only published matches can receive results.');
    }

    const published = await one(
      `SELECT COUNT(*)::int AS cnt
       FROM results
       WHERE match_id = $1 AND status = 'PUBLISHED'`,
      [match.id]
    );
    if (published?.cnt > 0) {
      throw userError('Results for this match are already published and cannot be overwritten.');
    }

    const draftRows = await q(
      `SELECT r.rank, r.kills, t.tag
       FROM results r
       JOIN teams t ON t.id = r.team_id
       WHERE r.match_id = $1 AND r.status = 'DRAFT'
       ORDER BY r.rank`,
      [match.id]
    );
    const assignedRows = draftRows.length
      ? []
      : await q(
          `SELECT mt.slot, t.tag
           FROM match_teams mt
           JOIN teams t ON t.id = mt.team_id
           WHERE mt.match_id = $1
           ORDER BY mt.slot`,
          [match.id]
        );
    const prefillCsv = draftRows.length
      ? draftRows.map(r => `${r.tag},${r.rank},${r.kills}`).join('\n')
      : assignedRows.map(t => `${t.tag},,`).join('\n');

    const modal = makeModal(
      `modal:upload_results:${match.id}`,
      truncate(`Results — M${match.match_number} ${match.lobby_name}`, 45),
      [
        row(text('csv', 'CSV rows: TAG,rank,kills', TextInputStyle.Paragraph, {
          ...(prefillCsv ? { value: truncate(prefillCsv, 4000) } : {}),
          placeholder: 'ABCD,1,8\nWXYZ,2,5',
          maxLength: 4000
        })),
        row(text('proof_url', 'Scoreboard Screenshot URL (optional)', TextInputStyle.Short, {
          required: false,
          value: match.proof_url || '',
          placeholder: 'https://cdn.discordapp.com/...',
          maxLength: 400
        }))
      ]
    );

    return interaction.showModal(modal);
  }

  /* Remaining string selects can defer (bulk verify updates in place). */
  if (id === 'staff:verify_bulk_approve' || id === 'staff:verify_bulk_reject') {
    await deferInPlace(interaction);
    if (!await requireStaff(interaction)) return;
    const approved = id === 'staff:verify_bulk_approve';
    await applyBulkVerification(interaction, interaction.values, approved);
    return replyEphemeral(interaction, await buildVerificationQueuePayload(interaction.guildId, 0));
  }

  if (interaction.message?.flags?.has?.(MessageFlags.Ephemeral)) {
    await deferInPlace(interaction);
  } else {
    await deferEphemeral(interaction);
  }

  if (id === 'staff:verify_action') {
    if (!await requireStaff(interaction)) return;

    const [action, targetUserId] = value.split(':');
    if (!['approve', 'reject'].includes(action) || !targetUserId) {
      throw userError('Invalid verification action.');
    }

    const approved = action === 'approve';
    const nextStatus = approved ? 'VERIFIED' : 'REJECTED';

    const updated = await tx(async c => {
      const existing = await getPlayer(interaction.guildId, targetUserId, c);
      if (!existing) throw userError('Player verification record not found.');

      const res = await c.query(
        `UPDATE players
         SET verification_status = $3,
             verified_at = now(),
             verified_by = $4,
             updated_at = now()
         WHERE guild_id = $1 AND discord_user_id = $2
         RETURNING *`,
        [interaction.guildId, targetUserId, nextStatus, interaction.user.id]
      );

      await audit(
        {
          guildId: interaction.guildId,
          actorId: interaction.user.id,
          action: approved ? 'PLAYER_VERIFIED' : 'PLAYER_REJECTED',
          entityType: 'player',
          entityId: targetUserId,
          before: {
            bgmiUid: existing.bgmi_uid,
            ign: existing.ign,
            status: existing.verification_status
          },
          after: {
            bgmiUid: existing.bgmi_uid,
            ign: existing.ign,
            status: nextStatus
          }
        },
        c
      );

      await enqueue(
        'ASSIGN_VERIFIED_ROLE',
        {
          guildId: interaction.guildId,
          discordUserId: targetUserId,
          verified: approved
        },
        c
      );

      return res.rows[0];
    });

    scheduleOutboxKick();
    await refreshPanels(client, interaction.guildId);
    notifyBroadcastUpdate(interaction.guildId);

    return replyEphemeral(interaction, {
      content: `${approved ? '✅ Approved' : '❌ Rejected'} <@${targetUserId}> (\`${updated.bgmi_uid}\` / \`${updated.ign}\`).`
    });
  }

  if (id === 'staff:import_action') {
    if (!await requireStaff(interaction)) return;

    const [action, regId] = value.split(':');
    if (!['view', 'stage', 'approve', 'reject'].includes(action) || !regId) {
      throw userError('Invalid import queue action.');
    }

    if (action === 'view') {
      const reg = await one('SELECT * FROM pending_registrations WHERE id = $1', [regId]);
      if (!reg) throw userError('Registration entry not found.');

      const payloadText = JSON.stringify(reg.raw_payload, null, 2);
      const errorsText = Array.isArray(reg.validation_errors) && reg.validation_errors.length
        ? `\n\nValidation notes: ${JSON.stringify(reg.validation_errors)}`
        : '';

      return replyEphemeral(interaction, {
        embeds: [
          embed(
            `Form Submission — ${reg.form_response_id || reg.id}`,
            `Status: **${reg.status}** | Token: \`${reg.token || 'none'}\`\n\`\`\`json\n${truncate(payloadText, 3500)}\n\`\`\`${truncate(errorsText, 300)}`
          )
        ]
      });
    }

    if (action === 'stage') {
      const staged = await tx(async c => {
        const regRes = await c.query(
          'SELECT * FROM pending_registrations WHERE id = $1 FOR UPDATE',
          [regId]
        );
        const reg = regRes.rows[0];
        if (!reg) throw userError('Registration entry not found.');
        if (reg.status !== 'PENDING') {
          throw userError(`Submission is already ${reg.status}.`);
        }

        const tournament = await requireTournament(interaction.guildId, c);
        const answers = reg.raw_payload?.answers || {};
        const teamName = String(answers['Team name'] || '').trim();
        const teamTag = String(answers['Team tag'] || '').trim().toUpperCase();
        const capId = String(answers['Captain Discord user ID'] || '').replace(/\D/g, '');
        const capUid = String(answers['Captain BGMI UID'] || '').replace(/\D/g, '');
        const capIgn = String(answers['Captain exact IGN'] || '').trim();

        if (!teamName || !/^[A-Z0-9]{2,5}$/.test(teamTag) || !capId || !/^\d{5,20}$/.test(capUid) || !capIgn) {
          throw userError('Form submission is missing valid Team name, 2-5 char Tag, Captain Discord ID, BGMI UID, or IGN.');
        }

        const rosterEntries = [{ discordId: capId, uid: capUid, ign: capIgn, role: 'CAPTAIN' }];
        const slotKeys = [
          ['Player 2 Discord ID', 'Player 2 BGMI UID', 'Player 2 IGN', 'PLAYER'],
          ['Player 3 Discord ID', 'Player 3 BGMI UID', 'Player 3 IGN', 'PLAYER'],
          ['Player 4 Discord ID', 'Player 4 BGMI UID', 'Player 4 IGN', 'PLAYER'],
          ['Substitute Discord ID', 'Substitute BGMI UID', 'Substitute IGN', 'SUB']
        ];
        for (const [idKey, uidKey, ignKey, role] of slotKeys) {
          const dId = String(answers[idKey] || '').replace(/\D/g, '');
          const bUid = String(answers[uidKey] || '').replace(/\D/g, '');
          const pIgn = String(answers[ignKey] || '').trim();
          if (dId && /^\d{5,20}$/.test(bUid) && pIgn) {
            rosterEntries.push({ discordId: dId, uid: bUid, ign: pIgn, role });
          }
        }

        const dupTeam = await c.query(
          `SELECT 1 FROM teams WHERE tournament_id = $1 AND (UPPER(tag) = $2 OR LOWER(name) = LOWER($3)) LIMIT 1`,
          [tournament.id, teamTag, teamName]
        );
        if (dupTeam.rows.length) {
          throw userError(`A team named "${teamName}" or tag [${teamTag}] already exists.`);
        }

        const newTeamId = shortId('team');
        await c.query(
          `INSERT INTO teams (id, tournament_id, guild_id, name, tag, captain_discord_id, status, roster_locked)
           VALUES ($1, $2, $3, $4, $5, $6, 'DRAFT', FALSE)`,
          [newTeamId, tournament.id, interaction.guildId, teamName, teamTag, capId]
        );

        for (const entry of rosterEntries) {
          await c.query(
            `INSERT INTO players (
               guild_id, discord_user_id, bgmi_uid, ign, registration_token,
               verification_status, verified_at, verified_by
             ) VALUES ($1, $2, $3, $4, $5, 'VERIFIED', now(), $6)
             ON CONFLICT (guild_id, discord_user_id) DO UPDATE SET
               bgmi_uid = EXCLUDED.bgmi_uid,
               ign = EXCLUDED.ign,
               verification_status = 'VERIFIED',
               verified_at = now(),
               verified_by = EXCLUDED.verified_by,
               updated_at = now()`,
            [interaction.guildId, entry.discordId, entry.uid, entry.ign, reg.token, interaction.user.id]
          );

          await c.query(
            `INSERT INTO team_members (team_id, tournament_id, discord_user_id, role)
             VALUES ($1, $2, $3, $4)
             ON CONFLICT (tournament_id, discord_user_id) DO NOTHING`,
            [newTeamId, tournament.id, entry.discordId, entry.role]
          );

          await enqueue(
            'ASSIGN_VERIFIED_ROLE',
            { guildId: interaction.guildId, discordUserId: entry.discordId, verified: true },
            c
          );
        }

        await c.query(
          `UPDATE pending_registrations
           SET status = 'STAGED', reviewed_by = $2, reviewed_at = now()
           WHERE id = $1`,
          [regId, interaction.user.id]
        );

        await audit(
          {
            guildId: interaction.guildId,
            actorId: interaction.user.id,
            action: 'FORM_IMPORT_STAGED',
            entityType: 'team',
            entityId: newTeamId,
            after: { regId, teamTag, teamName, memberCount: rosterEntries.length }
          },
          c
        );

        return { teamId: newTeamId, teamTag, teamName, count: rosterEntries.length };
      });

      scheduleOutboxKick();
      await refreshPanels(client, interaction.guildId);
      return replyEphemeral(interaction, {
        content: `✅ Staged **[${staged.teamTag}] ${staged.teamName}** as a DRAFT team with **${staged.count}** verified player(s). Captain can open **My Team -> Finalize Roster** to lock.`
      });
    }

    const nextStatus = action === 'approve' ? 'APPROVED' : 'REJECTED';

    await tx(async c => {
      const regRes = await c.query(
        'SELECT * FROM pending_registrations WHERE id = $1 FOR UPDATE',
        [regId]
      );
      const reg = regRes.rows[0];
      if (!reg) throw userError('Registration entry not found.');

      await c.query(
        `UPDATE pending_registrations
         SET status = $2, reviewed_by = $3, reviewed_at = now()
         WHERE id = $1`,
        [regId, nextStatus, interaction.user.id]
      );

      await audit(
        {
          guildId: interaction.guildId,
          actorId: interaction.user.id,
          action: action === 'approve' ? 'FORM_IMPORT_APPROVED' : 'FORM_IMPORT_REJECTED',
          entityType: 'pending_registration',
          entityId: regId,
          before: { status: reg.status },
          after: { status: nextStatus }
        },
        c
      );
    });

    await refreshPanels(client, interaction.guildId);

    return replyEphemeral(interaction, {
      content: `Marked form submission \`${regId}\` as **${nextStatus}**. Players must still verify and finalize their roster in Discord.`,
      components: [row(btn('s:import_queue', '← Form Queue'), btn('s:home', '← Hub'))]
    });
  }

  if (id === 'staff:publish_results_select') {
    if (!await requireStaff(interaction)) return;

    const matchId = value;
    const settings = await getGuildSettings(interaction.guildId);

    const published = await tx(async c => {
      const matchRes = await c.query(
        'SELECT * FROM matches WHERE id = $1 FOR UPDATE',
        [matchId]
      );
      const match = matchRes.rows[0];
      if (!match) throw userError('That match no longer exists.');

      const existingPublished = await c.query(
        `SELECT COUNT(*)::int AS cnt
         FROM results
         WHERE match_id = $1 AND status = 'PUBLISHED'`,
        [matchId]
      );
      if (existingPublished.rows[0].cnt > 0) {
        throw userError('Results for this match are already published and cannot be overwritten.');
      }

      if (settings.requireTwoPersonApproval) {
        const selfSubmitted = await c.query(
          `SELECT 1 FROM results
           WHERE match_id = $1 AND status = 'DRAFT' AND submitted_by = $2
           LIMIT 1`,
          [matchId, interaction.user.id]
        );
        if (selfSubmitted.rows.length) {
          throw userError('Two-person approval is enabled in Bot Settings: a different Mod/Admin must publish these results.');
        }
      }

      const updated = await c.query(
        `UPDATE results
         SET status = 'PUBLISHED',
             published_by = $2,
             published_at = now()
         WHERE match_id = $1 AND status = 'DRAFT'
         RETURNING *`,
        [matchId, interaction.user.id]
      );

      if (!updated.rows.length) {
        throw userError('No draft results found for this match.');
      }

      await audit(
        {
          guildId: interaction.guildId,
          actorId: interaction.user.id,
          action: 'MATCH_RESULTS_PUBLISHED',
          entityType: 'match',
          entityId: matchId,
          after: { rowCount: updated.rows.length, proofUrl: match.proof_url || null }
        },
        c
      );

      const summaryRows = await c.query(
        `SELECT r.rank, r.kills, r.total_points, t.tag, t.name
         FROM results r
         JOIN teams t ON t.id = r.team_id
         WHERE r.match_id = $1 AND r.status = 'PUBLISHED'
         ORDER BY r.rank`,
        [matchId]
      );

      return { match, rows: summaryRows.rows };
    });

    if (published.match.thread_id) {
      const thread = await client.channels.fetch(published.match.thread_id).catch(() => null);
      if (thread?.isThread?.()) {
        await thread.setArchived(true, 'Match results published').catch(() => {});
      }
    }

    if (settings.autoAnnounce && settings.publicChannelId) {
      await postPublicBoard(client, interaction.guildId, 'standings', published.match.stage_id).catch(() => {});
    }
    await refreshPanels(client, interaction.guildId);
    notifyBroadcastUpdate(interaction.guildId);

    const lines = published.rows.map(r =>
      `**#${r.rank}** [${r.tag}] ${r.name} — ${r.kills} kills • ${r.total_points} pts`
    );
    if (published.match.proof_url) {
      lines.push(`\nProof: ${published.match.proof_url}`);
    }

    return replyEphemeral(interaction, {
      embeds: [
        embed(
          `Published Results — M${published.match.match_number} Lobby ${published.match.lobby_name}`,
          lines.join('\n')
        )
      ],
      components: [row(btn('s:phase:scores', '← Scores Drawer'), btn('s:home', '← Hub'))]
    });
  }

  if (id.startsWith('team:remove_select:')) {
    const teamId = id.slice('team:remove_select:'.length);
    const targetUserId = value;
    const staffActor = await isStaff(interaction);

    await tx(async c => {
      const teamRes = await c.query(
        'SELECT * FROM teams WHERE id = $1 FOR UPDATE',
        [teamId]
      );
      const team = teamRes.rows[0];
      if (!team) throw userError('That team no longer exists.');
      if (team.roster_locked) throw userError('Roster is locked.');
      if (team.captain_discord_id !== interaction.user.id && !staffActor) {
        throw userError('Only the captain or staff can remove members.');
      }
      if (targetUserId === team.captain_discord_id) {
        throw userError('The team captain cannot be removed.');
      }

      const deleted = await c.query(
        `DELETE FROM team_members
         WHERE team_id = $1 AND discord_user_id = $2
         RETURNING *`,
        [teamId, targetUserId]
      );

      if (!deleted.rows.length) {
        throw userError('That member is not on this team.');
      }

      if (team.role_id) {
        await enqueue(
          'REMOVE_TEAM_ROLE',
          { guildId: team.guild_id, discordUserId: targetUserId, roleId: team.role_id },
          c
        );
      }

      await audit(
        {
          guildId: team.guild_id,
          actorId: interaction.user.id,
          action: 'TEAM_MEMBER_REMOVED',
          entityType: 'team',
          entityId: teamId,
          before: { discordUserId: targetUserId }
        },
        c
      );
    });

    scheduleOutboxKick();
    await refreshPanels(client, interaction.guildId);
    const dashboard = await buildTeamDashboard(
      teamId,
      interaction.user.id,
      staffActor
    );
    return replyEphemeral(interaction, dashboard);
  }

  if (id === 'match:lobby_select') {
    return replyEphemeral(interaction, await lobbyCardPayload(value, interaction.user.id));
  }

  return replyEphemeral(interaction, { content: 'Unknown selection action.' });
}

async function handleUserSelect(interaction) {
  const id = interaction.customId;

  await deferEphemeral(interaction);

  if (id.startsWith('team:invite_select:')) {
    const teamId = id.slice('team:invite_select:'.length);
    const targetUserId = interaction.values[0];
    const targetUser = interaction.users.get(targetUserId) || null;

    if (targetUser?.bot) {
      throw userError('You cannot invite a bot account.');
    }

    const staffActor = await isStaff(interaction);

    const inviteInfo = await tx(async c => {
      const teamRes = await c.query(
        'SELECT * FROM teams WHERE id = $1 FOR UPDATE',
        [teamId]
      );
      const team = teamRes.rows[0];
      if (!team) throw userError('That team no longer exists.');
      if (team.roster_locked) throw userError('Roster is locked.');
      if (team.captain_discord_id !== interaction.user.id && !staffActor) {
        throw userError('Only the captain or staff can invite members.');
      }

      const tournamentRes = await c.query(
        'SELECT * FROM tournaments WHERE id = $1',
        [team.tournament_id]
      );
      const tournament = tournamentRes.rows[0];
      if (!tournament || tournament.status !== 'ACTIVE') {
        throw userError('This tournament is no longer active.');
      }

      const player = await getPlayer(team.guild_id, targetUserId, c);
      if (!player || player.verification_status !== 'VERIFIED') {
        throw userError(`<@${targetUserId}> must have an approved BGMI verification before joining a team.`);
      }

      const existingTeam = await getTeamForUser(team.tournament_id, targetUserId, c);
      if (existingTeam) {
        throw userError(`<@${targetUserId}> is already on team ${existingTeam.name} [${existingTeam.tag}].`);
      }

      const countRes = await c.query(
        'SELECT COUNT(*)::int AS cnt FROM team_members WHERE team_id = $1',
        [team.id]
      );
      const maxRoster = Number(tournament.team_size) + Number(tournament.max_subs);
      if (countRes.rows[0].cnt >= maxRoster) {
        throw userError(`Your team already reached the maximum roster size (${maxRoster}).`);
      }

      const existingInvite = await c.query(
        `SELECT id FROM team_invites
         WHERE team_id = $1 AND discord_user_id = $2 AND status = 'PENDING' AND expires_at > now()`,
        [team.id, targetUserId]
      );
      if (existingInvite.rows.length) {
        throw userError(`<@${targetUserId}> already has a pending invitation to this team.`);
      }

      await c.query(
        `UPDATE team_invites
         SET status = 'EXPIRED', responded_at = now()
         WHERE team_id = $1 AND discord_user_id = $2 AND status = 'PENDING' AND expires_at <= now()`,
        [team.id, targetUserId]
      );

      const inviteId = shortId('inv');
      await c.query(
        `INSERT INTO team_invites (
           id, team_id, tournament_id, discord_user_id, invited_by, status, expires_at
         ) VALUES ($1, $2, $3, $4, $5, 'PENDING', now() + interval '24 hours')`,
        [inviteId, team.id, team.tournament_id, targetUserId, interaction.user.id]
      );

      await audit(
        {
          guildId: team.guild_id,
          actorId: interaction.user.id,
          action: 'TEAM_INVITE_SENT',
          entityType: 'team',
          entityId: team.id,
          after: { inviteId, targetUserId }
        },
        c
      );

      return { inviteId, team };
    });

    let dmSent = false;
    try {
      const user = targetUser || await client.users.fetch(targetUserId);
      await user.send({
        embeds: [
          embed(
            `Team Invitation — ${inviteInfo.team.name} [${inviteInfo.team.tag}]`,
            `<@${interaction.user.id}> invited you to join **${inviteInfo.team.name} [${inviteInfo.team.tag}]**.\n\nThis invitation expires in 24 hours.`
          )
        ],
        components: [
          row(
            btn(`invite:accept:${inviteInfo.inviteId}`, 'Accept', ButtonStyle.Success),
            btn(`invite:decline:${inviteInfo.inviteId}`, 'Decline', ButtonStyle.Danger)
          )
        ]
      });
      dmSent = true;
    } catch {
      dmSent = false;
    }

    return replyEphemeral(interaction, {
      content: dmSent
        ? `✅ Sent an invitation DM to <@${targetUserId}> (they can also accept via **My Team**).`
        : `✅ Created invitation for <@${targetUserId}>. Could not DM them (DMs may be disabled), so ask them to click **My Team** on the member panel to accept.`
    });
  }

  return replyEphemeral(interaction, { content: 'Unknown user selection action.' });
}

async function handleModal(interaction) {
  const id = interaction.customId;

  if (await handleStaffAdminModal(interaction, client)) return;

  const isStaffModal = id.startsWith('modal:lobby_')
    || id.startsWith('modal:upload_results:')
    || ['modal:create_tournament', 'modal:generate_plan', 'modal:publish_schedule', 'modal:advance_bracket'].includes(id);

  if (interaction.isFromMessage?.() && interaction.message?.flags?.has?.(MessageFlags.Ephemeral)) {
    await deferInPlace(interaction);
  } else {
    await deferEphemeral(interaction);
  }

  if (id === 'modal:verify') {
    const bgmiUid = interaction.fields.getTextInputValue('bgmi_uid').trim();
    const ign = interaction.fields.getTextInputValue('ign').trim();
    const token = interaction.fields.getTextInputValue('token').trim() || null;

    if (!/^\d{5,20}$/.test(bgmiUid)) {
      throw userError('BGMI UID must contain 5 to 20 digits only.');
    }
    if (!ign || ign.length > 32) {
      throw userError('IGN must be between 1 and 32 characters.');
    }

    await tx(async c => {
      const lockedCheck = await c.query(
        `SELECT 1
         FROM roster_snapshots rs
         JOIN teams t ON t.id = rs.team_id
         JOIN tournaments tr ON tr.id = t.tournament_id
         WHERE tr.guild_id = $1
           AND tr.status = 'ACTIVE'
           AND rs.discord_user_id = $2
         LIMIT 1`,
        [interaction.guildId, interaction.user.id]
      );
      if (lockedCheck.rows.length) {
        throw userError('Your roster is locked in the active tournament. Staff override is required to change your BGMI ID.');
      }

      const duplicateUid = await c.query(
        `SELECT discord_user_id
         FROM players
         WHERE guild_id = $1 AND bgmi_uid = $2 AND discord_user_id <> $3`,
        [interaction.guildId, bgmiUid, interaction.user.id]
      );
      if (duplicateUid.rows.length) {
        throw userError('That BGMI UID is already registered to another Discord account in this server.');
      }

      const previous = await getPlayer(interaction.guildId, interaction.user.id, c);

      await c.query(
        `INSERT INTO players (
           guild_id, discord_user_id, bgmi_uid, ign, registration_token,
           verification_status, verified_at, verified_by, updated_at
         ) VALUES ($1, $2, $3, $4, $5, 'PENDING', NULL, NULL, now())
         ON CONFLICT (guild_id, discord_user_id) DO UPDATE SET
           bgmi_uid = EXCLUDED.bgmi_uid,
           ign = EXCLUDED.ign,
           registration_token = EXCLUDED.registration_token,
           verification_status = 'PENDING',
           verified_at = NULL,
           verified_by = NULL,
           updated_at = now()`,
        [interaction.guildId, interaction.user.id, bgmiUid, ign, token]
      );

      await audit(
        {
          guildId: interaction.guildId,
          actorId: interaction.user.id,
          action: 'PLAYER_VERIFICATION_SUBMITTED',
          entityType: 'player',
          entityId: interaction.user.id,
          before: previous ? { bgmiUid: previous.bgmi_uid, ign: previous.ign, status: previous.verification_status } : null,
          after: { bgmiUid, ign, status: 'PENDING' }
        },
        c
      );
    });

    await notifyStaff(
      client,
      interaction.guildId,
      `Verification submitted by <@${interaction.user.id}>: UID \`${bgmiUid}\` / IGN \`${ign}\`. Use **Verification Queue** to review.`
    );
    await refreshPanels(client, interaction.guildId);

    return replyEphemeral(interaction, {
      content: `✅ Verification submitted for UID \`${bgmiUid}\` / IGN \`${ign}\`. Please wait for staff approval.`
    });
  }

  if (id === 'modal:create_team') {
    const name = interaction.fields.getTextInputValue('name').trim();
    const tag = interaction.fields.getTextInputValue('tag').trim().toUpperCase();

    if (name.length < 2 || name.length > 48) {
      throw userError('Team name must be between 2 and 48 characters.');
    }
    if (!/^[A-Z0-9]{2,5}$/.test(tag)) {
      throw userError('Team tag must be 2 to 5 letters or numbers (A-Z, 0-9).');
    }

    const teamId = await tx(async c => {
      const tournament = await requireTournament(interaction.guildId, c);
      const player = await getPlayer(interaction.guildId, interaction.user.id, c);

      if (!player || player.verification_status !== 'VERIFIED') {
        throw userError('Verify your BGMI ID and wait for staff approval before creating a team.');
      }

      const existing = await getTeamForUser(tournament.id, interaction.user.id, c);
      if (existing) {
        throw userError(`You are already on team ${existing.name} [${existing.tag}].`);
      }

      const duplicate = await c.query(
        `SELECT name, tag FROM teams
         WHERE tournament_id = $1 AND (UPPER(tag) = $2 OR LOWER(name) = LOWER($3))
         LIMIT 1`,
        [tournament.id, tag, name]
      );
      if (duplicate.rows.length) {
        throw userError('A team with that name or tag already exists in this tournament.');
      }

      const newTeamId = shortId('team');
      await c.query(
        `INSERT INTO teams (
           id, tournament_id, guild_id, name, tag, captain_discord_id, status, roster_locked
         ) VALUES ($1, $2, $3, $4, $5, $6, 'DRAFT', FALSE)`,
        [newTeamId, tournament.id, interaction.guildId, name, tag, interaction.user.id]
      );

      await c.query(
        `INSERT INTO team_members (team_id, tournament_id, discord_user_id, role)
         VALUES ($1, $2, $3, 'CAPTAIN')`,
        [newTeamId, tournament.id, interaction.user.id]
      );

      await audit(
        {
          guildId: interaction.guildId,
          actorId: interaction.user.id,
          action: 'TEAM_CREATED',
          entityType: 'team',
          entityId: newTeamId,
          after: { name, tag }
        },
        c
      );

      return newTeamId;
    });

    await refreshPanels(client, interaction.guildId);

    const dashboard = await buildTeamDashboard(
      teamId,
      interaction.user.id,
      await isStaff(interaction)
    );
    return replyEphemeral(interaction, dashboard);
  }

  if (id === 'modal:create_tournament') {
    if (!await requireAdmin(interaction)) return;
    const settings = await getGuildSettings(interaction.guildId);

    const name = interaction.fields.getTextInputValue('name').trim();
    const teamSize = intField(interaction.fields.getTextInputValue('team_size'), 'Players per team', 1, 8);
    const maxSubs = intField(interaction.fields.getTextInputValue('max_subs'), 'Maximum substitutes', 0, 4);
    const policyRaw = interaction.fields.getTextInputValue('nickname_policy').trim().toUpperCase();
    const firstStageName = interaction.fields.getTextInputValue('first_stage_name').trim();

    if (name.length < 2 || name.length > 64) {
      throw userError('Tournament name must be between 2 and 64 characters.');
    }
    if (!['TAG_IGN', 'IGN'].includes(policyRaw)) {
      throw userError('Nickname policy must be TAG_IGN or IGN.');
    }
    if (!firstStageName || firstStageName.length > 40) {
      throw userError('First stage name must be between 1 and 40 characters.');
    }

    const created = await tx(async c => {
      const prior = await c.query(
        `UPDATE tournaments
         SET status = 'COMPLETED'
         WHERE guild_id = $1 AND status = 'ACTIVE'
         RETURNING id, name`,
        [interaction.guildId]
      );
      if (prior.rows.length) {
        await c.query(
          `UPDATE stages
           SET status = 'COMPLETED'
           WHERE tournament_id = ANY($1::text[]) AND status = 'ACTIVE'`,
          [prior.rows.map(r => r.id)]
        );
      }

      const tournamentId = shortId('trn');
      const stageId = shortId('stg');

      await c.query(
        `INSERT INTO tournaments (
           id, guild_id, name, status, team_size, max_subs, nickname_policy
         ) VALUES ($1, $2, $3, 'ACTIVE', $4, $5, $6)`,
        [tournamentId, interaction.guildId, name, teamSize, maxSubs, policyRaw]
      );

      await c.query(
        `INSERT INTO stages (
           id, tournament_id, round_number, name, status, teams_per_match, matches_per_day
         ) VALUES ($1, $2, 1, $3, 'ACTIVE', $4, $5)`,
        [stageId, tournamentId, firstStageName, settings.teamsPerMatch, settings.matchesPerDay]
      );

      await audit(
        {
          guildId: interaction.guildId,
          actorId: interaction.user.id,
          action: 'TOURNAMENT_CREATED',
          entityType: 'tournament',
          entityId: tournamentId,
          before: prior.rows.length ? { archivedTournaments: prior.rows.map(r => r.id) } : null,
          after: { name, teamSize, maxSubs, nicknamePolicy: policyRaw, firstStageName, stageId }
        },
        c
      );

      return { tournamentId, stageId };
    });

    await refreshPanels(client, interaction.guildId);
    notifyBroadcastUpdate(interaction.guildId);

    return replyEphemeral(interaction, {
      embeds: [
        embed(
          'Tournament Created',
          `**${name}** (\`${created.tournamentId}\`) is now ACTIVE.\nStage 1: **${firstStageName}** (\`${created.stageId}\`)\nRoster: ${teamSize} + up to ${maxSubs} sub(s) | Nickname policy: \`${policyRaw}\``
        )
      ],
      components: [row(btn('s:home', '← Hub'))]
    });
  }

  if (id === 'modal:generate_plan') {
    if (!await requireStaff(interaction)) return;
    const settings = await getGuildSettings(interaction.guildId);

    const dayDate = interaction.fields.getTextInputValue('day_date').trim();
    const startTime = interaction.fields.getTextInputValue('start_time').trim();
    const mode = interaction.fields.getTextInputValue('mode').trim().toUpperCase();
    const teamsPerMatch = intField(interaction.fields.getTextInputValue('teams_per_match'), 'Teams per match', 1, 25);
    const matchesPerDay = intField(interaction.fields.getTextInputValue('matches_per_day'), 'Matches per day', 1, 10);

    if (!['FIXED', 'SPLIT'].includes(mode)) {
      throw userError('Mode must be FIXED or SPLIT.');
    }

    const startDt = parseDateTime(dayDate, startTime, settings.timezone);
    const normalizedDayDate = startDt.toISODate();

    const plan = await tx(async c => {
      const tournament = await requireTournament(interaction.guildId, c);
      const stage = await requireStage(tournament.id, c);

      const publishedCheck = await c.query(
        `SELECT COUNT(*)::int AS cnt
         FROM matches
         WHERE stage_id = $1 AND day_date = $2 AND status = 'PUBLISHED'`,
        [stage.id, normalizedDayDate]
      );
      if (publishedCheck.rows[0].cnt > 0) {
        throw userError(`Published matches already exist for ${normalizedDayDate}.`);
      }

      await c.query(
        `DELETE FROM matches
         WHERE stage_id = $1 AND day_date = $2 AND status = 'DRAFT'`,
        [stage.id, normalizedDayDate]
      );

      const teamsRes = await c.query(
        `SELECT t.*
         FROM teams t
         WHERE t.tournament_id = $1
           AND t.roster_locked = TRUE
           AND (
             $2::int = 1
             OR EXISTS (
               SELECT 1
               FROM qualifications q_in
               WHERE q_in.next_stage_id = $3
                 AND q_in.team_id = t.id
                 AND q_in.status = 'QUALIFIED'
             )
           )
         ORDER BY t.created_at`,
        [tournament.id, stage.round_number, stage.id]
      );
      const eligibleTeams = teamsRes.rows;

      if (!eligibleTeams.length) {
        throw userError('No eligible locked teams found for the active stage.');
      }

      const createdMatches = [];
      const maps = String(settings.mapRotation || 'Erangel,Miramar,Sanhok,Erangel')
        .split(',')
        .map(m => m.trim())
        .filter(Boolean);

      if (mode === 'FIXED') {
        const ordered = seededOrder(eligibleTeams, `${stage.id}:${normalizedDayDate}`);
        const groups = chunk(ordered, teamsPerMatch);

        for (let mNum = 1; mNum <= matchesPerDay; mNum += 1) {
          const scheduledAt = startDt.plus({ minutes: (mNum - 1) * 45 }).toUTC().toJSDate();
          const mapNote = maps.length ? `Map: ${maps[(mNum - 1) % maps.length]}` : null;

          for (let gIdx = 0; gIdx < groups.length; gIdx += 1) {
            const lobbyName = lobbyLabelForIndex(gIdx);
            const matchId = shortId('m');
            const groupTeams = groups[gIdx];

            await c.query(
              `INSERT INTO matches (
                 id, stage_id, tournament_id, day_date, match_number, lobby_name, scheduled_at, status, notes
               ) VALUES ($1, $2, $3, $4, $5, $6, $7, 'DRAFT', $8)`,
              [matchId, stage.id, tournament.id, normalizedDayDate, mNum, lobbyName, scheduledAt, mapNote]
            );

            for (let slotIdx = 0; slotIdx < groupTeams.length; slotIdx += 1) {
              await c.query(
                `INSERT INTO match_teams (match_id, team_id, slot)
                 VALUES ($1, $2, $3)`,
                [matchId, groupTeams[slotIdx].id, slotIdx + 1]
              );
            }

            createdMatches.push({
              id: matchId,
              matchNumber: mNum,
              lobbyName,
              teamCount: groupTeams.length,
              scheduledAt
            });
          }
        }
      } else {
        for (let mNum = 1; mNum <= matchesPerDay; mNum += 1) {
          const ordered = seededOrder(eligibleTeams, `${stage.id}:${normalizedDayDate}:M${mNum}`);
          const groups = chunk(ordered, teamsPerMatch);
          const scheduledAt = startDt.plus({ minutes: (mNum - 1) * 45 }).toUTC().toJSDate();
          const mapNote = maps.length ? `Map: ${maps[(mNum - 1) % maps.length]}` : null;

          for (let gIdx = 0; gIdx < groups.length; gIdx += 1) {
            const lobbyName = lobbyLabelForIndex(gIdx);
            const matchId = shortId('m');
            const groupTeams = groups[gIdx];

            await c.query(
              `INSERT INTO matches (
                 id, stage_id, tournament_id, day_date, match_number, lobby_name, scheduled_at, status, notes
               ) VALUES ($1, $2, $3, $4, $5, $6, $7, 'DRAFT', $8)`,
              [matchId, stage.id, tournament.id, normalizedDayDate, mNum, lobbyName, scheduledAt, mapNote]
            );

            for (let slotIdx = 0; slotIdx < groupTeams.length; slotIdx += 1) {
              await c.query(
                `INSERT INTO match_teams (match_id, team_id, slot)
                 VALUES ($1, $2, $3)`,
                [matchId, groupTeams[slotIdx].id, slotIdx + 1]
              );
            }

            createdMatches.push({
              id: matchId,
              matchNumber: mNum,
              lobbyName,
              teamCount: groupTeams.length,
              scheduledAt
            });
          }
        }
      }

      await audit(
        {
          guildId: interaction.guildId,
          actorId: interaction.user.id,
          action: 'DAY_PLAN_GENERATED',
          entityType: 'stage',
          entityId: stage.id,
          after: {
            dayDate: normalizedDayDate,
            mode,
            teamsPerMatch,
            matchesPerDay,
            eligibleTeams: eligibleTeams.length,
            matchesCreated: createdMatches.length
          }
        },
        c
      );

      return { stage, eligibleCount: eligibleTeams.length, createdMatches };
    });

    await refreshPanels(client, interaction.guildId);

    const lines = plan.createdMatches.slice(0, 15).map(m =>
      `• M${m.matchNumber} Lobby ${m.lobbyName} — ${m.teamCount} teams — ${formatWhen(m.scheduledAt, settings.timezone)}`
    );
    if (plan.createdMatches.length > 15) {
      lines.push(`…and ${plan.createdMatches.length - 15} more draft matches.`);
    }

    return replyEphemeral(interaction, {
      embeds: [
        embed(
          `Draft Day Plan Generated (${mode})`,
          `Stage: **${plan.stage.name}** | Date: \`${normalizedDayDate}\` | Teams: **${plan.eligibleCount}**\nAll matches are **DRAFT** until you run **Publish Schedule**.\n\n${lines.join('\n')}`
        )
      ],
      components: [row(btn('s:brackets', 'Inspect Brackets & Diagram', ButtonStyle.Primary), btn('s:home', '← Hub'))]
    });
  }

  if (id === 'modal:publish_schedule') {
    if (!await requireStaff(interaction)) return;
    const settings = await getGuildSettings(interaction.guildId);

    const dayDate = interaction.fields.getTextInputValue('day_date').trim();
    const confirm = interaction.fields.getTextInputValue('confirm').trim().toUpperCase();

    if (confirm !== 'PUBLISH') {
      throw userError('Type PUBLISH in the confirmation box to publish the schedule.');
    }

    const parsedDate = DateTime.fromISO(dayDate, { zone: settings.timezone });
    if (!parsedDate.isValid) {
      throw userError('Use date format YYYY-MM-DD, for example 2026-12-05.');
    }
    const normalizedDayDate = parsedDate.toISODate();

    const publishedMatches = await tx(async c => {
      const tournament = await requireTournament(interaction.guildId, c);
      const stage = await requireStage(tournament.id, c);

      const res = await c.query(
        `UPDATE matches
         SET status = 'PUBLISHED', published_at = now()
         WHERE stage_id = $1 AND day_date = $2 AND status = 'DRAFT'
         RETURNING *`,
        [stage.id, normalizedDayDate]
      );

      if (!res.rows.length) {
        throw userError(`No draft matches found for ${normalizedDayDate}.`);
      }

      await audit(
        {
          guildId: interaction.guildId,
          actorId: interaction.user.id,
          action: 'SCHEDULE_PUBLISHED',
          entityType: 'stage',
          entityId: stage.id,
          after: { dayDate: normalizedDayDate, matchCount: res.rows.length }
        },
        c
      );

      return res.rows.sort((a, b) => a.match_number - b.match_number || a.lobby_name.localeCompare(b.lobby_name));
    });

    let createdThreads = 0;
    if (settings.autoThreads && settings.publicChannelId) {
      const parentCh = await client.channels.fetch(settings.publicChannelId).catch(() => null);
      if (parentCh?.threads?.create) {
        for (const match of publishedMatches.slice(0, 10)) {
          try {
            let thread = await parentCh.threads.create({
              name: truncate(`M${match.match_number}-Lobby-${match.lobby_name}`, 100),
              type: ChannelType.PrivateThread,
              reason: 'Auto-created lobby thread on Schedule Publish'
            }).catch(() =>
              parentCh.threads.create({
                name: truncate(`M${match.match_number}-Lobby-${match.lobby_name}`, 100),
                type: ChannelType.PublicThread,
                reason: 'Auto-created lobby thread on Schedule Publish'
              })
            );
            if (thread) {
              createdThreads += 1;
              await q('UPDATE matches SET thread_id = $1 WHERE id = $2', [thread.id, match.id]);
              const rosterUsers = await q(
                `SELECT DISTINCT rs.discord_user_id
                 FROM match_teams mt
                 JOIN roster_snapshots rs ON rs.team_id = mt.team_id
                 WHERE mt.match_id = $1`,
                [match.id]
              );
              for (const u of rosterUsers) {
                if (!String(u.discord_user_id).startsWith('990000000000')) {
                  await thread.members.add(u.discord_user_id).catch(() => {});
                }
              }
              await thread.send({
                embeds: [
                  embed(
                    `Lobby Thread — M${match.match_number} Lobby ${match.lobby_name}`,
                    `Scheduled: ${formatWhen(match.scheduled_at, settings.timezone)}${match.notes ? `\n${match.notes}` : ''}\nOpen **My Schedule** on the Member Panel for your private Room ID & Password and tap **Check In Ready**.`
                  )
                ],
                allowedMentions: { parse: [] }
              }).catch(() => {});
            }
          } catch {
            // Skip thread creation failure for individual matches.
          }
        }
      }
    }

    if (settings.autoAnnounce && settings.publicChannelId) {
      await postPublicBoard(client, interaction.guildId, 'schedule', normalizedDayDate).catch(() => {});
    }
    await refreshPanels(client, interaction.guildId);
    notifyBroadcastUpdate(interaction.guildId);

    const lines = publishedMatches.slice(0, 15).map(m =>
      `• M${m.match_number} Lobby ${m.lobby_name} — ${formatWhen(m.scheduled_at, settings.timezone)}`
    );
    const threadMsg = createdThreads ? `\nAuto-created **${createdThreads}** lobby thread(s).` : '';

    return replyEphemeral(interaction, {
      embeds: [
        embed(
          `Schedule Published — ${normalizedDayDate}`,
          `Published **${publishedMatches.length}** matches.${threadMsg}\n\n${lines.join('\n')}`
        )
      ],
      components: [row(btn('s:lobby_credentials', 'Set Room ID/Pass', ButtonStyle.Primary), btn('s:home', '← Hub'))]
    });
  }

  if (id === 'modal:advance_bracket') {
    if (!await requireAdmin(interaction)) return;
    const settings = await getGuildSettings(interaction.guildId);

    const topN = intField(interaction.fields.getTextInputValue('top_n'), 'Teams qualifying', 1, 500);
    const nextStageName = interaction.fields.getTextInputValue('next_stage_name').trim();
    const nextTeamsPerMatch = intField(interaction.fields.getTextInputValue('next_teams_per_match'), 'Teams per match', 1, 25);
    const nextMatchesPerDay = intField(interaction.fields.getTextInputValue('next_matches_per_day'), 'Matches per day', 1, 10);
    const confirm = interaction.fields.getTextInputValue('confirm').trim().toUpperCase();

    if (confirm !== 'ADVANCE') {
      throw userError('Type ADVANCE in the confirmation box to advance the bracket.');
    }
    if (!nextStageName || nextStageName.length > 40) {
      throw userError('Next stage name must be between 1 and 40 characters.');
    }

    const summary = await tx(async c => {
      const tournamentRes = await c.query(
        `SELECT * FROM tournaments
         WHERE guild_id = $1 AND status = 'ACTIVE'
         ORDER BY created_at DESC
         LIMIT 1
         FOR UPDATE`,
        [interaction.guildId]
      );
      const tournament = tournamentRes.rows[0];
      if (!tournament) {
        throw userError('No active tournament. Ask staff to use **Create Tournament** first.');
      }

      const stageRes = await c.query(
        `SELECT * FROM stages
         WHERE tournament_id = $1 AND status = 'ACTIVE'
         ORDER BY round_number DESC
         LIMIT 1
         FOR UPDATE`,
        [tournament.id]
      );
      const stage = stageRes.rows[0];
      if (!stage) throw userError('No active stage found.');

      const alreadyAdvanced = await c.query(
        'SELECT 1 FROM qualifications WHERE stage_id = $1 LIMIT 1',
        [stage.id]
      );
      if (alreadyAdvanced.rows.length) {
        throw userError('This stage has already been advanced.');
      }

      const rows = await standingsRows(stage.id, tournament.id, c, stage.round_number);
      if (!rows.length) {
        throw userError('No confirmed teams found in the active stage.');
      }

      const nextStageId = shortId('stg');
      const nextRound = Number(stage.round_number) + 1;

      await c.query(
        `UPDATE stages SET status = 'COMPLETED' WHERE id = $1`,
        [stage.id]
      );

      await c.query(
        `INSERT INTO stages (
           id, tournament_id, round_number, name, status,
           teams_per_match, matches_per_day, qualification_rule
         ) VALUES ($1, $2, $3, $4, 'ACTIVE', $5, $6, $7::jsonb)`,
        [
          nextStageId,
          tournament.id,
          nextRound,
          nextStageName,
          nextTeamsPerMatch,
          nextMatchesPerDay,
          JSON.stringify({ topN })
        ]
      );

      let qualifiedCount = 0;
      let eliminatedCount = 0;

      for (let idx = 0; idx < rows.length; idx += 1) {
        const teamRow = rows[idx];
        const position = idx + 1;
        const qualStatus = position <= topN ? 'QUALIFIED' : 'ELIMINATED';
        if (qualStatus === 'QUALIFIED') qualifiedCount += 1;
        else eliminatedCount += 1;

        await c.query(
          `INSERT INTO qualifications (
             stage_id, team_id, tournament_id, next_stage_id, status,
             cumulative_points, placement_points, total_kills, best_rank, position
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
          [
            stage.id,
            teamRow.id,
            tournament.id,
            qualStatus === 'QUALIFIED' ? nextStageId : null,
            qualStatus,
            teamRow.cumulative_points,
            teamRow.placement_points,
            teamRow.total_kills,
            teamRow.best_rank,
            position
          ]
        );
      }

      await audit(
        {
          guildId: interaction.guildId,
          actorId: interaction.user.id,
          action: 'BRACKET_ADVANCED',
          entityType: 'stage',
          entityId: stage.id,
          after: {
            topN,
            qualifiedCount,
            eliminatedCount,
            nextStageId,
            nextStageName,
            nextRound
          }
        },
        c
      );

      await enqueue(
        'SYNC_QUALIFICATION_ROLES',
        { guildId: interaction.guildId, stageId: stage.id },
        c
      );

      return {
        previousStageId: stage.id,
        previousStageName: stage.name,
        nextStageName,
        nextRound,
        qualifiedCount,
        eliminatedCount
      };
    });

    scheduleOutboxKick();
    if (settings.autoAnnounce && settings.publicChannelId) {
      await postPublicBoard(client, interaction.guildId, 'brackets', summary.previousStageId).catch(() => {});
    }
    await refreshPanels(client, interaction.guildId);
    notifyBroadcastUpdate(interaction.guildId);

    return replyEphemeral(interaction, {
      embeds: [
        embed(
          'Bracket Advanced',
          `Closed **${summary.previousStageName}**.\nQualified: **${summary.qualifiedCount}** | Eliminated: **${summary.eliminatedCount}**\nNew active stage (Round ${summary.nextRound}): **${summary.nextStageName}**\nRole sync queued.`
        )
      ],
      components: [row(btn('s:brackets', 'View New Stage Bracket', ButtonStyle.Primary), btn('s:home', '← Hub'))]
    });
  }

  if (id.startsWith('modal:lobby_credentials:')) {
    if (!await requireStaff(interaction)) return;

    const matchId = id.slice('modal:lobby_credentials:'.length);
    const roomId = interaction.fields.getTextInputValue('room_id').trim();
    const roomPassword = interaction.fields.getTextInputValue('room_password').trim();
    const notes = interaction.fields.getTextInputValue('notes').trim() || null;

    if (!roomId || !roomPassword) {
      throw userError('Room ID and Room Password are required.');
    }

    const updatedMatch = await tx(async c => {
      const matchRes = await c.query(
        'SELECT * FROM matches WHERE id = $1 FOR UPDATE',
        [matchId]
      );
      const match = matchRes.rows[0];
      if (!match) throw userError('That match no longer exists.');

      const encryptedPassword = encryptSecret(roomPassword);

      await c.query(
        `UPDATE matches
         SET room_id = $2, room_password = $3, notes = $4
         WHERE id = $1`,
        [matchId, roomId, encryptedPassword, notes]
      );

      await audit(
        {
          guildId: interaction.guildId,
          actorId: interaction.user.id,
          action: 'MATCH_LOBBY_CREDENTIALS_SET',
          entityType: 'match',
          entityId: matchId,
          before: {
            roomId: match.room_id,
            roomPassword: match.room_password ? '[REDACTED]' : null,
            notes: match.notes
          },
          after: {
            roomId,
            roomPassword: '[REDACTED]',
            notes
          }
        },
        c
      );

      return match;
    });

    await refreshPanels(client, interaction.guildId);

    return replyEphemeral(interaction, {
      content: `✅ Saved lobby credentials for **M${updatedMatch.match_number} • Lobby ${updatedMatch.lobby_name}** (Room ID \`${roomId}\`; password redacted from audit logs).`,
      components: [row(btn('s:lobby_credentials', 'Next Match Credentials', ButtonStyle.Primary), btn('s:home', '← Hub'))]
    });
  }

  if (id.startsWith('modal:upload_results:')) {
    if (!await requireStaff(interaction)) return;
    const settings = await getGuildSettings(interaction.guildId);

    const matchId = id.slice('modal:upload_results:'.length);
    const csv = interaction.fields.getTextInputValue('csv');
    const proofUrlRaw = interaction.fields.getTextInputValue('proof_url').trim();
    if (proofUrlRaw && !/^https?:\/\/\S+$/i.test(proofUrlRaw)) {
      throw userError('Proof screenshot URL must start with http:// or https:// (or leave blank).');
    }
    const proofUrl = proofUrlRaw || null;

    const preview = await tx(async c => {
      const matchRes = await c.query(
        'SELECT * FROM matches WHERE id = $1 FOR UPDATE',
        [matchId]
      );
      const match = matchRes.rows[0];
      if (!match) throw userError('That match no longer exists.');
      if (match.status !== 'PUBLISHED') {
        throw userError('Only published matches can receive results.');
      }

      const publishedCheck = await c.query(
        `SELECT COUNT(*)::int AS cnt
         FROM results
         WHERE match_id = $1 AND status = 'PUBLISHED'`,
        [matchId]
      );
      if (publishedCheck.rows[0].cnt > 0) {
        throw userError('Results for this match are already published and cannot be overwritten.');
      }

      const assignedRes = await c.query(
        `SELECT t.id, t.tag
         FROM match_teams mt
         JOIN teams t ON t.id = mt.team_id
         WHERE mt.match_id = $1`,
        [matchId]
      );
      const teamByTag = new Map(
        assignedRes.rows.map(t => [t.tag.toUpperCase(), t.id])
      );

      const parsedRows = parseResultCsv(csv, teamByTag, settings);

      await c.query('UPDATE matches SET proof_url = $2 WHERE id = $1', [matchId, proofUrl]);

      await c.query(
        `DELETE FROM results WHERE match_id = $1 AND status = 'DRAFT'`,
        [matchId]
      );

      for (const r of parsedRows) {
        await c.query(
          `INSERT INTO results (
             match_id, team_id, rank, kills, placement_points,
             kill_points, total_points, status, submitted_by
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, 'DRAFT', $8)`,
          [
            matchId,
            r.teamId,
            r.rank,
            r.kills,
            r.placementPoints,
            r.killPoints,
            r.totalPoints,
            interaction.user.id
          ]
        );
      }

      await audit(
        {
          guildId: interaction.guildId,
          actorId: interaction.user.id,
          action: 'MATCH_RESULTS_UPLOADED_DRAFT',
          entityType: 'match',
          entityId: matchId,
          after: { rowCount: parsedRows.length, proofUrl }
        },
        c
      );

      return { match, rows: parsedRows.sort((a, b) => a.rank - b.rank), proofUrl };
    });

    await refreshPanels(client, interaction.guildId);

    const lines = preview.rows.map(r =>
      `#${r.rank} [${r.tag}] — ${r.kills} kills (${r.placementPoints} + ${r.killPoints} = **${r.totalPoints} pts**)`
    );
    if (preview.proofUrl) {
      lines.push(`\nProof: ${preview.proofUrl}`);
    }

    return replyEphemeral(interaction, {
      embeds: [
        embed(
          `Draft Results Preview — M${preview.match.match_number} Lobby ${preview.match.lobby_name}`,
          `Saved as **DRAFT**. Click **Publish Results** to make them visible.\n\n${lines.join('\n')}`
        )
      ],
      components: [row(btn('s:publish_results', 'Publish Scores Now', ButtonStyle.Success), btn('s:home', '← Hub'))]
    });
  }

  return replyEphemeral(interaction, { content: 'Unknown modal submission.' });
}

client.on(Events.InteractionCreate, async interaction => {
  try {
    if (interaction.isChatInputCommand()) {
      await handleCommand(interaction);
    } else if (interaction.isButton()) {
      await handleButton(interaction);
    } else if (interaction.isStringSelectMenu()) {
      await handleStringSelect(interaction);
    } else if (interaction.isChannelSelectMenu() || interaction.isRoleSelectMenu()) {
      await handleStaffAdminSelect(interaction, client);
    } else if (interaction.isUserSelectMenu()) {
      await handleUserSelect(interaction);
    } else if (interaction.isModalSubmit()) {
      await handleModal(interaction);
    }
  } catch (error) {
    await errorReply(interaction, error);
  }
});

/* -------------------------------------------------------------------------- */
/* HTTP Server (Health + Google Forms Webhook)                                 */
/* -------------------------------------------------------------------------- */

const app = express();

registerBroadcastRoutes(app);
registerAdminRoutes(app, { client, refreshPanels, scheduleOutboxKick, postPublicBoard, notifyBroadcastUpdate });

app.get('/health', async (_req, res) => {
  try {
    await q('SELECT 1');
    return res.json({ ok: true, db: 'up', botReady: client.isReady() });
  } catch (error) {
    return res.status(503).json({ ok: false, db: 'down', error: error.message });
  }
});

app.post('/webhooks/forms', express.raw({ type: '*/*' }), async (req, res) => {
  try {
    if (!config.formsSecret) {
      return res.status(503).json({ ok: false, error: 'Webhook secret not configured' });
    }

    const rawBody = Buffer.isBuffer(req.body) ? req.body : Buffer.from(req.body || '');
    const signature = String(req.get('x-bgmi-signature') || '').trim();
    const expected = createHmac('sha256', config.formsSecret)
      .update(rawBody)
      .digest('base64');

    const sigBuf = Buffer.from(signature, 'utf8');
    const expBuf = Buffer.from(expected, 'utf8');
    if (sigBuf.length !== expBuf.length || !timingSafeEqual(sigBuf, expBuf)) {
      return res.status(401).json({ ok: false, error: 'Invalid signature' });
    }

    let payload;
    try {
      payload = JSON.parse(rawBody.toString('utf8'));
    } catch {
      return res.status(400).json({ ok: false, error: 'Invalid JSON payload' });
    }

    const responseId = payload.responseId ? String(payload.responseId) : null;
    const answers = payload.answers && typeof payload.answers === 'object' ? payload.answers : {};
    const token = payload.token
      ? String(payload.token)
      : answers['Registration token']
        ? String(answers['Registration token'])
        : null;

    const validationErrors = [];
    const requiredAnswers = [
      'Team name',
      'Team tag',
      'Captain Discord user ID',
      'Captain BGMI UID',
      'Captain exact IGN'
    ];
    for (const key of requiredAnswers) {
      if (!answers[key] || !String(answers[key]).trim()) {
        validationErrors.push(`Missing ${key}`);
      }
    }

    const formGuildId = payload.guildId ? String(payload.guildId) : config.guildId;
    const inserted = await q(
      `INSERT INTO pending_registrations (
         id, guild_id, source, form_response_id, token, raw_payload, status, validation_errors
       ) VALUES ($1, $2, 'GOOGLE_FORMS', $3, $4, $5::jsonb, 'PENDING', $6::jsonb)
       ON CONFLICT (form_response_id) DO NOTHING
       RETURNING id`,
      [
        shortId('reg'),
        formGuildId,
        responseId,
        token,
        JSON.stringify(payload),
        JSON.stringify(validationErrors)
      ]
    );

    if (inserted.length) {
      await notifyStaff(
        client,
        formGuildId,
        `New Google Forms registration queued (\`${responseId || inserted[0].id}\`, token \`${token || 'none'}\`). Use **Import Queue** to review.`
      );
      await refreshPanels(client, formGuildId);
    }

    return res.json({ ok: true, deduplicated: inserted.length === 0 });
  } catch (error) {
    console.error('Forms webhook error:', error);
    return res.status(500).json({ ok: false, error: 'Internal server error' });
  }
});

/* -------------------------------------------------------------------------- */
/* Startup & Shutdown                                                          */
/* -------------------------------------------------------------------------- */

let outboxTimer = null;
let reminderTimer = null;
let httpServer = null;
let shuttingDown = false;

client.once(Events.ClientReady, readyClient => {
  console.log(`Discord bot ready as ${readyClient.user.tag}`);

  scheduleOutboxKick();
  outboxTimer = setInterval(() => {
    processOutbox().catch(error => console.error('Outbox loop error:', error));
  }, 5000);

  reminderTimer = setInterval(() => {
    sendReminders().catch(error => console.error('Reminder loop error:', error));
  }, 30000);
});

async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`Received ${signal}, shutting down...`);

  if (outboxTimer) clearInterval(outboxTimer);
  if (reminderTimer) clearInterval(reminderTimer);

  if (httpServer) {
    await new Promise(resolve => httpServer.close(resolve));
  }

  client.destroy();
  await pool.end().catch(() => {});
  process.exit(0);
}

process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));

async function start() {
  assertConfig();

  await q('SELECT 1');
  await applySchemaMigrations();
  await q(
    `UPDATE outbox_jobs
     SET status = 'PENDING', next_attempt_at = now()
     WHERE status = 'PROCESSING'`
  );

  httpServer = app.listen(config.port, () => {
    console.log(`HTTP server listening on port ${config.port}`);
  });

  await client.login(config.token);
}

start().catch(error => {
  console.error('Fatal startup error:', error);
  process.exit(1);
});
