import {
  ButtonStyle,
  StringSelectMenuBuilder,
  TextInputStyle,
  UserSelectMenuBuilder
} from 'discord.js';

import { audit, enqueue, one, pool, q, shortId, tx } from '../db.js';
import { decryptSecret } from '../crypto.js';
import { getGuildSettings } from '../settings.js';
import {
  activeStage,
  activeTournament,
  btn,
  cardPayload,
  deferSmart,
  formatNames,
  formatWhen,
  generateJoinCode,
  getPlayer,
  getTeamForUser,
  isStaff,
  makeModal,
  noticePayload,
  notifyStaff,
  replyEphemeral,
  requireStage,
  requireTournament,
  row,
  section,
  standingsRows,
  text,
  truncate,
  userError
} from '../shared.js';
import { buildBracketsOverview } from '../ui/brackets.js';
import { buildPlayerGuidePayload, refreshPanels } from '../ui/panels.js';
import { notifyBroadcastUpdate } from '../web/broadcast.js';

/**
 * Create player, registration, squad, invite, schedule, and standings handlers.
 */
export function createPlayerHandlers({ client, scheduleOutboxKick }) {
  async function buildTeamDashboard(teamId, actorId, allowManage = false) {
    let team = await one('SELECT * FROM teams WHERE id = $1', [teamId]);
    if (!team) throw userError('That team no longer exists.');

    if (!team.roster_locked && !team.join_code) {
      const generated = generateJoinCode();
      await q('UPDATE teams SET join_code = $2 WHERE id = $1 AND join_code IS NULL', [team.id, generated]);
      team = { ...team, join_code: generated };
    }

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
    const isMember = members.some(m => m.discord_user_id === actorId);

    const rosterLines = members.length
      ? members.map(m =>
          `<@${m.discord_user_id}> · \`${m.bgmi_uid || 'NO UID'}\` / \`${m.ign || 'NO IGN'}\` · **${m.verification_status || 'UNVERIFIED'}** (${m.role})`
        ).join('\n')
      : 'No members yet.';

    const rows = [];
    if (canManage && !team.roster_locked) {
      rows.push(
        row(
          new UserSelectMenuBuilder()
            .setCustomId(`team:invite_select:${teamId}`)
            .setPlaceholder('Invite a verified server member')
            .setMinValues(1)
            .setMaxValues(1)
        ),
        row(
          btn(`team:regen_code:${teamId}`, 'New Join Code', ButtonStyle.Secondary),
          btn(`team:remove_prompt:${teamId}`, 'Remove Member', ButtonStyle.Secondary),
          btn(`team:finalize:${teamId}`, 'Finalize Roster', ButtonStyle.Success),
          btn(`team:disband:${teamId}`, 'Disband', ButtonStyle.Danger),
          btn(`team:refresh:${teamId}`, 'Refresh', ButtonStyle.Secondary)
        )
      );
    } else {
      const actionBtns = [btn(`team:refresh:${teamId}`, 'Refresh', ButtonStyle.Secondary)];
      if (!team.roster_locked && actorId !== team.captain_discord_id && isMember) {
        actionBtns.push(btn(`team:leave:${teamId}`, 'Leave Team', ButtonStyle.Danger));
      }
      rows.push(row(...actionBtns));
    }

    const codeNote = !team.roster_locked && team.join_code
      ? ` · Join Code: \`${team.join_code}\``
      : '';

    return cardPayload({
      title: `${team.name} [${team.tag}]`,
      subtitle: `Status: **${team.status}** · Locked: **${team.roster_locked ? 'YES' : 'NO'}**${codeNote}\nCaptain: <@${team.captain_discord_id}>`,
      accentColor: team.roster_locked ? 0x23a55a : 0x5865f2,
      blocks: [
        `**Roster (${members.length})**\n${truncate(rosterLines, 1600)}`
      ],
      rows
    });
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
    if (match.status !== 'PUBLISHED') throw userError('This schedule is not published yet.');
    if (match.stage_status !== 'ACTIVE') throw userError('This stage is no longer active.');

    const team = await getTeamForUser(match.tournament_id, discordUserId);
    if (!team) throw userError('You are not in a team for this tournament.');

    const eliminated = await one(
      `SELECT 1 FROM qualifications
       WHERE tournament_id = $1 AND team_id = $2 AND status = 'ELIMINATED'
       LIMIT 1`,
      [match.tournament_id, team.id]
    );
    if (eliminated) throw userError('Eliminated teams cannot access active lobby cards.');

    const assigned = await one(
      `SELECT slot, check_in_status FROM match_teams WHERE match_id = $1 AND team_id = $2`,
      [matchId, team.id]
    );
    if (!assigned) throw userError('Your team is not assigned to this lobby.');

    const snapshot = await one(
      `SELECT * FROM roster_snapshots WHERE team_id = $1 AND discord_user_id = $2`,
      [team.id, discordUserId]
    );
    if (!snapshot) throw userError('Roster is not finalized yet.');

    const settings = await getGuildSettings(team.guild_id);
    const checkedIn = assigned.check_in_status === 'CHECKED_IN';
    const decryptedPassword = match.room_password ? decryptSecret(match.room_password) : '';

    return cardPayload({
      title: `Lobby Card — M${match.match_number} Lobby ${match.lobby_name}`,
      subtitle: `${match.stage_name} · ${formatWhen(match.scheduled_at, settings.timezone)}`,
      accentColor: checkedIn ? 0x23a55a : 0x5865f2,
      blocks: [
        [
          `**Team:** [${team.tag}] ${team.name} (Slot **#${assigned.slot}**)`,
          `**Check-In:** ${checkedIn ? 'CHECKED IN' : 'PENDING'}`,
          `**Room ID:** \`${match.room_id || 'Pending'}\``,
          `**Password:** \`${decryptedPassword || 'Pending'}\``
        ].join('\n'),
        [
          `**Match Name Policy:** \`${snapshot.expected_match_name}\``,
          `**Discord Nickname:** \`${snapshot.discord_nickname}\``,
          `**BGMI UID:** \`${snapshot.bgmi_uid}\``,
          match.notes ? `**Map / Notes:** ${truncate(match.notes, 300)}` : ''
        ].filter(Boolean).join('\n')
      ],
      rows: [
        row(
          btn(
            `match:checkin:${match.id}`,
            checkedIn ? 'Checked In' : 'Check In Ready',
            checkedIn ? ButtonStyle.Secondary : ButtonStyle.Success,
            checkedIn
          ),
          btn('m:my_schedule', '← Schedule', ButtonStyle.Secondary)
        )
      ]
    });
  }

  async function buildScheduleListPayload(guildId, discordUserId) {
    const settings = await getGuildSettings(guildId);
    const tournament = await requireTournament(guildId);
    const stage = await requireStage(tournament.id);
    const team = await getTeamForUser(tournament.id, discordUserId);
    if (!team) throw userError('You are not on a team yet.');

    const eliminated = await one(
      `SELECT 1 FROM qualifications
       WHERE tournament_id = $1 AND team_id = $2 AND status = 'ELIMINATED'
       LIMIT 1`,
      [tournament.id, team.id]
    );
    if (eliminated) {
      return noticePayload('Schedule Unavailable', 'Your team has been eliminated. Use **Brackets** or **Standings**.', 0xf0b232);
    }

    const matches = await q(
      `SELECT m.*, s.name AS stage_name
       FROM match_teams mt
       JOIN matches m ON m.id = mt.match_id
       JOIN stages s ON s.id = m.stage_id
       WHERE mt.team_id = $1 AND m.stage_id = $2 AND m.status = 'PUBLISHED'
       ORDER BY m.scheduled_at
       LIMIT 25`,
      [team.id, stage.id]
    );

    if (!matches.length) {
      return noticePayload('My Schedule', 'No published matches assigned to your team yet.', 0x5865f2);
    }

    const lines = matches.map(m =>
      `• **M${m.match_number} Lobby ${m.lobby_name}** — ${formatWhen(m.scheduled_at, settings.timezone)}`
    );

    const select = new StringSelectMenuBuilder()
      .setCustomId('match:lobby_select')
      .setPlaceholder('Select a match to open its Lobby Card')
      .setMinValues(1)
      .setMaxValues(1)
      .addOptions(
        matches.map(m => ({
          label: truncate(`M${m.match_number} Lobby ${m.lobby_name} · ${formatWhen(m.scheduled_at, settings.timezone)}`, 100),
          value: m.id,
          description: truncate(m.notes || m.stage_name, 100)
        }))
      );

    return cardPayload({
      title: `My Schedule — [${team.tag}] ${team.name}`,
      subtitle: stage.name,
      accentColor: 0x23a55a,
      blocks: [truncate(lines.join('\n'), 1800)],
      rows: [row(select)]
    });
  }

  async function handleStatusCommand(interaction) {
    await deferSmart(interaction);
    const settings = await getGuildSettings(interaction.guildId);
    const player = await getPlayer(interaction.guildId, interaction.user.id);
    const tournament = await activeTournament(interaction.guildId);

    const blocks = [
      player
        ? `**BGMI ID:** **${player.verification_status}** (\`${player.bgmi_uid}\` / \`${player.ign}\`)`
        : '**BGMI ID:** Not submitted — click **Verify BGMI ID**.'
    ];

    const buttons = [];

    if (tournament) {
      const team = await getTeamForUser(tournament.id, interaction.user.id);
      if (team) {
        const members = await q('SELECT discord_user_id, role FROM team_members WHERE team_id = $1', [team.id]);
        blocks.push(
          `**Team:** [${team.tag}] ${team.name} · **${team.roster_locked ? 'LOCKED' : 'DRAFT'}** (${members.length}/${Number(tournament.team_size) + Number(tournament.max_subs)})`
        );
        buttons.push(btn('m:my_team', 'My Team', ButtonStyle.Primary));

        const stage = await activeStage(tournament.id);
        if (stage) {
          const nextMatch = await one(
            `SELECT m.*, mt.slot, mt.check_in_status
             FROM match_teams mt
             JOIN matches m ON m.id = mt.match_id
             WHERE mt.team_id = $1 AND m.stage_id = $2 AND m.status = 'PUBLISHED'
             ORDER BY (m.scheduled_at >= now() - interval '30 minutes') DESC, m.scheduled_at ASC
             LIMIT 1`,
            [team.id, stage.id]
          );
          if (nextMatch) {
            blocks.push(
              `**Next Match:** M${nextMatch.match_number} Lobby ${nextMatch.lobby_name} (Slot #${nextMatch.slot}) · ${formatWhen(nextMatch.scheduled_at, settings.timezone)} · Check-In: **${nextMatch.check_in_status}**`
            );
            buttons.push(btn(`match:lobby:${nextMatch.id}`, 'Lobby Card', ButtonStyle.Success));
            if (nextMatch.check_in_status !== 'CHECKED_IN') {
              buttons.push(btn(`match:checkin:${nextMatch.id}`, 'Check In', ButtonStyle.Primary));
            }
          }
        }
      } else {
        const invCountRow = await one(
          `SELECT COUNT(*)::int AS cnt FROM team_invites
           WHERE tournament_id = $1 AND discord_user_id = $2 AND status = 'PENDING' AND expires_at > now()`,
          [tournament.id, interaction.user.id]
        );
        const pendingInv = invCountRow?.cnt || 0;
        blocks.push(pendingInv ? `**Squad:** Not on a team (${pendingInv} pending invite)` : '**Squad:** Not on a team yet.');
        if (!player) buttons.push(btn('m:verify', 'Verify BGMI ID', ButtonStyle.Primary));
        buttons.push(btn('m:my_team', pendingInv ? 'View Invites' : 'My Team', ButtonStyle.Secondary));
        if (player?.verification_status === 'VERIFIED') {
          buttons.push(btn('m:join_code', 'Join with Code', ButtonStyle.Secondary));
        }
      }
      buttons.push(btn('m:standings', 'Standings', ButtonStyle.Secondary));
    }

    return replyEphemeral(
      interaction,
      cardPayload({
        title: 'My Tournament Status',
        subtitle: tournament ? `Active Event: **${tournament.name}**` : 'No active tournament right now.',
        accentColor: 0x5865f2,
        blocks,
        rows: buttons.length ? [row(...buttons.slice(0, 5))] : []
      })
    );
  }

  async function handleButton(interaction) {
    const id = interaction.customId;

    /* Modal triggers (never defer before showModal) */
    if (id === 'm:verify') {
      const existing = await getPlayer(interaction.guildId, interaction.user.id);
      const modal = makeModal('modal:verify', 'Verify BGMI ID', [
        row(text('bgmi_uid', 'BGMI Character ID (5-20 digits)', TextInputStyle.Short, {
          value: existing?.bgmi_uid || '',
          maxLength: 20
        })),
        row(text('ign', 'Exact BGMI In-Game Name', TextInputStyle.Short, {
          value: existing?.ign || '',
          maxLength: 32
        })),
        row(text('token', 'Registration Token (optional)', TextInputStyle.Short, {
          required: false,
          value: existing?.registration_token || '',
          maxLength: 64
        }))
      ]);
      await interaction.showModal(modal);
      return true;
    }

    if (id === 'm:create_team') {
      const modal = makeModal('modal:create_team', 'Create Team', [
        row(text('name', 'Team Name', TextInputStyle.Short, { maxLength: 48 })),
        row(text('tag', 'Team Tag (2-5 chars, A-Z/0-9)', TextInputStyle.Short, { maxLength: 5 }))
      ]);
      await interaction.showModal(modal);
      return true;
    }

    if (id === 'm:join_code') {
      const modal = makeModal('modal:join_code', 'Join Team with Code', [
        row(text('join_code', '6-character Team Join Code', TextInputStyle.Short, {
          placeholder: 'e.g. K7M9P2',
          maxLength: 10
        }))
      ]);
      await interaction.showModal(modal);
      return true;
    }

    const handledButtons = ['m:guide', 'm:my_team', 'm:my_schedule', 'm:my_results', 'm:standings', 'm:brackets'];
    const handledPrefixes = [
      'team:refresh:',
      'team:regen_code:',
      'team:remove_prompt:',
      'team:finalize:',
      'team:finalize_cancel:',
      'team:finalize_confirm:',
      'team:disband:',
      'team:disband_confirm:',
      'team:leave:',
      'invite:accept:',
      'invite:decline:',
      'match:lobby:',
      'match:checkin:'
    ];

    if (!handledButtons.includes(id) && !handledPrefixes.some(p => id.startsWith(p))) {
      return false;
    }

    await deferSmart(interaction);

    if (id === 'm:guide') {
      await replyEphemeral(interaction, buildPlayerGuidePayload());
      return true;
    }

    if (id === 'm:my_team') {
      const tournament = await requireTournament(interaction.guildId);
      const team = await getTeamForUser(tournament.id, interaction.user.id);

      if (!team) {
        const player = await getPlayer(interaction.guildId, interaction.user.id);
        const statusText = player
          ? `BGMI Verification: **${player.verification_status}** (\`${player.bgmi_uid}\` / \`${player.ign}\`)`
          : 'BGMI Verification: **Not Submitted**';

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
          await replyEphemeral(
            interaction,
            cardPayload({
              title: 'My Team',
              subtitle: statusText,
              accentColor: 0x5865f2,
              blocks: ['You are not on a team yet. Create one or join with a captain code.'],
              rows: [
                row(
                  btn('m:create_team', 'Create Team', ButtonStyle.Primary),
                  btn('m:join_code', 'Join with Code', ButtonStyle.Secondary)
                )
              ]
            })
          );
          return true;
        }

        const inviteLines = pendingInvites.map(inv => `• **${inv.team_name} [${inv.team_tag}]** — from <@${inv.invited_by}>`);
        const actionRows = pendingInvites.map(inv =>
          row(
            btn(`invite:accept:${inv.id}`, `Accept [${inv.team_tag}]`, ButtonStyle.Success),
            btn(`invite:decline:${inv.id}`, `Decline [${inv.team_tag}]`, ButtonStyle.Danger)
          )
        );
        await replyEphemeral(
          interaction,
          cardPayload({
            title: 'Pending Team Invitations',
            subtitle: statusText,
            accentColor: 0x5865f2,
            blocks: [inviteLines.join('\n')],
            rows: actionRows
          })
        );
        return true;
      }

      await replyEphemeral(interaction, await buildTeamDashboard(team.id, interaction.user.id, await isStaff(interaction)));
      return true;
    }

    if (id === 'm:my_schedule') {
      await replyEphemeral(interaction, await buildScheduleListPayload(interaction.guildId, interaction.user.id));
      return true;
    }

    if (id === 'm:my_results') {
      const tournament = await requireTournament(interaction.guildId);
      const stage = await requireStage(tournament.id);
      const team = await getTeamForUser(tournament.id, interaction.user.id);
      if (!team) throw userError('You are not on a team yet.');

      const results = await q(
        `SELECT m.match_number, m.lobby_name, r.rank, r.kills, r.total_points
         FROM results r
         JOIN matches m ON m.id = r.match_id
         WHERE r.team_id = $1 AND r.status = 'PUBLISHED' AND m.stage_id = $2
         ORDER BY m.scheduled_at`,
        [team.id, stage.id]
      );
      if (!results.length) {
        await replyEphemeral(interaction, noticePayload('My Results', 'No published match results yet.', 0x5865f2));
        return true;
      }

      const adjRow = await one(
        `SELECT COALESCE(SUM(points), 0)::int AS pts FROM team_adjustments WHERE stage_id = $1 AND team_id = $2`,
        [stage.id, team.id]
      );
      const adjPts = adjRow?.pts || 0;
      const matchTotal = results.reduce((sum, r) => sum + Number(r.total_points), 0);
      const lines = results.map(r => `• **M${r.match_number} Lobby ${r.lobby_name}:** Rank #${r.rank} · ${r.kills} kills · **${r.total_points} pts**`);
      if (adjPts !== 0) {
        lines.push(`• **Admin Adjustments:** ${adjPts > 0 ? `+${adjPts}` : adjPts} pts`);
      }

      await replyEphemeral(
        interaction,
        cardPayload({
          title: `My Results — [${team.tag}] ${team.name}`,
          subtitle: `${stage.name} · Stage Total: **${matchTotal + adjPts} pts**`,
          accentColor: 0x23a55a,
          blocks: [truncate(lines.join('\n'), 1800)]
        })
      );
      return true;
    }

    if (id === 'm:standings') {
      const tournament = await requireTournament(interaction.guildId);
      const stage = await requireStage(tournament.id);
      const rows = await standingsRows(stage.id, tournament.id, pool, stage.round_number);
      if (!rows.length) {
        await replyEphemeral(interaction, noticePayload('Standings', 'No confirmed squads yet.', 0x5865f2));
        return true;
      }
      const lines = rows.slice(0, 20).map((r, index) => {
        const wwcd = r.wwcd ? ` · 🍗${r.wwcd}` : '';
        const adj = r.adjustment_points ? ` · adj ${r.adjustment_points > 0 ? `+${r.adjustment_points}` : r.adjustment_points}` : '';
        return `**${index + 1}.** [${r.tag}] ${r.name} — **${r.cumulative_points} pts** (${r.total_kills} kills${wwcd}${adj})`;
      });
      await replyEphemeral(
        interaction,
        cardPayload({
          title: `${stage.name} Standings`,
          subtitle: `${tournament.name} · Top ${Math.min(20, rows.length)} teams`,
          accentColor: 0x5865f2,
          blocks: [truncate(lines.join('\n'), 2200)],
          rows: [row(btn('m:brackets', 'View Brackets', ButtonStyle.Secondary))]
        })
      );
      return true;
    }

    if (id === 'm:brackets') {
      await replyEphemeral(interaction, await buildBracketsOverview(interaction.guildId, interaction.user.id, { staffView: false }));
      return true;
    }

    if (id.startsWith('team:refresh:') || id.startsWith('team:finalize_cancel:')) {
      const teamId = id.split(':').pop();
      await replyEphemeral(interaction, await buildTeamDashboard(teamId, interaction.user.id, await isStaff(interaction)));
      return true;
    }

    if (id.startsWith('team:regen_code:')) {
      const teamId = id.slice('team:regen_code:'.length);
      const staffActor = await isStaff(interaction);
      await tx(async c => {
        const teamRes = await c.query('SELECT * FROM teams WHERE id = $1 FOR UPDATE', [teamId]);
        const team = teamRes.rows[0];
        if (!team) throw userError('That team no longer exists.');
        if (team.roster_locked) throw userError('Roster is locked.');
        if (team.captain_discord_id !== interaction.user.id && !staffActor) {
          throw userError('Only the captain or staff can regenerate the join code.');
        }
        const nextCode = generateJoinCode();
        await c.query('UPDATE teams SET join_code = $2 WHERE id = $1', [teamId, nextCode]);
        await audit({ guildId: team.guild_id, actorId: interaction.user.id, action: 'TEAM_JOIN_CODE_REGENERATED', entityType: 'team', entityId: teamId }, c);
      });
      await replyEphemeral(interaction, await buildTeamDashboard(teamId, interaction.user.id, staffActor));
      return true;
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
         LEFT JOIN players p ON p.guild_id = $3 AND p.discord_user_id = tm.discord_user_id
         WHERE tm.team_id = $1 AND tm.discord_user_id <> $2
         ORDER BY tm.joined_at LIMIT 25`,
        [teamId, team.captain_discord_id, team.guild_id]
      );
      if (!members.length) throw userError('No removable members.');
      const select = new StringSelectMenuBuilder()
        .setCustomId(`team:remove_select:${teamId}`)
        .setPlaceholder('Choose a member to remove')
        .setMinValues(1)
        .setMaxValues(1)
        .addOptions(members.map(m => ({
          label: truncate(m.ign || m.discord_user_id, 100),
          value: m.discord_user_id,
          description: `${m.role}`
        })));
      await replyEphemeral(
        interaction,
        cardPayload({
          title: `Remove Member — [${team.tag}]`,
          accentColor: 0xf0b232,
          rows: [row(select), row(btn(`team:refresh:${teamId}`, '← Back to Team'))]
        })
      );
      return true;
    }

    if (id.startsWith('team:finalize:')) {
      const teamId = id.slice('team:finalize:'.length);
      const team = await one('SELECT * FROM teams WHERE id = $1', [teamId]);
      if (!team) throw userError('That team no longer exists.');
      if (team.roster_locked) throw userError('Roster is already locked.');
      if (team.captain_discord_id !== interaction.user.id && !await isStaff(interaction)) {
        throw userError('Only the captain or staff can finalize the roster.');
      }
      await replyEphemeral(
        interaction,
        noticePayload(
          `Finalize Roster — [${team.tag}]?`,
          'Locks members, UIDs, IGNs, and assigns your Discord team role.',
          0xf0b232,
          [row(btn(`team:finalize_confirm:${teamId}`, 'Confirm Lock', ButtonStyle.Success), btn(`team:finalize_cancel:${teamId}`, 'Cancel'))]
        )
      );
      return true;
    }

    if (id.startsWith('team:disband:')) {
      const teamId = id.slice('team:disband:'.length);
      const team = await one('SELECT * FROM teams WHERE id = $1', [teamId]);
      if (!team) throw userError('That team no longer exists.');
      if (team.roster_locked) throw userError('Locked teams can only be disbanded by Admin.');
      if (team.captain_discord_id !== interaction.user.id && !await isStaff(interaction)) {
        throw userError('Only the captain or staff can disband a draft team.');
      }
      await replyEphemeral(
        interaction,
        noticePayload(
          `Disband [${team.tag}] ${team.name}?`,
          'Deletes this draft team and frees all members.',
          0xf23f43,
          [row(btn(`team:disband_confirm:${teamId}`, 'Confirm Disband', ButtonStyle.Danger), btn(`team:finalize_cancel:${teamId}`, 'Cancel'))]
        )
      );
      return true;
    }

    if (id.startsWith('team:disband_confirm:')) {
      const teamId = id.slice('team:disband_confirm:'.length);
      const staffActor = await isStaff(interaction);
      const deletedTeam = await tx(async c => {
        const teamRes = await c.query('SELECT * FROM teams WHERE id = $1 FOR UPDATE', [teamId]);
        const team = teamRes.rows[0];
        if (!team) throw userError('That team no longer exists.');
        if (team.roster_locked) throw userError('Locked teams can only be disbanded by Admin.');
        if (team.captain_discord_id !== interaction.user.id && !staffActor) {
          throw userError('Only the captain or staff can disband.');
        }
        await c.query('DELETE FROM teams WHERE id = $1', [teamId]);
        await audit({ guildId: team.guild_id, actorId: interaction.user.id, action: 'TEAM_DISBANDED_CAPTAIN', entityType: 'team', entityId: teamId, before: { tag: team.tag, name: team.name } }, c);
        return team;
      });
      if (deletedTeam.role_id && interaction.guild) {
        await interaction.guild.roles.delete(deletedTeam.role_id, 'Draft team disbanded').catch(() => {});
      }
      await refreshPanels(client, interaction.guildId);
      await replyEphemeral(interaction, noticePayload('Team Disbanded', `**[${deletedTeam.tag}] ${deletedTeam.name}** has been deleted.`));
      return true;
    }

    if (id.startsWith('team:finalize_confirm:')) {
      const teamId = id.slice('team:finalize_confirm:'.length);
      const staffActor = await isStaff(interaction);
      await tx(async c => {
        const teamRes = await c.query('SELECT * FROM teams WHERE id = $1 FOR UPDATE', [teamId]);
        const team = teamRes.rows[0];
        if (!team) throw userError('That team no longer exists.');
        if (team.roster_locked) throw userError('Roster is already locked.');
        if (team.captain_discord_id !== interaction.user.id && !staffActor) {
          throw userError('Only the captain or staff can finalize the roster.');
        }
        const tRes = await c.query('SELECT * FROM tournaments WHERE id = $1', [team.tournament_id]);
        const tournament = tRes.rows[0];
        if (!tournament) throw userError('Tournament no longer exists.');

        const mRes = await c.query(
          `SELECT tm.*, p.bgmi_uid, p.ign, p.verification_status
           FROM team_members tm
           LEFT JOIN players p ON p.guild_id = $2 AND p.discord_user_id = tm.discord_user_id
           WHERE tm.team_id = $1 ORDER BY tm.joined_at`,
          [teamId, team.guild_id]
        );
        const members = mRes.rows;
        if (!members.length) throw userError('Cannot finalize an empty roster.');
        const maxRoster = Number(tournament.team_size) + Number(tournament.max_subs);
        if (members.length > maxRoster) throw userError(`Roster exceeds max size (${maxRoster}).`);
        if (members.some(m => m.verification_status !== 'VERIFIED' || !m.bgmi_uid || !m.ign)) {
          throw userError('All members must have an approved BGMI verification before locking.');
        }

        await c.query(`UPDATE team_invites SET status = 'CANCELLED', responded_at = now() WHERE team_id = $1 AND status = 'PENDING'`, [teamId]);
        await c.query(`UPDATE teams SET roster_locked = TRUE, status = 'CONFIRMED', locked_at = now(), locked_by = $2 WHERE id = $1`, [teamId, interaction.user.id]);

        for (const member of members) {
          const { discordNickname, expectedMatchName } = formatNames(team.tag, member.ign, tournament.nickname_policy);
          await c.query(
            `INSERT INTO roster_snapshots (team_id, tournament_id, discord_user_id, bgmi_uid, frozen_ign, discord_nickname, expected_match_name, role)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
            [teamId, team.tournament_id, member.discord_user_id, member.bgmi_uid, member.ign, discordNickname, expectedMatchName, member.role]
          );
        }

        await audit({ guildId: team.guild_id, actorId: interaction.user.id, action: 'TEAM_ROSTER_FINALIZED', entityType: 'team', entityId: teamId, after: { tag: team.tag, memberCount: members.length } }, c);
        await enqueue('ASSIGN_TEAM_ROLES_AND_NICKNAMES', { teamId }, c);
      });

      scheduleOutboxKick();
      await refreshPanels(client, interaction.guildId);
      notifyBroadcastUpdate(interaction.guildId);
      await replyEphemeral(interaction, await buildTeamDashboard(teamId, interaction.user.id, staffActor));
      return true;
    }

    if (id.startsWith('invite:accept:')) {
      const inviteId = id.slice('invite:accept:'.length);
      const acceptedTeam = await tx(async c => {
        const invRes = await c.query('SELECT * FROM team_invites WHERE id = $1 FOR UPDATE', [inviteId]);
        const invite = invRes.rows[0];
        if (!invite) throw userError('That invitation no longer exists.');
        if (invite.discord_user_id !== interaction.user.id) throw userError('This invitation belongs to another user.');
        if (invite.status !== 'PENDING') throw userError(`Invitation is already ${invite.status.toLowerCase()}.`);
        if (new Date(invite.expires_at).getTime() <= Date.now()) {
          await c.query(`UPDATE team_invites SET status = 'EXPIRED', responded_at = now() WHERE id = $1`, [inviteId]);
          throw userError('This invitation has expired.');
        }

        const teamRes = await c.query('SELECT * FROM teams WHERE id = $1 FOR UPDATE', [invite.team_id]);
        const team = teamRes.rows[0];
        if (!team) throw userError('That team no longer exists.');
        if (team.roster_locked) throw userError('That team roster is locked.');
        const trRes = await c.query('SELECT * FROM tournaments WHERE id = $1', [team.tournament_id]);
        const tournament = trRes.rows[0];
        if (!tournament || tournament.status !== 'ACTIVE') throw userError('Tournament is not active.');

        const player = await getPlayer(team.guild_id, interaction.user.id, c);
        if (!player || player.verification_status !== 'VERIFIED') {
          throw userError('Verify your BGMI ID first.');
        }
        const existingTeam = await getTeamForUser(team.tournament_id, interaction.user.id, c);
        if (existingTeam) throw userError(`Already on [${existingTeam.tag}] ${existingTeam.name}.`);

        const cntRes = await c.query('SELECT COUNT(*)::int AS cnt FROM team_members WHERE team_id = $1', [team.id]);
        const maxRoster = Number(tournament.team_size) + Number(tournament.max_subs);
        if (cntRes.rows[0].cnt >= maxRoster) throw userError(`Team is full (${maxRoster} max).`);

        const role = cntRes.rows[0].cnt < Number(tournament.team_size) ? 'PLAYER' : 'SUB';
        await c.query(`INSERT INTO team_members (team_id, tournament_id, discord_user_id, role) VALUES ($1,$2,$3,$4)`, [team.id, team.tournament_id, interaction.user.id, role]);
        await c.query(`UPDATE team_invites SET status = 'ACCEPTED', responded_at = now() WHERE id = $1`, [inviteId]);
        await audit({ guildId: team.guild_id, actorId: interaction.user.id, action: 'TEAM_INVITE_ACCEPTED', entityType: 'team', entityId: team.id, after: { inviteId, role } }, c);
        return team;
      });

      await replyEphemeral(interaction, noticePayload('Joined Team', `You joined **[${acceptedTeam.tag}] ${acceptedTeam.name}**.`));
      return true;
    }

    if (id.startsWith('invite:decline:')) {
      const inviteId = id.slice('invite:decline:'.length);
      const team = await tx(async c => {
        const invRes = await c.query('SELECT * FROM team_invites WHERE id = $1 FOR UPDATE', [inviteId]);
        const invite = invRes.rows[0];
        if (!invite) throw userError('Invitation not found.');
        if (invite.discord_user_id !== interaction.user.id) throw userError('This invitation belongs to another user.');
        if (invite.status !== 'PENDING') throw userError(`Invitation is already ${invite.status.toLowerCase()}.`);
        await c.query(`UPDATE team_invites SET status = 'DECLINED', responded_at = now() WHERE id = $1`, [inviteId]);
        const tRes = await c.query('SELECT * FROM teams WHERE id = $1', [invite.team_id]);
        return tRes.rows[0] || null;
      });
      await replyEphemeral(interaction, noticePayload('Invitation Declined', team ? `Declined invite from **[${team.tag}] ${team.name}**.` : 'Invitation declined.', 0x5865f2));
      return true;
    }

    if (id.startsWith('team:leave:')) {
      const teamId = id.slice('team:leave:'.length);
      const leftTeam = await tx(async c => {
        const teamRes = await c.query('SELECT * FROM teams WHERE id = $1 FOR UPDATE', [teamId]);
        const team = teamRes.rows[0];
        if (!team) throw userError('Team not found.');
        if (team.roster_locked) throw userError('Roster is locked; ask Admin to unlock first.');
        if (team.captain_discord_id === interaction.user.id) throw userError('Captain cannot leave directly.');
        const removed = await c.query(`DELETE FROM team_members WHERE team_id = $1 AND discord_user_id = $2 RETURNING *`, [teamId, interaction.user.id]);
        if (!removed.rows.length) throw userError('You are no longer on this team.');
        if (team.role_id) await enqueue('REMOVE_TEAM_ROLE', { guildId: team.guild_id, discordUserId: interaction.user.id, roleId: team.role_id }, c);
        await audit({ guildId: team.guild_id, actorId: interaction.user.id, action: 'TEAM_MEMBER_LEFT', entityType: 'team', entityId: team.id }, c);
        return team;
      });
      scheduleOutboxKick();
      await refreshPanels(client, interaction.guildId);
      await replyEphemeral(interaction, noticePayload('Left Team', `You left **[${leftTeam.tag}] ${leftTeam.name}**.`));
      return true;
    }

    if (id.startsWith('match:lobby:')) {
      const matchId = id.slice('match:lobby:'.length);
      await replyEphemeral(interaction, await lobbyCardPayload(matchId, interaction.user.id));
      return true;
    }

    if (id.startsWith('match:checkin:')) {
      const matchId = id.slice('match:checkin:'.length);
      await tx(async c => {
        const matchRes = await c.query(
          `SELECT m.*, s.status AS stage_status, tr.guild_id
           FROM matches m JOIN stages s ON s.id = m.stage_id JOIN tournaments tr ON tr.id = m.tournament_id
           WHERE m.id = $1`,
          [matchId]
        );
        const match = matchRes.rows[0];
        if (!match) throw userError('Match not found.');
        if (match.status !== 'PUBLISHED' || match.stage_status !== 'ACTIVE') throw userError('Check-in closed.');
        const team = await getTeamForUser(match.tournament_id, interaction.user.id, c);
        if (!team) throw userError('You are not on a team.');
        const elimRes = await c.query(`SELECT 1 FROM qualifications WHERE tournament_id = $1 AND team_id = $2 AND status = 'ELIMINATED' LIMIT 1`, [match.tournament_id, team.id]);
        if (elimRes.rows.length) throw userError('Eliminated teams cannot check in.');
        const upd = await c.query(`UPDATE match_teams SET check_in_status = 'CHECKED_IN' WHERE match_id = $1 AND team_id = $2 RETURNING *`, [matchId, team.id]);
        if (!upd.rows.length) throw userError('Your team is not slotted in this lobby.');
        await audit({ guildId: match.guild_id, actorId: interaction.user.id, action: 'MATCH_TEAM_CHECKED_IN', entityType: 'match', entityId: matchId, after: { teamId: team.id, tag: team.tag } }, c);
      });
      notifyBroadcastUpdate(interaction.guildId);
      await replyEphemeral(interaction, await lobbyCardPayload(matchId, interaction.user.id));
      return true;
    }

    return false;
  }

  async function handleSelect(interaction) {
    const id = interaction.customId;
    if (id.startsWith('team:invite_select:')) {
      await deferSmart(interaction);
      const teamId = id.slice('team:invite_select:'.length);
      const targetUserId = interaction.values[0];
      const targetUser = interaction.users.get(targetUserId) || null;
      if (targetUser?.bot) throw userError('Cannot invite a bot.');
      const staffActor = await isStaff(interaction);

      const inviteInfo = await tx(async c => {
        const teamRes = await c.query('SELECT * FROM teams WHERE id = $1 FOR UPDATE', [teamId]);
        const team = teamRes.rows[0];
        if (!team) throw userError('Team not found.');
        if (team.roster_locked) throw userError('Roster is locked.');
        if (team.captain_discord_id !== interaction.user.id && !staffActor) {
          throw userError('Only the captain or staff can invite.');
        }
        const tRes = await c.query('SELECT * FROM tournaments WHERE id = $1', [team.tournament_id]);
        const tournament = tRes.rows[0];
        if (!tournament || tournament.status !== 'ACTIVE') throw userError('Tournament not active.');

        const player = await getPlayer(team.guild_id, targetUserId, c);
        if (!player || player.verification_status !== 'VERIFIED') {
          throw userError(`<@${targetUserId}> must verify their BGMI ID first.`);
        }
        const existingTeam = await getTeamForUser(team.tournament_id, targetUserId, c);
        if (existingTeam) throw userError(`<@${targetUserId}> is already on [${existingTeam.tag}].`);

        const cntRes = await c.query('SELECT COUNT(*)::int AS cnt FROM team_members WHERE team_id = $1', [team.id]);
        const maxRoster = Number(tournament.team_size) + Number(tournament.max_subs);
        if (cntRes.rows[0].cnt >= maxRoster) throw userError(`Team is full (${maxRoster} max).`);

        const dupInv = await c.query(
          `SELECT id FROM team_invites WHERE team_id = $1 AND discord_user_id = $2 AND status = 'PENDING' AND expires_at > now()`,
          [team.id, targetUserId]
        );
        if (dupInv.rows.length) throw userError(`<@${targetUserId}> already has a pending invite.`);

        const inviteId = shortId('inv');
        await c.query(
          `INSERT INTO team_invites (id, team_id, tournament_id, discord_user_id, invited_by, status, expires_at)
           VALUES ($1,$2,$3,$4,$5,'PENDING',now() + interval '24 hours')`,
          [inviteId, team.id, team.tournament_id, targetUserId, interaction.user.id]
        );
        await audit({ guildId: team.guild_id, actorId: interaction.user.id, action: 'TEAM_INVITE_SENT', entityType: 'team', entityId: team.id, after: { inviteId, targetUserId } }, c);
        return { inviteId, team };
      });

      let dmSent = false;
      try {
        const user = targetUser || await client.users.fetch(targetUserId);
        await user.send(
          cardPayload({
            title: `Team Invite — [${inviteInfo.team.tag}] ${inviteInfo.team.name}`,
            subtitle: `<@${interaction.user.id}> invited you. Expires in 24 hours.`,
            accentColor: 0x5865f2,
            rows: [
              row(
                btn(`invite:accept:${inviteInfo.inviteId}`, 'Accept', ButtonStyle.Success),
                btn(`invite:decline:${inviteInfo.inviteId}`, 'Decline', ButtonStyle.Danger)
              )
            ]
          })
        );
        dmSent = true;
      } catch {
        dmSent = false;
      }

      const dashboard = await buildTeamDashboard(teamId, interaction.user.id, staffActor);
      dashboard.components[0].addTextDisplayComponents(
        t => t.setContent(`-# Invite sent to <@${targetUserId}> (${dmSent ? 'DM delivered' : 'Ask them to check My Team'}).`)
      );
      await replyEphemeral(interaction, dashboard);
      return true;
    }

    if (id.startsWith('team:remove_select:')) {
      await deferSmart(interaction);
      const teamId = id.slice('team:remove_select:'.length);
      const targetUserId = interaction.values[0];
      const staffActor = await isStaff(interaction);

      await tx(async c => {
        const teamRes = await c.query('SELECT * FROM teams WHERE id = $1 FOR UPDATE', [teamId]);
        const team = teamRes.rows[0];
        if (!team) throw userError('Team not found.');
        if (team.roster_locked) throw userError('Roster is locked.');
        if (team.captain_discord_id !== interaction.user.id && !staffActor) {
          throw userError('Only captain or staff can remove members.');
        }
        if (targetUserId === team.captain_discord_id) throw userError('Captain cannot be removed.');
        const del = await c.query(`DELETE FROM team_members WHERE team_id = $1 AND discord_user_id = $2 RETURNING *`, [teamId, targetUserId]);
        if (!del.rows.length) throw userError('Member not found.');
        if (team.role_id) await enqueue('REMOVE_TEAM_ROLE', { guildId: team.guild_id, discordUserId: targetUserId, roleId: team.role_id }, c);
        await audit({ guildId: team.guild_id, actorId: interaction.user.id, action: 'TEAM_MEMBER_REMOVED', entityType: 'team', entityId: teamId, before: { discordUserId: targetUserId } }, c);
      });

      scheduleOutboxKick();
      await refreshPanels(client, interaction.guildId);
      await replyEphemeral(interaction, await buildTeamDashboard(teamId, interaction.user.id, staffActor));
      return true;
    }

    if (id === 'match:lobby_select') {
      await deferSmart(interaction);
      await replyEphemeral(interaction, await lobbyCardPayload(interaction.values[0], interaction.user.id));
      return true;
    }

    return false;
  }

  async function handleModal(interaction) {
    const id = interaction.customId;
    if (!['modal:verify', 'modal:create_team', 'modal:join_code'].includes(id)) {
      return false;
    }

    await deferSmart(interaction);

    if (id === 'modal:verify') {
      const bgmiUid = interaction.fields.getTextInputValue('bgmi_uid').trim();
      const ign = interaction.fields.getTextInputValue('ign').trim();
      const token = interaction.fields.getTextInputValue('token').trim() || null;

      if (!/^\d{5,20}$/.test(bgmiUid)) throw userError('BGMI UID must contain 5 to 20 digits only.');
      if (!ign || ign.length > 32) throw userError('IGN must be between 1 and 32 characters.');

      await tx(async c => {
        const lockedCheck = await c.query(
          `SELECT 1 FROM roster_snapshots rs
           JOIN teams t ON t.id = rs.team_id
           JOIN tournaments tr ON tr.id = t.tournament_id
           WHERE tr.guild_id = $1 AND tr.status = 'ACTIVE' AND rs.discord_user_id = $2
           LIMIT 1`,
          [interaction.guildId, interaction.user.id]
        );
        if (lockedCheck.rows.length) throw userError('Roster is locked; Admin override required to edit BGMI ID.');

        const dup = await c.query(
          `SELECT discord_user_id FROM players WHERE guild_id = $1 AND bgmi_uid = $2 AND discord_user_id <> $3`,
          [interaction.guildId, bgmiUid, interaction.user.id]
        );
        if (dup.rows.length) throw userError('That BGMI UID is already linked to another Discord account.');

        const previous = await getPlayer(interaction.guildId, interaction.user.id, c);
        await c.query(
          `INSERT INTO players (guild_id, discord_user_id, bgmi_uid, ign, registration_token, verification_status, verified_at, verified_by, updated_at)
           VALUES ($1,$2,$3,$4,$5,'PENDING',NULL,NULL,now())
           ON CONFLICT (guild_id, discord_user_id) DO UPDATE SET
             bgmi_uid = EXCLUDED.bgmi_uid, ign = EXCLUDED.ign, registration_token = EXCLUDED.registration_token,
             verification_status = 'PENDING', verified_at = NULL, verified_by = NULL, updated_at = now()`,
          [interaction.guildId, interaction.user.id, bgmiUid, ign, token]
        );
        await audit({
          guildId: interaction.guildId,
          actorId: interaction.user.id,
          action: 'PLAYER_VERIFICATION_SUBMITTED',
          entityType: 'player',
          entityId: interaction.user.id,
          before: previous ? { bgmiUid: previous.bgmi_uid, ign: previous.ign } : null,
          after: { bgmiUid, ign }
        }, c);
      });

      await notifyStaff(client, interaction.guildId, `Verification submitted by <@${interaction.user.id}>: \`${bgmiUid}\` / \`${ign}\`.`);
      await refreshPanels(client, interaction.guildId);
      await replyEphemeral(interaction, noticePayload('Verification Submitted', `UID \`${bgmiUid}\` / IGN \`${ign}\` queued for staff review.`));
      return true;
    }

    if (id === 'modal:create_team') {
      const name = interaction.fields.getTextInputValue('name').trim();
      const tag = interaction.fields.getTextInputValue('tag').trim().toUpperCase();
      if (name.length < 2 || name.length > 48) throw userError('Team name must be 2-48 characters.');
      if (!/^[A-Z0-9]{2,5}$/.test(tag)) throw userError('Team tag must be 2-5 letters or numbers.');

      const teamId = await tx(async c => {
        const tournament = await requireTournament(interaction.guildId, c);
        const player = await getPlayer(interaction.guildId, interaction.user.id, c);
        if (!player || player.verification_status !== 'VERIFIED') {
          throw userError('Verify your BGMI ID and wait for approval first.');
        }
        const existing = await getTeamForUser(tournament.id, interaction.user.id, c);
        if (existing) throw userError(`Already on [${existing.tag}] ${existing.name}.`);

        const dup = await c.query(
          `SELECT 1 FROM teams WHERE tournament_id = $1 AND (UPPER(tag) = $2 OR LOWER(name) = LOWER($3)) LIMIT 1`,
          [tournament.id, tag, name]
        );
        if (dup.rows.length) throw userError('Team name or tag already taken.');

        const newTeamId = shortId('team');
        const joinCode = generateJoinCode();
        await c.query(
          `INSERT INTO teams (id, tournament_id, guild_id, name, tag, captain_discord_id, status, roster_locked, join_code)
           VALUES ($1,$2,$3,$4,$5,$6,'DRAFT',FALSE,$7)`,
          [newTeamId, tournament.id, interaction.guildId, name, tag, interaction.user.id, joinCode]
        );
        await c.query(
          `INSERT INTO team_members (team_id, tournament_id, discord_user_id, role) VALUES ($1,$2,$3,'CAPTAIN')`,
          [newTeamId, tournament.id, interaction.user.id]
        );
        await audit({ guildId: interaction.guildId, actorId: interaction.user.id, action: 'TEAM_CREATED', entityType: 'team', entityId: newTeamId, after: { name, tag } }, c);
        return newTeamId;
      });

      await refreshPanels(client, interaction.guildId);
      await replyEphemeral(interaction, await buildTeamDashboard(teamId, interaction.user.id, await isStaff(interaction)));
      return true;
    }

    if (id === 'modal:join_code') {
      const code = interaction.fields.getTextInputValue('join_code').trim().toUpperCase();
      if (!/^[A-Z0-9]{4,10}$/.test(code)) throw userError('Enter a valid team join code.');

      const joined = await tx(async c => {
        const tournament = await requireTournament(interaction.guildId, c);
        const player = await getPlayer(interaction.guildId, interaction.user.id, c);
        if (!player || player.verification_status !== 'VERIFIED') {
          throw userError('Verify your BGMI ID and wait for approval before joining a team.');
        }
        const existingTeam = await getTeamForUser(tournament.id, interaction.user.id, c);
        if (existingTeam) throw userError(`You are already on [${existingTeam.tag}] ${existingTeam.name}.`);

        const teamRes = await c.query(
          `SELECT * FROM teams WHERE tournament_id = $1 AND UPPER(join_code) = $2 FOR UPDATE`,
          [tournament.id, code]
        );
        const team = teamRes.rows[0];
        if (!team) throw userError(`No team found matching code \`${code}\`.`);
        if (team.roster_locked) throw userError('That team roster is already locked.');

        const cntRes = await c.query('SELECT COUNT(*)::int AS cnt FROM team_members WHERE team_id = $1', [team.id]);
        const maxRoster = Number(tournament.team_size) + Number(tournament.max_subs);
        if (cntRes.rows[0].cnt >= maxRoster) throw userError(`That team is full (${maxRoster} max).`);

        const role = cntRes.rows[0].cnt < Number(tournament.team_size) ? 'PLAYER' : 'SUB';
        await c.query(
          `INSERT INTO team_members (team_id, tournament_id, discord_user_id, role) VALUES ($1,$2,$3,$4)`,
          [team.id, tournament.id, interaction.user.id, role]
        );
        await audit({ guildId: team.guild_id, actorId: interaction.user.id, action: 'TEAM_JOINED_BY_CODE', entityType: 'team', entityId: team.id, after: { role } }, c);
        return team;
      });

      await refreshPanels(client, interaction.guildId);
      await replyEphemeral(interaction, await buildTeamDashboard(joined.id, interaction.user.id, await isStaff(interaction)));
      return true;
    }

    return false;
  }

  return {
    buildTeamDashboard,
    lobbyCardPayload,
    handleStatusCommand,
    handleButton,
    handleSelect,
    handleModal
  };
}
