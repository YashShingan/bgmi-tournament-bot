import { ButtonStyle, StringSelectMenuBuilder, TextInputStyle } from 'discord.js';

import { audit, enqueue, one, q, tx } from '../db.js';
import { getGuildSettings } from '../settings.js';
import {
  btn,
  cardPayload,
  deferSmart,
  formatWhen,
  makeModal,
  noticePayload,
  parseDateTime,
  parseResultCsv,
  replyEphemeral,
  requireAdmin,
  requireStage,
  requireTournament,
  row,
  text,
  truncate,
  userError
} from '../shared.js';
import { postPublicBoard } from '../ui/brackets.js';
import { refreshPanels } from '../ui/panels.js';
import { notifyBroadcastUpdate } from '../web/broadcast.js';

/**
 * Create Admin override handlers (teams, match edits, team swaps, and result amendments).
 */
export function createStaffOverrideHandlers({ client, scheduleOutboxKick }) {
  async function buildAdminTeamPayload(teamId) {
    const team = await one('SELECT * FROM teams WHERE id = $1', [teamId]);
    if (!team) throw userError('Team not found.');

    const members = await q(
      `SELECT tm.*, p.ign, p.bgmi_uid, p.verification_status
       FROM team_members tm
       LEFT JOIN players p ON p.guild_id = $2 AND p.discord_user_id = tm.discord_user_id
       WHERE tm.team_id = $1 ORDER BY tm.joined_at`,
      [teamId, team.guild_id]
    );

    const rosterLines = members.length
      ? members.map(m => `• <@${m.discord_user_id}> · \`${m.bgmi_uid || 'NO UID'}\` / \`${m.ign || 'NO IGN'}\` · **${m.verification_status || 'UNVERIFIED'}** (${m.role})`).join('\n')
      : 'No members.';

    const btns = [];
    if (team.roster_locked) btns.push(btn(`admin:team_unlock:${team.id}`, 'Unlock Roster', ButtonStyle.Primary));
    else if (members.length) btns.push(btn(`admin:team_remove_prompt:${team.id}`, 'Remove Member'));
    if (members.length > 1) btns.push(btn(`admin:team_transfer_prompt:${team.id}`, 'Transfer Captain'));
    btns.push(
      btn(`admin:team_disband_prompt:${team.id}`, 'Disband', ButtonStyle.Danger),
      btn('s:manage_teams', '← Teams'),
      btn('s:home', '← Hub')
    );

    return cardPayload({
      title: `Team — [${team.tag}] ${team.name}`,
      subtitle: `Status: **${team.status}** · Locked: **${team.roster_locked ? 'YES' : 'NO'}** · Captain: <@${team.captain_discord_id}>`,
      accentColor: 0xf0b232,
      blocks: [`**Members (${members.length})**\n${truncate(rosterLines, 1800)}`],
      rows: [row(...btns.slice(0, 5))]
    });
  }

  async function buildAdminTeamsPagePayload(guildId, page = 0) {
    const tournament = await requireTournament(guildId);
    const pageSize = 25;
    const countRow = await one('SELECT COUNT(*)::int AS cnt FROM teams WHERE tournament_id = $1', [tournament.id]);
    const total = countRow?.cnt || 0;
    const totalPages = Math.max(1, Math.ceil(total / pageSize));
    const safePage = Math.max(0, Math.min(totalPages - 1, page));

    const teams = await q(
      `SELECT t.*, COUNT(tm.discord_user_id)::int AS member_count
       FROM teams t LEFT JOIN team_members tm ON tm.team_id = t.id
       WHERE t.tournament_id = $1
       GROUP BY t.id
       ORDER BY t.roster_locked DESC, t.created_at DESC
       LIMIT $2 OFFSET $3`,
      [tournament.id, pageSize, safePage * pageSize]
    );

    const rows = [];
    if (teams.length) {
      rows.push(
        row(
          new StringSelectMenuBuilder()
            .setCustomId('admin:team_select')
            .setPlaceholder(`Pick a team (Page ${safePage + 1}/${totalPages})`)
            .setMinValues(1)
            .setMaxValues(1)
            .addOptions(
              teams.map(t => ({
                label: truncate(`[${t.tag}] ${t.name} (${t.roster_locked ? 'LOCKED' : 'DRAFT'})`, 100),
                value: t.id,
                description: `${t.member_count} member(s)`
              }))
            )
        )
      );
    }

    const nav = [
      btn('admin:team_search_modal', 'Find by Tag', ButtonStyle.Primary),
      btn('admin:verify_override_modal', 'Override UID')
    ];
    if (totalPages > 1) {
      nav.push(
        btn(`admin:teams_page:${safePage - 1}`, '← Prev', ButtonStyle.Secondary, safePage <= 0),
        btn(`admin:teams_page:${safePage + 1}`, 'Next →', ButtonStyle.Secondary, safePage >= totalPages - 1)
      );
    }
    nav.push(btn('s:home', '← Hub'));
    rows.push(row(...nav));

    return cardPayload({
      title: `Team Overrides — ${tournament.name}`,
      subtitle: total ? `Page ${safePage + 1}/${totalPages} · ${total} teams` : 'No teams yet.',
      accentColor: 0xf0b232,
      rows
    });
  }

  async function buildAdminMatchPayload(matchId, timezone) {
    const match = await one(
      `SELECT m.*, s.name AS stage_name,
              (SELECT COUNT(*)::int FROM match_teams mt WHERE mt.match_id = m.id) AS team_count,
              (SELECT COUNT(*)::int FROM match_teams mt WHERE mt.match_id = m.id AND mt.check_in_status = 'CHECKED_IN') AS checked_in_count,
              (SELECT COUNT(*)::int FROM results r WHERE r.match_id = m.id AND r.status = 'PUBLISHED') AS pub_results
       FROM matches m JOIN stages s ON s.id = m.stage_id WHERE m.id = $1`,
      [matchId]
    );
    if (!match) throw userError('Match not found.');

    const slotted = await q(
      `SELECT mt.slot, mt.check_in_status, t.tag FROM match_teams mt JOIN teams t ON t.id = mt.team_id WHERE mt.match_id = $1 ORDER BY mt.slot`,
      [matchId]
    );
    const checkIns = slotted.length
      ? slotted.map(s => `${s.check_in_status === 'CHECKED_IN' ? '✅' : '⏳'} ${s.slot}. [${s.tag}]`).join(' · ')
      : '_No teams slotted_';

    return cardPayload({
      title: `Match — M${match.match_number} Lobby ${match.lobby_name}`,
      subtitle: `${match.stage_name} · ${match.status} · ${formatWhen(match.scheduled_at, timezone)}`,
      accentColor: 0xf0b232,
      blocks: [
        `Checked In: **${match.checked_in_count}/${match.team_count}** · Room ID: ${match.room_id ? `\`${match.room_id}\`` : 'Unset'}${match.notes ? ` · ${match.notes}` : ''}`,
        `**Slots**\n${truncate(checkIns, 1600)}`
      ],
      rows: [
        row(
          btn(`admin:match_reschedule:${match.id}`, 'Reschedule', ButtonStyle.Primary),
          btn(`admin:match_ping_unchecked:${match.id}`, 'Ping Unchecked', ButtonStyle.Success),
          btn(`admin:match_swap:${match.id}`, 'Swap Team', ButtonStyle.Secondary, match.pub_results > 0),
          btn(`admin:match_delete_prompt:${match.id}`, 'Delete', ButtonStyle.Danger, match.pub_results > 0)
        ),
        row(btn('s:edit_matches', '← Matches'), btn('s:home', '← Hub'))
      ]
    });
  }

  async function buildAdminMatchesPagePayload(guildId, page = 0) {
    const settings = await getGuildSettings(guildId);
    const tournament = await requireTournament(guildId);
    const stage = await requireStage(tournament.id);
    const pageSize = 25;

    const countRow = await one('SELECT COUNT(*)::int AS cnt FROM matches WHERE stage_id = $1', [stage.id]);
    const total = countRow?.cnt || 0;
    if (!total) {
      return noticePayload('Edit Matches', 'No matches in active stage yet.', 0xf0b232, [row(btn('s:home', '← Hub'))]);
    }

    const totalPages = Math.max(1, Math.ceil(total / pageSize));
    const safePage = Math.max(0, Math.min(totalPages - 1, page));
    const matches = await q(
      `SELECT * FROM matches WHERE stage_id = $1 ORDER BY day_date, match_number, lobby_name LIMIT $2 OFFSET $3`,
      [stage.id, pageSize, safePage * pageSize]
    );

    const rows = [
      row(
        new StringSelectMenuBuilder()
          .setCustomId('admin:match_select')
          .setPlaceholder(`Pick a match (Page ${safePage + 1}/${totalPages})`)
          .setMinValues(1)
          .setMaxValues(1)
          .addOptions(
            matches.map(m => ({
              label: truncate(`M${m.match_number} Lobby ${m.lobby_name} (${m.status})`, 100),
              value: m.id,
              description: truncate(formatWhen(m.scheduled_at, settings.timezone), 100)
            }))
          )
      )
    ];

    if (totalPages > 1) {
      rows.push(
        row(
          btn(`admin:matches_page:${safePage - 1}`, '← Prev', ButtonStyle.Secondary, safePage <= 0),
          btn(`admin:matches_page:${safePage + 1}`, 'Next →', ButtonStyle.Secondary, safePage >= totalPages - 1),
          btn('s:home', '← Hub')
        )
      );
    } else {
      rows.push(row(btn('s:home', '← Hub')));
    }

    return cardPayload({
      title: `Edit Matches — ${stage.name}`,
      subtitle: `Page ${safePage + 1}/${totalPages} · ${total} matches`,
      accentColor: 0xf0b232,
      rows
    });
  }

  async function handleButton(interaction) {
    const id = interaction.customId;

    /* Modal triggers */
    if (id === 'admin:team_search_modal') {
      if (!await requireAdmin(interaction)) return true;
      await interaction.showModal(makeModal('modal:admin_team_search', 'Find Team by Tag', [
        row(text('tag', 'Team Tag (e.g. NXG)', TextInputStyle.Short, { maxLength: 5 }))
      ]));
      return true;
    }

    if (id === 'admin:verify_override_modal') {
      if (!await requireAdmin(interaction)) return true;
      await interaction.showModal(makeModal('modal:admin_verify_override', 'Override Player Verification', [
        row(text('user_id', 'Discord User ID', TextInputStyle.Short, { maxLength: 25 })),
        row(text('status', 'VERIFIED, REJECTED, or PENDING', TextInputStyle.Short, { value: 'VERIFIED', maxLength: 10 }))
      ]));
      return true;
    }

    if (id.startsWith('admin:match_reschedule:')) {
      if (!await requireAdmin(interaction)) return true;
      const matchId = id.slice('admin:match_reschedule:'.length);
      const settings = await getGuildSettings(interaction.guildId);
      const match = await one('SELECT * FROM matches WHERE id = $1', [matchId]);
      if (!match) throw userError('Match not found.');
      await interaction.showModal(makeModal(`modal:match_reschedule:${matchId}`, `Reschedule M${match.match_number} ${match.lobby_name}`, [
        row(text('day_date', 'Date YYYY-MM-DD', TextInputStyle.Short, { value: match.day_date?.toISOString?.().slice(0, 10) || String(match.day_date).slice(0, 10), maxLength: 10 })),
        row(text('start_time', `Time HH:mm (${settings.timezone})`, TextInputStyle.Short, { value: '19:00', maxLength: 5 }))
      ]));
      return true;
    }

    const handledButtons = ['s:manage_teams', 's:edit_matches', 's:amend_results'];
    const handledPrefixes = [
      'admin:teams_page:', 'admin:matches_page:', 'admin:team_unlock:', 'admin:team_remove_prompt:',
      'admin:team_transfer_prompt:', 'admin:team_disband_prompt:', 'admin:team_disband_confirm:',
      'admin:match_ping_unchecked:', 'admin:match_swap:', 'admin:match_delete_prompt:', 'admin:match_delete_confirm:'
    ];

    if (!handledButtons.includes(id) && !handledPrefixes.some(p => id.startsWith(p))) {
      return false;
    }

    await deferSmart(interaction);
    if (!await requireAdmin(interaction)) return true;

    if (id === 's:manage_teams' || id.startsWith('admin:teams_page:')) {
      const page = id.startsWith('admin:teams_page:') ? Number(id.slice('admin:teams_page:'.length)) || 0 : 0;
      await replyEphemeral(interaction, await buildAdminTeamsPagePayload(interaction.guildId, page));
      return true;
    }

    if (id.startsWith('admin:team_unlock:')) {
      const teamId = id.slice('admin:team_unlock:'.length);
      await tx(async c => {
        const res = await c.query('SELECT * FROM teams WHERE id = $1 FOR UPDATE', [teamId]);
        const team = res.rows[0];
        if (!team) throw userError('Team not found.');
        if (!team.roster_locked) throw userError('Already unlocked.');
        await c.query(`UPDATE teams SET roster_locked = FALSE, status = 'DRAFT', locked_at = NULL, locked_by = NULL WHERE id = $1`, [teamId]);
        await c.query('DELETE FROM roster_snapshots WHERE team_id = $1', [teamId]);
        await audit({ guildId: interaction.guildId, actorId: interaction.user.id, action: 'TEAM_UNLOCKED', entityType: 'team', entityId: teamId }, c);
      });
      await refreshPanels(client, interaction.guildId);
      await replyEphemeral(interaction, await buildAdminTeamPayload(teamId));
      return true;
    }

    if (id.startsWith('admin:team_remove_prompt:') || id.startsWith('admin:team_transfer_prompt:')) {
      const isTransfer = id.startsWith('admin:team_transfer_prompt:');
      const teamId = id.split(':').pop();
      const team = await one('SELECT * FROM teams WHERE id = $1', [teamId]);
      if (!team) throw userError('Team not found.');
      if (!isTransfer && team.roster_locked) throw userError('Unlock roster first.');
      const candidates = await q(
        `SELECT tm.discord_user_id, tm.role, p.ign
         FROM team_members tm LEFT JOIN players p ON p.guild_id = $2 AND p.discord_user_id = tm.discord_user_id
         WHERE tm.team_id = $1 AND tm.discord_user_id <> $3 ORDER BY tm.joined_at`,
        [teamId, team.guild_id, team.captain_discord_id]
      );
      if (!candidates.length) throw userError('No eligible team members.');

      await replyEphemeral(
        interaction,
        cardPayload({
          title: isTransfer ? `Transfer Captain — [${team.tag}]` : `Remove Member — [${team.tag}]`,
          accentColor: 0xf0b232,
          rows: [
            row(
              new StringSelectMenuBuilder()
                .setCustomId(`${isTransfer ? 'admin:team_transfer_select' : 'admin:team_remove_select'}:${teamId}`)
                .setPlaceholder(isTransfer ? 'Choose new captain' : 'Choose member to remove')
                .setMinValues(1)
                .setMaxValues(1)
                .addOptions(candidates.map(m => ({ label: truncate(`${m.ign || m.discord_user_id} (${m.role})`, 100), value: m.discord_user_id })))
            ),
            row(btn('s:manage_teams', '← All Teams'))
          ]
        })
      );
      return true;
    }

    if (id.startsWith('admin:team_disband_prompt:')) {
      const teamId = id.slice('admin:team_disband_prompt:'.length);
      const team = await one('SELECT * FROM teams WHERE id = $1', [teamId]);
      if (!team) throw userError('Team not found.');
      await replyEphemeral(
        interaction,
        noticePayload(`Disband [${team.tag}] ${team.name}?`, 'Permanently removes this team and deletes its Discord role.', 0xf23f43, [
          row(btn(`admin:team_disband_confirm:${teamId}`, 'Confirm Disband', ButtonStyle.Danger), btn('s:manage_teams', 'Cancel'))
        ])
      );
      return true;
    }

    if (id.startsWith('admin:team_disband_confirm:')) {
      const teamId = id.slice('admin:team_disband_confirm:'.length);
      const deletedTeam = await tx(async c => {
        const res = await c.query('SELECT * FROM teams WHERE id = $1 FOR UPDATE', [teamId]);
        const team = res.rows[0];
        if (!team) throw userError('Team already deleted.');
        await c.query('DELETE FROM teams WHERE id = $1', [teamId]);
        await audit({ guildId: interaction.guildId, actorId: interaction.user.id, action: 'TEAM_DISBANDED', entityType: 'team', entityId: teamId, before: { tag: team.tag, name: team.name } }, c);
        return team;
      });
      if (deletedTeam.role_id && interaction.guild) {
        await interaction.guild.roles.delete(deletedTeam.role_id, 'Team disbanded by admin').catch(() => {});
      }
      await refreshPanels(client, interaction.guildId);
      await replyEphemeral(interaction, noticePayload('Team Disbanded', `Deleted **[${deletedTeam.tag}] ${deletedTeam.name}**.`, 0x23a55a, [row(btn('s:manage_teams', '← All Teams'), btn('s:home', '← Hub'))]));
      return true;
    }

    if (id === 's:edit_matches' || id.startsWith('admin:matches_page:')) {
      const page = id.startsWith('admin:matches_page:') ? Number(id.slice('admin:matches_page:'.length)) || 0 : 0;
      await replyEphemeral(interaction, await buildAdminMatchesPagePayload(interaction.guildId, page));
      return true;
    }

    if (id.startsWith('admin:match_ping_unchecked:')) {
      const matchId = id.slice('admin:match_ping_unchecked:'.length);
      const settings = await getGuildSettings(interaction.guildId);
      const match = await one('SELECT * FROM matches WHERE id = $1', [matchId]);
      if (!match) throw userError('Match not found.');
      const missing = await q(
        `SELECT t.tag, t.role_id FROM match_teams mt JOIN teams t ON t.id = mt.team_id WHERE mt.match_id = $1 AND mt.check_in_status <> 'CHECKED_IN' ORDER BY mt.slot`,
        [matchId]
      );
      if (!missing.length) {
        await replyEphemeral(interaction, noticePayload('Check-Ins Complete', 'All teams are already checked in.', 0x23a55a, [row(btn('s:edit_matches', '← Matches'), btn('s:home', '← Hub'))]));
        return true;
      }
      const targetChannelId = match.thread_id || settings.publicChannelId || interaction.channelId;
      const targetChannel = await client.channels.fetch(targetChannelId).catch(() => null);
      if (!targetChannel?.isTextBased()) throw userError('Target channel unavailable.');
      const roleIds = missing.map(m => m.role_id).filter(Boolean);
      const mentions = missing.map(m => (m.role_id ? `<@&${m.role_id}>` : `[${m.tag}]`)).join(' ');
      await targetChannel.send({
        content: `Check-In Reminder — M${match.match_number} Lobby ${match.lobby_name}: ${mentions}\nOpen **My Schedule** -> pick match -> **Check In Ready**.`,
        allowedMentions: { roles: roleIds }
      });
      await replyEphemeral(interaction, noticePayload('Check-In Ping Sent', `Pinged **${missing.length}** unchecked team(s) in <#${targetChannel.id}>.`, 0x23a55a, [row(btn('s:edit_matches', '← Matches'), btn('s:home', '← Hub'))]));
      return true;
    }

    if (id.startsWith('admin:match_swap:')) {
      const matchId = id.slice('admin:match_swap:'.length);
      const slotted = await q(
        `SELECT mt.slot, t.id, t.tag, t.name, mt.check_in_status FROM match_teams mt JOIN teams t ON t.id = mt.team_id WHERE mt.match_id = $1 ORDER BY mt.slot`,
        [matchId]
      );
      if (!slotted.length) throw userError('No teams assigned to this match.');
      await replyEphemeral(
        interaction,
        cardPayload({
          title: 'Swap Team (1/2)',
          subtitle: 'Pick the outgoing team to replace.',
          accentColor: 0xf0b232,
          rows: [
            row(
              new StringSelectMenuBuilder()
                .setCustomId(`admin:swap_remove_select:${matchId}`)
                .setPlaceholder('Choose outgoing team')
                .setMinValues(1)
                .setMaxValues(1)
                .addOptions(slotted.slice(0, 25).map(t => ({ label: truncate(`Slot ${t.slot}: [${t.tag}] ${t.name}`, 100), value: t.id, description: t.check_in_status })))
            ),
            row(btn('s:edit_matches', 'Cancel'))
          ]
        })
      );
      return true;
    }

    if (id.startsWith('admin:match_delete_prompt:')) {
      const matchId = id.slice('admin:match_delete_prompt:'.length);
      const match = await one('SELECT * FROM matches WHERE id = $1', [matchId]);
      if (!match) throw userError('Match not found.');
      await replyEphemeral(
        interaction,
        noticePayload(`Delete M${match.match_number} Lobby ${match.lobby_name}?`, 'This cannot be undone.', 0xf23f43, [
          row(btn(`admin:match_delete_confirm:${matchId}`, 'Confirm Delete', ButtonStyle.Danger), btn('s:edit_matches', 'Cancel'))
        ])
      );
      return true;
    }

    if (id.startsWith('admin:match_delete_confirm:')) {
      const matchId = id.slice('admin:match_delete_confirm:'.length);
      const deleted = await tx(async c => {
        const mRes = await c.query('SELECT * FROM matches WHERE id = $1 FOR UPDATE', [matchId]);
        const match = mRes.rows[0];
        if (!match) throw userError('Match already deleted.');
        const pubRes = await c.query(`SELECT COUNT(*)::int AS cnt FROM results WHERE match_id = $1 AND status = 'PUBLISHED'`, [matchId]);
        if (pubRes.rows[0].cnt > 0) throw userError('Cannot delete a match with published results.');
        await c.query('DELETE FROM matches WHERE id = $1', [matchId]);
        await audit({ guildId: interaction.guildId, actorId: interaction.user.id, action: 'MATCH_DELETED', entityType: 'match', entityId: matchId, before: { matchNumber: match.match_number, lobbyName: match.lobby_name } }, c);
        return match;
      });
      await refreshPanels(client, interaction.guildId);
      await replyEphemeral(interaction, noticePayload('Match Deleted', `Removed M${deleted.match_number} Lobby ${deleted.lobby_name}.`, 0x23a55a, [row(btn('s:edit_matches', '← Matches'), btn('s:home', '← Hub'))]));
      return true;
    }

    if (id === 's:amend_results') {
      const settings = await getGuildSettings(interaction.guildId);
      const tournament = await requireTournament(interaction.guildId);
      const stage = await requireStage(tournament.id);
      const matches = await q(
        `SELECT DISTINCT m.* FROM results r JOIN matches m ON m.id = r.match_id WHERE m.stage_id = $1 AND r.status = 'PUBLISHED' ORDER BY m.scheduled_at LIMIT 25`,
        [stage.id]
      );
      if (!matches.length) {
        await replyEphemeral(interaction, noticePayload('Amend Results', 'No published results in active stage.', 0x5865f2, [row(btn('s:phase:scores', '← Scores'), btn('s:home', '← Hub'))]));
        return true;
      }
      await replyEphemeral(
        interaction,
        cardPayload({
          title: 'Amend Published Results',
          subtitle: 'Replace published match scores (logged in Audit Log).',
          accentColor: 0xf23f43,
          rows: [
            row(
              new StringSelectMenuBuilder()
                .setCustomId('admin:amend_result_select')
                .setPlaceholder('Choose published match')
                .setMinValues(1)
                .setMaxValues(1)
                .addOptions(matches.map(m => ({ label: truncate(`M${m.match_number} Lobby ${m.lobby_name}`, 100), value: m.id, description: truncate(formatWhen(m.scheduled_at, settings.timezone), 100) })))
            ),
            row(btn('s:phase:scores', '← Scores'), btn('s:home', '← Hub'))
          ]
        })
      );
      return true;
    }

    return false;
  }

  async function handleSelect(interaction) {
    const id = interaction.customId;

    if (id === 'admin:amend_result_select') {
      if (!await requireAdmin(interaction)) return true;
      const matchId = interaction.values[0];
      const existing = await q(`SELECT r.rank, r.kills, t.tag FROM results r JOIN teams t ON t.id = r.team_id WHERE r.match_id = $1 ORDER BY r.rank`, [matchId]);
      const prefill = existing.map(r => `${r.tag},${r.rank},${r.kills}`).join('\n');
      await interaction.showModal(makeModal(`modal:amend_results:${matchId}`, 'Amend Published Results', [
        row(text('csv', 'Updated TAG,rank,kills rows', TextInputStyle.Paragraph, { value: truncate(prefill, 3900), maxLength: 4000 })),
        row(text('confirm', 'Type AMEND to overwrite scores', TextInputStyle.Short, { maxLength: 10 }))
      ]));
      return true;
    }

    const handled = ['admin:team_select', 'admin:match_select'];
    const prefixes = ['admin:team_remove_select:', 'admin:team_transfer_select:', 'admin:swap_remove_select:', 'admin:swap_add_select:'];
    if (!handled.includes(id) && !prefixes.some(p => id.startsWith(p))) return false;

    await deferSmart(interaction);
    if (!await requireAdmin(interaction)) return true;

    if (id === 'admin:team_select') {
      await replyEphemeral(interaction, await buildAdminTeamPayload(interaction.values[0]));
      return true;
    }

    if (id.startsWith('admin:team_remove_select:')) {
      const teamId = id.slice('admin:team_remove_select:'.length);
      const targetUserId = interaction.values[0];
      await tx(async c => {
        const tRes = await c.query('SELECT * FROM teams WHERE id = $1 FOR UPDATE', [teamId]);
        const team = tRes.rows[0];
        if (!team) throw userError('Team not found.');
        if (team.roster_locked) throw userError('Unlock roster first.');
        if (team.captain_discord_id === targetUserId) throw userError('Cannot remove captain.');
        await c.query('DELETE FROM team_members WHERE team_id = $1 AND discord_user_id = $2', [teamId, targetUserId]);
        if (team.role_id) await enqueue('REMOVE_TEAM_ROLE', { guildId: interaction.guildId, discordUserId: targetUserId, roleId: team.role_id }, c);
        await audit({ guildId: interaction.guildId, actorId: interaction.user.id, action: 'ADMIN_TEAM_MEMBER_REMOVED', entityType: 'team', entityId: teamId, after: { removedUserId: targetUserId } }, c);
      });
      scheduleOutboxKick();
      await replyEphemeral(interaction, await buildAdminTeamPayload(teamId));
      return true;
    }

    if (id.startsWith('admin:team_transfer_select:')) {
      const teamId = id.slice('admin:team_transfer_select:'.length);
      const newCapId = interaction.values[0];
      await tx(async c => {
        const tRes = await c.query('SELECT * FROM teams WHERE id = $1 FOR UPDATE', [teamId]);
        const team = tRes.rows[0];
        if (!team) throw userError('Team not found.');
        if (team.captain_discord_id === newCapId) throw userError('Already captain.');
        const memberRes = await c.query('SELECT 1 FROM team_members WHERE team_id = $1 AND discord_user_id = $2', [teamId, newCapId]);
        if (!memberRes.rows.length) throw userError('Player is no longer on this team.');
        const oldCapId = team.captain_discord_id;
        await c.query('UPDATE teams SET captain_discord_id = $2 WHERE id = $1', [teamId, newCapId]);
        await c.query(`UPDATE team_members SET role = CASE WHEN discord_user_id = $2 THEN 'CAPTAIN' ELSE 'PLAYER' END WHERE team_id = $1 AND discord_user_id IN ($2,$3)`, [teamId, newCapId, oldCapId]);
        if (team.roster_locked) {
          await c.query(`UPDATE roster_snapshots SET role = CASE WHEN discord_user_id = $2 THEN 'CAPTAIN' ELSE 'PLAYER' END WHERE team_id = $1 AND discord_user_id IN ($2,$3)`, [teamId, newCapId, oldCapId]);
        }
        await audit({ guildId: interaction.guildId, actorId: interaction.user.id, action: 'ADMIN_CAPTAIN_TRANSFERRED', entityType: 'team', entityId: teamId, before: { oldCapId }, after: { newCapId } }, c);
      });
      await refreshPanels(client, interaction.guildId);
      await replyEphemeral(interaction, await buildAdminTeamPayload(teamId));
      return true;
    }

    if (id === 'admin:match_select') {
      const settings = await getGuildSettings(interaction.guildId);
      await replyEphemeral(interaction, await buildAdminMatchPayload(interaction.values[0], settings.timezone));
      return true;
    }

    if (id.startsWith('admin:swap_remove_select:')) {
      const matchId = id.slice('admin:swap_remove_select:'.length);
      const removeTeamId = interaction.values[0];
      const match = await one(`SELECT m.*, s.round_number FROM matches m JOIN stages s ON s.id = m.stage_id WHERE m.id = $1`, [matchId]);
      if (!match) throw userError('Match not found.');
      const candidates = await q(
        `SELECT t.id, t.tag, t.name FROM teams t
         WHERE t.tournament_id = $1 AND t.roster_locked = TRUE
           AND NOT EXISTS (SELECT 1 FROM match_teams mt WHERE mt.match_id = $2 AND mt.team_id = t.id)
           AND ($3::int = 1 OR EXISTS (SELECT 1 FROM qualifications q_in WHERE q_in.next_stage_id = $4 AND q_in.team_id = t.id AND q_in.status = 'QUALIFIED'))
         ORDER BY t.tag LIMIT 25`,
        [match.tournament_id, matchId, match.round_number, match.stage_id]
      );
      if (!candidates.length) {
        await replyEphemeral(interaction, noticePayload('Swap Team', 'No unassigned locked teams available.', 0xf0b232, [row(btn('s:edit_matches', '← Matches'))]));
        return true;
      }
      await replyEphemeral(
        interaction,
        cardPayload({
          title: 'Swap Team (2/2)',
          subtitle: 'Pick replacement team.',
          accentColor: 0xf0b232,
          rows: [
            row(
              new StringSelectMenuBuilder()
                .setCustomId(`admin:swap_add_select:${matchId}:${removeTeamId}`)
                .setPlaceholder('Choose replacement team')
                .setMinValues(1)
                .setMaxValues(1)
                .addOptions(candidates.map(t => ({ label: truncate(`[${t.tag}] ${t.name}`, 100), value: t.id })))
            ),
            row(btn('s:edit_matches', 'Cancel'))
          ]
        })
      );
      return true;
    }

    if (id.startsWith('admin:swap_add_select:')) {
      const [, , matchId, removeTeamId] = id.split(':');
      const addTeamId = interaction.values[0];
      const settings = await getGuildSettings(interaction.guildId);
      await tx(async c => {
        const pubRes = await c.query(`SELECT COUNT(*)::int AS cnt FROM results WHERE match_id = $1 AND status = 'PUBLISHED'`, [matchId]);
        if (pubRes.rows[0].cnt > 0) throw userError('Cannot swap teams after results publish.');
        const upd = await c.query(`UPDATE match_teams SET team_id = $3, check_in_status = 'PENDING' WHERE match_id = $1 AND team_id = $2 RETURNING slot`, [matchId, removeTeamId, addTeamId]);
        if (!upd.rows.length) throw userError('Outgoing team no longer slotted.');
        await audit({ guildId: interaction.guildId, actorId: interaction.user.id, action: 'MATCH_TEAM_SWAPPED', entityType: 'match', entityId: matchId, before: { teamId: removeTeamId }, after: { teamId: addTeamId } }, c);
      });
      notifyBroadcastUpdate(interaction.guildId);
      await replyEphemeral(interaction, await buildAdminMatchPayload(matchId, settings.timezone));
      return true;
    }

    return false;
  }

  async function handleModal(interaction) {
    const id = interaction.customId;
    const handled = ['modal:admin_team_search', 'modal:admin_verify_override'];
    const prefixes = ['modal:match_reschedule:', 'modal:amend_results:'];
    if (!handled.includes(id) && !prefixes.some(p => id.startsWith(p))) return false;

    await deferSmart(interaction);
    if (!await requireAdmin(interaction)) return true;

    if (id === 'modal:admin_team_search') {
      const tournament = await requireTournament(interaction.guildId);
      const tag = interaction.fields.getTextInputValue('tag').trim().toUpperCase();
      const team = await one('SELECT * FROM teams WHERE tournament_id = $1 AND UPPER(tag) = $2', [tournament.id, tag]);
      if (!team) throw userError(`No team found with tag "${tag}".`);
      await replyEphemeral(interaction, await buildAdminTeamPayload(team.id));
      return true;
    }

    if (id === 'modal:admin_verify_override') {
      const targetUserId = interaction.fields.getTextInputValue('user_id').replace(/\D/g, '');
      const status = interaction.fields.getTextInputValue('status').trim().toUpperCase();
      if (!targetUserId) throw userError('Provide a valid Discord User ID.');
      if (!['VERIFIED', 'REJECTED', 'PENDING'].includes(status)) throw userError('Status must be VERIFIED, REJECTED, or PENDING.');

      const updated = await tx(async c => {
        const existing = await c.query('SELECT * FROM players WHERE guild_id = $1 AND discord_user_id = $2 FOR UPDATE', [interaction.guildId, targetUserId]);
        if (!existing.rows.length) throw userError('User has not submitted Verify BGMI ID yet.');
        const res = await c.query(
          `UPDATE players SET verification_status = $3, verified_at = now(), verified_by = $4, updated_at = now() WHERE guild_id = $1 AND discord_user_id = $2 RETURNING *`,
          [interaction.guildId, targetUserId, status, interaction.user.id]
        );
        await audit({ guildId: interaction.guildId, actorId: interaction.user.id, action: 'ADMIN_VERIFICATION_OVERRIDE', entityType: 'player', entityId: targetUserId, after: { status } }, c);
        if (status === 'VERIFIED' || status === 'REJECTED') {
          await enqueue('ASSIGN_VERIFIED_ROLE', { guildId: interaction.guildId, discordUserId: targetUserId, verified: status === 'VERIFIED' }, c);
        }
        return res.rows[0];
      });
      scheduleOutboxKick();
      await refreshPanels(client, interaction.guildId);
      await replyEphemeral(interaction, noticePayload('Verification Updated', `Updated <@${targetUserId}> (\`${updated.bgmi_uid}\` / \`${updated.ign}\`) to **${status}**.`, 0x23a55a, [row(btn('s:manage_teams', '← All Teams'), btn('s:home', '← Hub'))]));
      return true;
    }

    if (id.startsWith('modal:match_reschedule:')) {
      const matchId = id.slice('modal:match_reschedule:'.length);
      const settings = await getGuildSettings(interaction.guildId);
      const dt = parseDateTime(interaction.fields.getTextInputValue('day_date'), interaction.fields.getTextInputValue('start_time'), settings.timezone);
      const newDate = dt.toISODate();
      const newTime = dt.toUTC().toJSDate();
      try {
        await tx(async c => {
          const mRes = await c.query('SELECT * FROM matches WHERE id = $1 FOR UPDATE', [matchId]);
          if (!mRes.rows.length) throw userError('Match not found.');
          await c.query('UPDATE matches SET day_date = $2, scheduled_at = $3 WHERE id = $1', [matchId, newDate, newTime]);
          await audit({ guildId: interaction.guildId, actorId: interaction.user.id, action: 'MATCH_RESCHEDULED', entityType: 'match', entityId: matchId, after: { dayDate: newDate, scheduledAt: newTime } }, c);
        });
      } catch (error) {
        if (error.code === '23505') throw userError(`A matching lobby already exists on ${newDate}.`);
        throw error;
      }
      await replyEphemeral(interaction, await buildAdminMatchPayload(matchId, settings.timezone));
      return true;
    }

    if (id.startsWith('modal:amend_results:')) {
      const matchId = id.slice('modal:amend_results:'.length);
      if (interaction.fields.getTextInputValue('confirm').trim().toUpperCase() !== 'AMEND') {
        throw userError('Type AMEND to overwrite published scores.');
      }
      const csv = interaction.fields.getTextInputValue('csv');
      const settings = await getGuildSettings(interaction.guildId);

      const amended = await tx(async c => {
        const mRes = await c.query('SELECT * FROM matches WHERE id = $1 FOR UPDATE', [matchId]);
        const match = mRes.rows[0];
        if (!match) throw userError('Match not found.');
        const beforeRes = await c.query(`SELECT r.rank, r.kills, r.total_points, t.tag FROM results r JOIN teams t ON t.id = r.team_id WHERE r.match_id = $1 ORDER BY r.rank`, [matchId]);
        const assignedRes = await c.query(`SELECT t.id, t.tag FROM match_teams mt JOIN teams t ON t.id = mt.team_id WHERE mt.match_id = $1`, [matchId]);
        const teamByTag = new Map(assignedRes.rows.map(t => [t.tag.toUpperCase(), t.id]));
        const parsedRows = parseResultCsv(csv, teamByTag, settings);

        await c.query('DELETE FROM results WHERE match_id = $1', [matchId]);
        for (const r of parsedRows) {
          await c.query(
            `INSERT INTO results (match_id, team_id, rank, kills, placement_points, kill_points, total_points, status, submitted_by, published_by, published_at)
             VALUES ($1,$2,$3,$4,$5,$6,$7,'PUBLISHED',$8,$8,now())`,
            [matchId, r.teamId, r.rank, r.kills, r.placementPoints, r.killPoints, r.totalPoints, interaction.user.id]
          );
        }
        await audit({ guildId: interaction.guildId, actorId: interaction.user.id, action: 'MATCH_RESULTS_AMENDED', entityType: 'match', entityId: matchId, before: beforeRes.rows, after: parsedRows.map(r => ({ tag: r.tag, rank: r.rank, kills: r.kills, totalPoints: r.totalPoints })) }, c);
        return { match, rows: parsedRows.sort((a, b) => a.rank - b.rank) };
      });

      if (settings.autoAnnounce && settings.publicChannelId) {
        await postPublicBoard(client, interaction.guildId, 'standings', amended.match.stage_id).catch(() => {});
      }
      await refreshPanels(client, interaction.guildId);
      notifyBroadcastUpdate(interaction.guildId);

      const lines = amended.rows.map(r => `#${r.rank} [${r.tag}] — ${r.kills} kills · **${r.totalPoints} pts**`);
      await replyEphemeral(
        interaction,
        cardPayload({
          title: `Amended — M${amended.match.match_number} Lobby ${amended.match.lobby_name}`,
          accentColor: 0x23a55a,
          blocks: [truncate(lines.join('\n'), 2200)],
          rows: [row(btn('s:phase:scores', '← Scores'), btn('s:home', '← Hub'))]
        })
      );
      return true;
    }

    return false;
  }

  return { handleButton, handleSelect, handleModal };
}
