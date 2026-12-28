import {
  AttachmentBuilder,
  ButtonStyle,
  ChannelType,
  StringSelectMenuBuilder,
  TextInputStyle
} from 'discord.js';
import { DateTime } from 'luxon';

import { config } from '../config.js';
import { decryptSecret, encryptSecret } from '../crypto.js';
import { audit, enqueue, one, q, shortId, tx } from '../db.js';
import { getGuildSettings } from '../settings.js';
import {
  btn,
  cardPayload,
  chunk,
  deferSmart,
  formatWhen,
  getPlayer,
  intField,
  isAdmin,
  lobbyLabelForIndex,
  makeModal,
  noticePayload,
  parseDateTime,
  parseResultCsv,
  replyEphemeral,
  requireAdmin,
  requireStaff,
  requireStage,
  requireTournament,
  row,
  seededOrder,
  standingsRows,
  text,
  truncate,
  userError
} from '../shared.js';
import { postPublicBoard } from '../ui/brackets.js';
import {
  buildStaffPanelPayload,
  buildStaffPhasePayload,
  fetchGuildLiveStats,
  refreshPanels,
  resolveNextStaffAction
} from '../ui/panels.js';
import { signAdminSessionToken } from '../web/admin.js';
import { notifyBroadcastUpdate } from '../web/broadcast.js';

/**
 * Create core Staff & Mod tournament operation handlers.
 */
export function createStaffOpsHandlers({ client, scheduleOutboxKick }) {
  async function buildVerificationQueuePayload(guildId, page = 0) {
    const pageSize = 25;
    const countRow = await one(
      `SELECT COUNT(*)::int AS cnt FROM players WHERE guild_id = $1 AND verification_status = 'PENDING'`,
      [guildId]
    );
    const total = countRow?.cnt || 0;
    if (!total) {
      return noticePayload('Verification Queue', 'No pending player verifications.', 0x23a55a, [
        row(btn('s:phase:players', '← Players'), btn('s:home', '← Hub'))
      ]);
    }

    const totalPages = Math.max(1, Math.ceil(total / pageSize));
    const safePage = Math.max(0, Math.min(totalPages - 1, page));
    const pending = await q(
      `SELECT * FROM players WHERE guild_id = $1 AND verification_status = 'PENDING'
       ORDER BY updated_at LIMIT $2 OFFSET $3`,
      [guildId, pageSize, safePage * pageSize]
    );

    const approveOpts = pending.map(p => ({
      label: truncate(`Approve ${p.ign} · ${p.bgmi_uid}`, 100),
      value: p.discord_user_id,
      description: `User ${p.discord_user_id}`
    }));
    const rejectOpts = pending.map(p => ({
      label: truncate(`Reject ${p.ign} · ${p.bgmi_uid}`, 100),
      value: p.discord_user_id,
      description: `User ${p.discord_user_id}`
    }));

    const lines = pending.map(p => `• <@${p.discord_user_id}> — \`${p.bgmi_uid}\` / \`${p.ign}\``);
    const navRow = [
      btn(`s:verify_bulk_approve:${safePage}`, `Approve All (${pending.length})`, ButtonStyle.Success),
      btn(`s:verify_bulk_reject:${safePage}`, `Reject All (${pending.length})`, ButtonStyle.Danger)
    ];
    if (totalPages > 1) {
      navRow.push(
        btn(`s:verify_page:${safePage - 1}`, '← Prev', ButtonStyle.Secondary, safePage <= 0),
        btn(`s:verify_page:${safePage + 1}`, 'Next →', ButtonStyle.Secondary, safePage >= totalPages - 1)
      );
    }
    navRow.push(btn('s:home', '← Hub'));

    return cardPayload({
      title: `Verification Queue (${total} pending)`,
      subtitle: `Page ${safePage + 1}/${totalPages}`,
      accentColor: 0xf0b232,
      blocks: [truncate(lines.join('\n'), 2000)],
      rows: [
        row(
          new StringSelectMenuBuilder()
            .setCustomId('staff:verify_bulk_approve')
            .setPlaceholder('Select player(s) to APPROVE')
            .setMinValues(1)
            .setMaxValues(pending.length)
            .addOptions(approveOpts)
        ),
        row(
          new StringSelectMenuBuilder()
            .setCustomId('staff:verify_bulk_reject')
            .setPlaceholder('Select player(s) to REJECT')
            .setMinValues(1)
            .setMaxValues(pending.length)
            .addOptions(rejectOpts)
        ),
        row(...navRow)
      ]
    });
  }

  async function applyBulkVerification(interaction, userIds, approved) {
    const nextStatus = approved ? 'VERIFIED' : 'REJECTED';
    await tx(async c => {
      for (const targetUserId of userIds) {
        const existing = await getPlayer(interaction.guildId, targetUserId, c);
        if (!existing) continue;
        const res = await c.query(
          `UPDATE players
           SET verification_status = $3, verified_at = now(), verified_by = $4, updated_at = now()
           WHERE guild_id = $1 AND discord_user_id = $2 RETURNING *`,
          [interaction.guildId, targetUserId, nextStatus, interaction.user.id]
        );
        if (!res.rows.length) continue;
        await audit({
          guildId: interaction.guildId,
          actorId: interaction.user.id,
          action: approved ? 'PLAYER_VERIFIED' : 'PLAYER_REJECTED',
          entityType: 'player',
          entityId: targetUserId,
          before: { bgmiUid: existing.bgmi_uid, ign: existing.ign, status: existing.verification_status },
          after: { bgmiUid: existing.bgmi_uid, ign: existing.ign, status: nextStatus }
        }, c);
        await enqueue('ASSIGN_VERIFIED_ROLE', { guildId: interaction.guildId, discordUserId: targetUserId, verified: approved }, c);
      }
    });
    scheduleOutboxKick();
    await refreshPanels(client, interaction.guildId);
  }

  async function buildStaffMatchPickerPayload(guildId, mode, page = 0) {
    const settings = await getGuildSettings(guildId);
    const tournament = await requireTournament(guildId);
    const stage = await requireStage(tournament.id);
    const pageSize = 25;

    const isDraftResults = mode === 'publish_result';
    const countRow = await one(
      isDraftResults
        ? `SELECT COUNT(DISTINCT m.id)::int AS cnt FROM results r JOIN matches m ON m.id = r.match_id WHERE r.status = 'DRAFT' AND m.stage_id = $1`
        : `SELECT COUNT(*)::int AS cnt FROM matches WHERE stage_id = $1 AND status = 'PUBLISHED'`,
      [stage.id]
    );
    const total = countRow?.cnt || 0;
    if (!total) {
      const msg = isDraftResults ? 'No draft results waiting to publish.' : 'No published matches in the active stage yet.';
      const rows = mode === 'lobby'
        ? [row(btn('s:batch_credentials', 'Batch Set Room Pass', ButtonStyle.Primary), btn('s:home', '← Hub'))]
        : [row(btn('s:home', '← Hub'))];
      return noticePayload('Match Picker', msg, 0x5865f2, rows);
    }

    const totalPages = Math.max(1, Math.ceil(total / pageSize));
    const safePage = Math.max(0, Math.min(totalPages - 1, page));
    const matches = await q(
      isDraftResults
        ? `SELECT DISTINCT m.* FROM results r JOIN matches m ON m.id = r.match_id WHERE r.status = 'DRAFT' AND m.stage_id = $1 ORDER BY m.scheduled_at LIMIT $2 OFFSET $3`
        : `SELECT * FROM matches WHERE stage_id = $1 AND status = 'PUBLISHED' ORDER BY scheduled_at LIMIT $2 OFFSET $3`,
      [stage.id, pageSize, safePage * pageSize]
    );

    const customIdMap = { lobby: 'staff:lobby_select', result: 'staff:result_select', publish_result: 'staff:publish_results_select' };
    const pageIdMap = { lobby: 'staff:lobby_page', result: 'staff:result_page', publish_result: 'staff:pub_result_page' };
    const titleMap = {
      lobby: `Room Credentials — ${stage.name}`,
      result: `Upload Results — ${stage.name}`,
      publish_result: `Publish Results — ${stage.name}`
    };

    const rows = [
      row(
        new StringSelectMenuBuilder()
          .setCustomId(customIdMap[mode])
          .setPlaceholder(`Pick a match (Page ${safePage + 1}/${totalPages})`)
          .setMinValues(1)
          .setMaxValues(1)
          .addOptions(
            matches.map(m => ({
              label: truncate(`M${m.match_number} Lobby ${m.lobby_name} · ${formatWhen(m.scheduled_at, settings.timezone)}`, 100),
              value: m.id,
              description: mode === 'lobby'
                ? (m.room_id ? `Room: ${m.room_id}` : 'Room unset')
                : mode === 'result'
                  ? 'Enter TAG,rank,kills rows'
                  : 'Publish draft scores'
            }))
          )
      )
    ];

    const navBtns = [];
    if (mode === 'lobby') {
      navBtns.push(btn('s:batch_credentials', 'Batch Set (Day / Lobby)', ButtonStyle.Primary));
    }
    if (totalPages > 1) {
      navBtns.push(
        btn(`${pageIdMap[mode]}:${safePage - 1}`, '← Prev', ButtonStyle.Secondary, safePage <= 0),
        btn(`${pageIdMap[mode]}:${safePage + 1}`, 'Next →', ButtonStyle.Secondary, safePage >= totalPages - 1)
      );
    }
    navBtns.push(btn('s:home', '← Hub'));
    rows.push(row(...navBtns));

    return cardPayload({
      title: titleMap[mode],
      subtitle: mode === 'lobby'
        ? 'Select one match or use Batch Set to apply Room ID & Password across a Day or Lobby.'
        : `Page ${safePage + 1}/${totalPages} (${total} matches)`,
      accentColor: 0xf0b232,
      rows
    });
  }

  async function buildAdjustmentsPayload(guildId) {
    const tournament = await requireTournament(guildId);
    const stage = await requireStage(tournament.id);
    const [teams, recent] = await Promise.all([
      standingsRows(stage.id, tournament.id, undefined, stage.round_number),
      q(
        `SELECT a.*, t.tag, t.name
         FROM team_adjustments a
         JOIN teams t ON t.id = a.team_id
         WHERE a.stage_id = $1
         ORDER BY a.created_at DESC LIMIT 8`,
        [stage.id]
      )
    ]);

    if (!teams.length) {
      return noticePayload('Adjust Points', 'No eligible locked teams in the active stage.', 0xf0b232, [row(btn('s:phase:scores', '← Scores'), btn('s:home', '← Hub'))]);
    }

    const recentBlock = recent.length
      ? recent.map(r => `• **[${r.tag}]** \`${r.points > 0 ? `+${r.points}` : r.points}\` pts — ${truncate(r.reason, 60)}`).join('\n')
      : '_No adjustments recorded in this stage yet._';

    const select = new StringSelectMenuBuilder()
      .setCustomId('staff:adjust_team_select')
      .setPlaceholder('Choose a team to adjust points (+/-)')
      .setMinValues(1)
      .setMaxValues(1)
      .addOptions(
        teams.slice(0, 25).map(t => ({
          label: truncate(`[${t.tag}] ${t.name}`, 100),
          value: t.id,
          description: `Current: ${t.cumulative_points} pts (adj: ${t.adjustment_points || 0})`
        }))
      );

    return cardPayload({
      title: `Point Adjustments — ${stage.name}`,
      subtitle: 'Apply penalties or bonus points (included live in standings & tie-breakers).',
      accentColor: 0xf0b232,
      blocks: [`**Recent Adjustments**\n${recentBlock}`],
      rows: [row(select), row(btn('s:phase:scores', '← Scores'), btn('s:home', '← Hub'))]
    });
  }

  async function openPlanLobbiesModal(interaction) {
    if (!await requireStaff(interaction)) return true;
    const settings = await getGuildSettings(interaction.guildId);
    const today = DateTime.now().setZone(settings.timezone).toISODate();
    await interaction.showModal(makeModal('modal:generate_plan', 'Plan Day Lobbies', [
      row(text('day_date', 'Date YYYY-MM-DD', TextInputStyle.Short, { value: today, maxLength: 10 })),
      row(text('start_time', 'Match 1 start HH:mm (24h)', TextInputStyle.Short, { value: '19:00', maxLength: 5 })),
      row(text('mode', 'Mode: FIXED or SPLIT', TextInputStyle.Short, { value: 'SPLIT', maxLength: 10 })),
      row(text('teams_per_match', 'Teams per match (1-25)', TextInputStyle.Short, { value: settings.teamsPerMatch, maxLength: 2 })),
      row(text('matches_per_day', 'Matches per day (1-10)', TextInputStyle.Short, { value: settings.matchesPerDay, maxLength: 2 }))
    ]));
    return true;
  }

  async function openCreateTournamentModal(interaction) {
    if (!await requireAdmin(interaction)) return true;
    const settings = await getGuildSettings(interaction.guildId);
    await interaction.showModal(makeModal('modal:create_tournament', 'Create Tournament', [
      row(text('name', 'Tournament Name', TextInputStyle.Short, { maxLength: 64 })),
      row(text('team_size', 'Players per team (1-8)', TextInputStyle.Short, { value: settings.teamSize, maxLength: 2 })),
      row(text('max_subs', 'Max subs (0-4)', TextInputStyle.Short, { value: settings.maxSubs, maxLength: 2 })),
      row(text('nickname_policy', 'Nickname policy: TAG_IGN or IGN', TextInputStyle.Short, { value: settings.nicknamePolicy, maxLength: 10 })),
      row(text('first_stage_name', 'Stage 1 name', TextInputStyle.Short, { value: 'Qualifiers', maxLength: 40 }))
    ]));
    return true;
  }

  async function openPublishScheduleModal(interaction) {
    if (!await requireStaff(interaction)) return true;
    const settings = await getGuildSettings(interaction.guildId);
    const today = DateTime.now().setZone(settings.timezone).toISODate();
    await interaction.showModal(makeModal('modal:publish_schedule', 'Publish Schedule', [
      row(text('day_date', 'Date YYYY-MM-DD', TextInputStyle.Short, { value: today, maxLength: 10 })),
      row(text('confirm', 'Type PUBLISH', TextInputStyle.Short, { maxLength: 10 }))
    ]));
    return true;
  }

  async function openAdvanceBracketModal(interaction) {
    if (!await requireAdmin(interaction)) return true;
    const settings = await getGuildSettings(interaction.guildId);
    await interaction.showModal(makeModal('modal:advance_bracket', 'Advance Stage', [
      row(text('top_n', 'Teams qualifying', TextInputStyle.Short, { value: 16, maxLength: 3 })),
      row(text('next_stage_name', 'Next stage name', TextInputStyle.Short, { value: 'Semifinals', maxLength: 40 })),
      row(text('next_teams_per_match', 'Teams per match', TextInputStyle.Short, { value: settings.teamsPerMatch, maxLength: 2 })),
      row(text('next_matches_per_day', 'Matches per day', TextInputStyle.Short, { value: settings.matchesPerDay, maxLength: 2 })),
      row(text('confirm', 'Type ADVANCE', TextInputStyle.Short, { maxLength: 10 }))
    ]));
    return true;
  }

  async function handleButton(interaction) {
    let id = interaction.customId;

    if (id === 's:next_step') {
      if (!await requireStaff(interaction)) return true;
      const [stats, settings] = await Promise.all([fetchGuildLiveStats(interaction.guildId), getGuildSettings(interaction.guildId)]);
      id = resolveNextStaffAction(stats, settings).actionId;
    } else if (id.startsWith('s:guide_launch:')) {
      if (!await requireStaff(interaction)) return true;
      const pageNum = Number(id.slice('s:guide_launch:'.length)) || 1;
      const pageMap = { 1: 's:settings', 2: 's:verification_queue', 3: 's:generate_day_plan', 4: 's:upload_results', 5: 's:phase:scores' };
      id = pageMap[pageNum] || 's:phase:setup';
    }

    if (id === 's:create_tournament') return openCreateTournamentModal(interaction);
    if (id === 's:generate_day_plan') return openPlanLobbiesModal(interaction);
    if (id === 's:publish_schedule') return openPublishScheduleModal(interaction);
    if (id === 's:advance_bracket') return openAdvanceBracketModal(interaction);

    if (id === 's:batch_credentials') {
      if (!await requireStaff(interaction)) return true;
      const settings = await getGuildSettings(interaction.guildId);
      const today = DateTime.now().setZone(settings.timezone).toISODate();
      await interaction.showModal(makeModal('modal:batch_credentials', 'Batch Set Room Credentials', [
        row(text('scope', 'Scope: ALL_UNSET, DAY:YYYY-MM-DD, or LOBBY:A', TextInputStyle.Short, {
          value: `DAY:${today}`,
          placeholder: 'ALL_UNSET | DAY:2026-12-28 | LOBBY:A',
          maxLength: 32
        })),
        row(text('room_id', 'BGMI Room ID', TextInputStyle.Short, { maxLength: 64 })),
        row(text('room_password', 'Room Password', TextInputStyle.Short, { maxLength: 64 })),
        row(text('notes', 'Map / Notes override (optional)', TextInputStyle.Short, { required: false, maxLength: 200 }))
      ]));
      return true;
    }

    const handledButtons = [
      's:home', 's:refresh', 's:web_admin', 's:verification_queue',
      's:import_queue', 's:lobby_credentials', 's:upload_results',
      's:publish_results', 's:adjust_points', 's:audit_log', 's:audit_export'
    ];
    const handledPrefixes = [
      's:phase:', 's:verify_page:', 's:verify_bulk_approve:',
      's:verify_bulk_reject:', 'staff:lobby_page:', 'staff:result_page:', 'staff:pub_result_page:'
    ];

    if (!handledButtons.includes(id) && !handledPrefixes.some(p => id.startsWith(p))) {
      return false;
    }

    await deferSmart(interaction);

    if (id === 's:home' || id === 's:refresh') {
      if (!await requireStaff(interaction)) return true;
      if (id === 's:refresh') await refreshPanels(client, interaction.guildId);
      await replyEphemeral(interaction, await buildStaffPanelPayload(interaction.guildId));
      return true;
    }

    if (id === 's:web_admin') {
      if (!await requireStaff(interaction)) return true;
      const base = (process.env.PUBLIC_URL || `http://localhost:${config.port || 3000}`).replace(/\/+$/, '');
      const token = signAdminSessionToken({
        guildId: interaction.guildId,
        userId: interaction.user.id,
        username: interaction.member?.displayName || interaction.user.username,
        isAdmin: isAdmin(interaction)
      });
      const loginUrl = `${base}/admin/auth?token=${encodeURIComponent(token)}`;
      await replyEphemeral(
        interaction,
        cardPayload({
          title: 'Web Staff Portal',
          subtitle: `Signed 12-hour session for **${truncate(interaction.user.username, 32)}** (${isAdmin(interaction) ? 'Admin' : 'Staff'}).`,
          accentColor: 0x5865f2,
          blocks: [`URL: \`${base}/admin\``],
          rows: [row(btn(loginUrl, 'Open Web Admin Portal', ButtonStyle.Link), btn('s:home', '← Hub'))]
        })
      );
      return true;
    }

    if (id.startsWith('s:phase:')) {
      if (!await requireStaff(interaction)) return true;
      await replyEphemeral(interaction, await buildStaffPhasePayload(interaction.guildId, id.slice('s:phase:'.length)));
      return true;
    }

    if (id === 's:verification_queue' || id.startsWith('s:verify_page:')) {
      if (!await requireStaff(interaction)) return true;
      const page = id.startsWith('s:verify_page:') ? Number(id.slice('s:verify_page:'.length)) || 0 : 0;
      await replyEphemeral(interaction, await buildVerificationQueuePayload(interaction.guildId, page));
      return true;
    }

    if (id.startsWith('s:verify_bulk_approve:') || id.startsWith('s:verify_bulk_reject:')) {
      if (!await requireStaff(interaction)) return true;
      const approved = id.startsWith('s:verify_bulk_approve:');
      const page = Number(id.split(':').pop()) || 0;
      const pending = await q(
        `SELECT discord_user_id FROM players WHERE guild_id = $1 AND verification_status = 'PENDING' ORDER BY updated_at LIMIT 25 OFFSET $2`,
        [interaction.guildId, page * 25]
      );
      if (pending.length) {
        await applyBulkVerification(interaction, pending.map(p => p.discord_user_id), approved);
      }
      await replyEphemeral(interaction, await buildVerificationQueuePayload(interaction.guildId, 0));
      return true;
    }

    if (id === 's:import_queue') {
      if (!await requireStaff(interaction)) return true;
      const pending = await q(
        `SELECT * FROM pending_registrations WHERE status = 'PENDING' AND (guild_id = $1 OR guild_id IS NULL) ORDER BY created_at LIMIT 6`,
        [interaction.guildId]
      );
      if (!pending.length) {
        await replyEphemeral(interaction, noticePayload('Forms Queue', 'No pending Google Form submissions.', 0x23a55a, [row(btn('s:phase:players', '← Players'), btn('s:home', '← Hub'))]));
        return true;
      }

      const options = [];
      for (const reg of pending) {
        const token = truncate(reg.token || reg.form_response_id || reg.id, 16);
        options.push(
          { label: truncate(`Auto-Stage Team ${token}`, 100), value: `stage:${reg.id}`, description: 'Create verified players & DRAFT team' },
          { label: truncate(`View ${token}`, 100), value: `view:${reg.id}`, description: 'Inspect raw payload' },
          { label: truncate(`Approve ${token}`, 100), value: `approve:${reg.id}`, description: 'Mark reviewed only' },
          { label: truncate(`Reject ${token}`, 100), value: `reject:${reg.id}`, description: 'Reject submission' }
        );
      }
      const lines = pending.map(r => `• \`${r.form_response_id || r.id}\` · token \`${r.token || 'none'}\``);
      await replyEphemeral(
        interaction,
        cardPayload({
          title: 'Google Forms Queue',
          subtitle: `${pending.length} submission(s) waiting`,
          accentColor: 0xf0b232,
          blocks: [lines.join('\n')],
          rows: [
            row(new StringSelectMenuBuilder().setCustomId('staff:import_action').setPlaceholder('Select action').setMinValues(1).setMaxValues(1).addOptions(options.slice(0, 25))),
            row(btn('s:phase:players', '← Players'), btn('s:home', '← Hub'))
          ]
        })
      );
      return true;
    }

    if (id === 's:lobby_credentials' || id.startsWith('staff:lobby_page:')) {
      if (!await requireStaff(interaction)) return true;
      const page = id.startsWith('staff:lobby_page:') ? Number(id.slice('staff:lobby_page:'.length)) || 0 : 0;
      await replyEphemeral(interaction, await buildStaffMatchPickerPayload(interaction.guildId, 'lobby', page));
      return true;
    }

    if (id === 's:upload_results' || id.startsWith('staff:result_page:')) {
      if (!await requireStaff(interaction)) return true;
      const page = id.startsWith('staff:result_page:') ? Number(id.slice('staff:result_page:'.length)) || 0 : 0;
      await replyEphemeral(interaction, await buildStaffMatchPickerPayload(interaction.guildId, 'result', page));
      return true;
    }

    if (id === 's:publish_results' || id.startsWith('staff:pub_result_page:')) {
      if (!await requireStaff(interaction)) return true;
      const page = id.startsWith('staff:pub_result_page:') ? Number(id.slice('staff:pub_result_page:'.length)) || 0 : 0;
      await replyEphemeral(interaction, await buildStaffMatchPickerPayload(interaction.guildId, 'publish_result', page));
      return true;
    }

    if (id === 's:adjust_points') {
      if (!await requireStaff(interaction)) return true;
      await replyEphemeral(interaction, await buildAdjustmentsPayload(interaction.guildId));
      return true;
    }

    if (id === 's:audit_log') {
      if (!await requireStaff(interaction)) return true;
      const entries = await q(`SELECT * FROM audit_log WHERE guild_id = $1 ORDER BY created_at DESC LIMIT 12`, [interaction.guildId]);
      if (!entries.length) {
        await replyEphemeral(interaction, noticePayload('Audit Log', 'No entries logged yet.', 0x5865f2, [row(btn('s:home', '← Hub'))]));
        return true;
      }
      const lines = entries.map(e => `• ${e.created_at.toISOString().slice(0, 16)} · \`${e.action}\` · ${e.entity_type || ''} \`${e.entity_id || ''}\` · <@${e.actor_discord_id || '0'}>`);
      await replyEphemeral(
        interaction,
        cardPayload({
          title: 'Recent Audit Log',
          accentColor: 0x5865f2,
          blocks: [truncate(lines.join('\n'), 2200)],
          rows: [row(btn('s:audit_export', 'Export Audit CSV', ButtonStyle.Primary), btn('s:home', '← Hub'))]
        })
      );
      return true;
    }

    if (id === 's:audit_export') {
      if (!await requireStaff(interaction)) return true;
      const entries = await q(
        `SELECT created_at, action, entity_type, entity_id, actor_discord_id, reason FROM audit_log WHERE guild_id = $1 ORDER BY created_at DESC LIMIT 500`,
        [interaction.guildId]
      );
      if (!entries.length) {
        await replyEphemeral(interaction, noticePayload('Audit Log', 'Nothing to export.', 0x5865f2, [row(btn('s:home', '← Hub'))]));
        return true;
      }
      const esc = v => {
        const s = String(v ?? '');
        return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
      };
      const csvLines = ['created_at,action,entity_type,entity_id,actor_discord_id,reason'];
      for (const e of entries) {
        csvLines.push([e.created_at.toISOString(), e.action, e.entity_type || '', e.entity_id || '', e.actor_discord_id || '', e.reason || ''].map(esc).join(','));
      }
      await replyEphemeral(
        interaction,
        cardPayload({
          title: 'Audit Log CSV',
          subtitle: `Exported ${entries.length} entry rows.`,
          accentColor: 0x23a55a,
          files: [new AttachmentBuilder(Buffer.from(csvLines.join('\n'), 'utf8'), { name: 'audit-log.csv' })],
          rows: [row(btn('s:audit_log', '← Audit Log'), btn('s:home', '← Hub'))]
        })
      );
      return true;
    }

    return false;
  }

  async function handleSelect(interaction) {
    const id = interaction.customId;
    const value = interaction.values[0];

    /* Modal-opening selects (never defer before showModal) */
    if (id === 'staff:lobby_select') {
      if (!await requireStaff(interaction)) return true;
      const match = await one('SELECT * FROM matches WHERE id = $1', [value]);
      if (!match) throw userError('Match not found.');
      await interaction.showModal(makeModal(`modal:lobby_credentials:${match.id}`, truncate(`Room — M${match.match_number} ${match.lobby_name}`, 45), [
        row(text('room_id', 'BGMI Room ID', TextInputStyle.Short, { value: match.room_id || '', maxLength: 64 })),
        row(text('room_password', 'Room Password', TextInputStyle.Short, { value: match.room_password ? decryptSecret(match.room_password) : '', maxLength: 64 })),
        row(text('notes', 'Map / Notes (optional)', TextInputStyle.Paragraph, { required: false, value: match.notes || '', maxLength: 400 }))
      ]));
      return true;
    }

    if (id === 'staff:result_select') {
      if (!await requireStaff(interaction)) return true;
      const match = await one('SELECT * FROM matches WHERE id = $1', [value]);
      if (!match) throw userError('Match not found.');
      if (match.status !== 'PUBLISHED') throw userError('Only published matches can receive results.');
      const pubCheck = await one(`SELECT COUNT(*)::int AS cnt FROM results WHERE match_id = $1 AND status = 'PUBLISHED'`, [match.id]);
      if (pubCheck?.cnt > 0) throw userError('Results are already published for this match.');

      const draftRows = await q(
        `SELECT r.rank, r.kills, t.tag FROM results r JOIN teams t ON t.id = r.team_id WHERE r.match_id = $1 AND r.status = 'DRAFT' ORDER BY r.rank`,
        [match.id]
      );
      const assigned = draftRows.length
        ? []
        : await q(`SELECT mt.slot, t.tag FROM match_teams mt JOIN teams t ON t.id = mt.team_id WHERE mt.match_id = $1 ORDER BY mt.slot`, [match.id]);
      const prefillCsv = draftRows.length
        ? draftRows.map(r => `${r.tag},${r.rank},${r.kills}`).join('\n')
        : assigned.map(t => `${t.tag},,`).join('\n');

      await interaction.showModal(makeModal(`modal:upload_results:${match.id}`, truncate(`Scores — M${match.match_number} ${match.lobby_name}`, 45), [
        row(text('csv', 'TAG,rank,kills rows', TextInputStyle.Paragraph, {
          ...(prefillCsv ? { value: truncate(prefillCsv, 4000) } : {}),
          placeholder: 'ABCD,1,8\nWXYZ,2,5',
          maxLength: 4000
        })),
        row(text('proof_url', 'Scoreboard Proof URL (optional)', TextInputStyle.Short, { required: false, value: match.proof_url || '', maxLength: 400 }))
      ]));
      return true;
    }

    if (id === 'staff:adjust_team_select') {
      if (!await requireStaff(interaction)) return true;
      const team = await one('SELECT * FROM teams WHERE id = $1', [value]);
      if (!team) throw userError('Team not found.');
      await interaction.showModal(makeModal(`modal:adjust_points:${team.id}`, truncate(`Adjust Points — [${team.tag}]`, 45), [
        row(text('points', 'Points adjustment (e.g. -5 or +3)', TextInputStyle.Short, { placeholder: '-5', maxLength: 6 })),
        row(text('reason', 'Reason', TextInputStyle.Short, { placeholder: 'Late lobby entry / fair play bonus', maxLength: 160 }))
      ]));
      return true;
    }

    const handledSelects = ['staff:verify_bulk_approve', 'staff:verify_bulk_reject', 'staff:import_action', 'staff:publish_results_select'];
    if (!handledSelects.includes(id)) return false;

    await deferSmart(interaction);
    if (!await requireStaff(interaction)) return true;

    if (id === 'staff:verify_bulk_approve' || id === 'staff:verify_bulk_reject') {
      await applyBulkVerification(interaction, interaction.values, id === 'staff:verify_bulk_approve');
      await replyEphemeral(interaction, await buildVerificationQueuePayload(interaction.guildId, 0));
      return true;
    }

    if (id === 'staff:import_action') {
      const [action, regId] = value.split(':');
      if (!['view', 'stage', 'approve', 'reject'].includes(action) || !regId) throw userError('Invalid import action.');

      if (action === 'view') {
        const reg = await one('SELECT * FROM pending_registrations WHERE id = $1', [regId]);
        if (!reg) throw userError('Form entry not found.');
        await replyEphemeral(
          interaction,
          cardPayload({
            title: `Form Submission — ${reg.form_response_id || reg.id}`,
            subtitle: `Status: **${reg.status}** · Token: \`${reg.token || 'none'}\``,
            blocks: [`\`\`\`json\n${truncate(JSON.stringify(reg.raw_payload, null, 2), 2000)}\n\`\`\``],
            rows: [row(btn('s:import_queue', '← Form Queue'), btn('s:home', '← Hub'))]
          })
        );
        return true;
      }

      if (action === 'stage') {
        const staged = await tx(async c => {
          const regRes = await c.query('SELECT * FROM pending_registrations WHERE id = $1 FOR UPDATE', [regId]);
          const reg = regRes.rows[0];
          if (!reg) throw userError('Submission not found.');
          if (reg.status !== 'PENDING') throw userError(`Already ${reg.status}.`);
          const tournament = await requireTournament(interaction.guildId, c);
          const answers = reg.raw_payload?.answers || {};
          const teamName = String(answers['Team name'] || '').trim();
          const teamTag = String(answers['Team tag'] || '').trim().toUpperCase();
          const capId = String(answers['Captain Discord user ID'] || '').replace(/\D/g, '');
          const capUid = String(answers['Captain BGMI UID'] || '').replace(/\D/g, '');
          const capIgn = String(answers['Captain exact IGN'] || '').trim();
          if (!teamName || !/^[A-Z0-9]{2,5}$/.test(teamTag) || !capId || !/^\d{5,20}$/.test(capUid) || !capIgn) {
            throw userError('Missing valid Team name, 2-5 char Tag, Captain Discord ID, BGMI UID, or IGN.');
          }
          const dup = await c.query(`SELECT 1 FROM teams WHERE tournament_id = $1 AND (UPPER(tag) = $2 OR LOWER(name) = LOWER($3)) LIMIT 1`, [tournament.id, teamTag, teamName]);
          if (dup.rows.length) throw userError(`Team ${teamName} [${teamTag}] already exists.`);

          const entries = [{ discordId: capId, uid: capUid, ign: capIgn, role: 'CAPTAIN' }];
          const slotKeys = [
            ['Player 2 Discord ID', 'Player 2 BGMI UID', 'Player 2 IGN', 'PLAYER'],
            ['Player 3 Discord ID', 'Player 3 BGMI UID', 'Player 3 IGN', 'PLAYER'],
            ['Player 4 Discord ID', 'Player 4 BGMI UID', 'Player 4 IGN', 'PLAYER'],
            ['Substitute Discord ID', 'Substitute BGMI UID', 'Substitute IGN', 'SUB']
          ];
          for (const [ik, uk, nk, role] of slotKeys) {
            const d = String(answers[ik] || '').replace(/\D/g, '');
            const u = String(answers[uk] || '').replace(/\D/g, '');
            const n = String(answers[nk] || '').trim();
            if (d && /^\d{5,20}$/.test(u) && n) entries.push({ discordId: d, uid: u, ign: n, role });
          }

          const newTeamId = shortId('team');
          await c.query(
            `INSERT INTO teams (id, tournament_id, guild_id, name, tag, captain_discord_id, status, roster_locked) VALUES ($1,$2,$3,$4,$5,$6,'DRAFT',FALSE)`,
            [newTeamId, tournament.id, interaction.guildId, teamName, teamTag, capId]
          );
          for (const e of entries) {
            await c.query(
              `INSERT INTO players (guild_id, discord_user_id, bgmi_uid, ign, registration_token, verification_status, verified_at, verified_by)
               VALUES ($1,$2,$3,$4,$5,'VERIFIED',now(),$6)
               ON CONFLICT (guild_id, discord_user_id) DO UPDATE SET
                 bgmi_uid = EXCLUDED.bgmi_uid, ign = EXCLUDED.ign, verification_status = 'VERIFIED',
                 verified_at = now(), verified_by = EXCLUDED.verified_by, updated_at = now()`,
              [interaction.guildId, e.discordId, e.uid, e.ign, reg.token, interaction.user.id]
            );
            await c.query(`INSERT INTO team_members (team_id, tournament_id, discord_user_id, role) VALUES ($1,$2,$3,$4) ON CONFLICT (tournament_id, discord_user_id) DO NOTHING`, [newTeamId, tournament.id, e.discordId, e.role]);
            await enqueue('ASSIGN_VERIFIED_ROLE', { guildId: interaction.guildId, discordUserId: e.discordId, verified: true }, c);
          }
          await c.query(`UPDATE pending_registrations SET status = 'STAGED', reviewed_by = $2, reviewed_at = now() WHERE id = $1`, [regId, interaction.user.id]);
          await audit({ guildId: interaction.guildId, actorId: interaction.user.id, action: 'FORM_IMPORT_STAGED', entityType: 'team', entityId: newTeamId, after: { regId, teamTag } }, c);
          return { teamTag, teamName, count: entries.length };
        });

        scheduleOutboxKick();
        await refreshPanels(client, interaction.guildId);
        await replyEphemeral(interaction, noticePayload('Form Team Staged', `Created draft squad **[${staged.teamTag}] ${staged.teamName}** with **${staged.count}** verified players.`, 0x23a55a, [row(btn('s:import_queue', '← Form Queue'), btn('s:home', '← Hub'))]));
        return true;
      }

      const nextStatus = action === 'approve' ? 'APPROVED' : 'REJECTED';
      await tx(async c => {
        await c.query(`UPDATE pending_registrations SET status = $2, reviewed_by = $3, reviewed_at = now() WHERE id = $1`, [regId, nextStatus, interaction.user.id]);
        await audit({ guildId: interaction.guildId, actorId: interaction.user.id, action: action === 'approve' ? 'FORM_IMPORT_APPROVED' : 'FORM_IMPORT_REJECTED', entityType: 'pending_registration', entityId: regId, after: { status: nextStatus } }, c);
      });
      await refreshPanels(client, interaction.guildId);
      await replyEphemeral(interaction, noticePayload('Form Updated', `Marked \`${regId}\` as **${nextStatus}**.`, 0x5865f2, [row(btn('s:import_queue', '← Form Queue'), btn('s:home', '← Hub'))]));
      return true;
    }

    if (id === 'staff:publish_results_select') {
      const settings = await getGuildSettings(interaction.guildId);
      const published = await tx(async c => {
        const mRes = await c.query('SELECT * FROM matches WHERE id = $1 FOR UPDATE', [value]);
        const match = mRes.rows[0];
        if (!match) throw userError('Match not found.');
        const existingPub = await c.query(`SELECT COUNT(*)::int AS cnt FROM results WHERE match_id = $1 AND status = 'PUBLISHED'`, [value]);
        if (existingPub.rows[0].cnt > 0) throw userError('Results already published.');
        if (settings.requireTwoPersonApproval) {
          const selfSub = await c.query(`SELECT 1 FROM results WHERE match_id = $1 AND status = 'DRAFT' AND submitted_by = $2 LIMIT 1`, [value, interaction.user.id]);
          if (selfSub.rows.length) throw userError('2-person review is enabled: another staff member must publish.');
        }
        const upd = await c.query(`UPDATE results SET status = 'PUBLISHED', published_by = $2, published_at = now() WHERE match_id = $1 AND status = 'DRAFT' RETURNING *`, [value, interaction.user.id]);
        if (!upd.rows.length) throw userError('No draft results found.');
        await audit({ guildId: interaction.guildId, actorId: interaction.user.id, action: 'MATCH_RESULTS_PUBLISHED', entityType: 'match', entityId: value, after: { rowCount: upd.rows.length } }, c);
        const rowsRes = await c.query(`SELECT r.rank, r.kills, r.total_points, t.tag, t.name FROM results r JOIN teams t ON t.id = r.team_id WHERE r.match_id = $1 AND r.status = 'PUBLISHED' ORDER BY r.rank`, [value]);
        return { match, rows: rowsRes.rows };
      });

      if (published.match.thread_id) {
        const thread = await client.channels.fetch(published.match.thread_id).catch(() => null);
        if (thread?.isThread?.()) await thread.setArchived(true, 'Results published').catch(() => {});
      }
      if (settings.autoAnnounce && settings.publicChannelId) {
        await postPublicBoard(client, interaction.guildId, 'standings', published.match.stage_id).catch(() => {});
      }
      await refreshPanels(client, interaction.guildId);
      notifyBroadcastUpdate(interaction.guildId);

      const lines = published.rows.map(r => `#${r.rank} [${r.tag}] ${r.name} — ${r.kills} kills · **${r.total_points} pts**`);
      await replyEphemeral(
        interaction,
        cardPayload({
          title: `Published — M${published.match.match_number} Lobby ${published.match.lobby_name}`,
          accentColor: 0x23a55a,
          blocks: [truncate(lines.join('\n'), 2200)],
          rows: [row(btn('s:phase:scores', '← Scores'), btn('s:home', '← Hub'))]
        })
      );
      return true;
    }

    return false;
  }

  async function handleModal(interaction) {
    const id = interaction.customId;
    const isOpsModal = [
      'modal:create_tournament',
      'modal:generate_plan',
      'modal:publish_schedule',
      'modal:advance_bracket',
      'modal:batch_credentials'
    ].includes(id)
      || id.startsWith('modal:lobby_credentials:')
      || id.startsWith('modal:upload_results:')
      || id.startsWith('modal:adjust_points:');

    if (!isOpsModal) return false;

    await deferSmart(interaction);

    if (id === 'modal:create_tournament') {
      if (!await requireAdmin(interaction)) return true;
      const settings = await getGuildSettings(interaction.guildId);
      const name = interaction.fields.getTextInputValue('name').trim();
      const teamSize = intField(interaction.fields.getTextInputValue('team_size'), 'Players per team', 1, 8);
      const maxSubs = intField(interaction.fields.getTextInputValue('max_subs'), 'Max subs', 0, 4);
      const policy = interaction.fields.getTextInputValue('nickname_policy').trim().toUpperCase();
      const firstStageName = interaction.fields.getTextInputValue('first_stage_name').trim();
      if (name.length < 2 || name.length > 64) throw userError('Tournament name must be 2-64 chars.');
      if (!['TAG_IGN', 'IGN'].includes(policy)) throw userError('Nickname policy must be TAG_IGN or IGN.');
      if (!firstStageName || firstStageName.length > 40) throw userError('Stage 1 name must be 1-40 chars.');

      const created = await tx(async c => {
        const prior = await c.query(`UPDATE tournaments SET status = 'COMPLETED' WHERE guild_id = $1 AND status = 'ACTIVE' RETURNING id`, [interaction.guildId]);
        if (prior.rows.length) {
          await c.query(`UPDATE stages SET status = 'COMPLETED' WHERE tournament_id = ANY($1::text[]) AND status = 'ACTIVE'`, [prior.rows.map(r => r.id)]);
        }
        const tournamentId = shortId('trn');
        const stageId = shortId('stg');
        await c.query(
          `INSERT INTO tournaments (id, guild_id, name, status, team_size, max_subs, nickname_policy) VALUES ($1,$2,$3,'ACTIVE',$4,$5,$6)`,
          [tournamentId, interaction.guildId, name, teamSize, maxSubs, policy]
        );
        await c.query(
          `INSERT INTO stages (id, tournament_id, round_number, name, status, teams_per_match, matches_per_day) VALUES ($1,$2,1,$3,'ACTIVE',$4,$5)`,
          [stageId, tournamentId, firstStageName, settings.teamsPerMatch, settings.matchesPerDay]
        );
        await audit({ guildId: interaction.guildId, actorId: interaction.user.id, action: 'TOURNAMENT_CREATED', entityType: 'tournament', entityId: tournamentId, after: { name, firstStageName } }, c);
        return { tournamentId, stageId };
      });

      await refreshPanels(client, interaction.guildId);
      notifyBroadcastUpdate(interaction.guildId);
      await replyEphemeral(
        interaction,
        noticePayload('Tournament Created', `**${name}** active · Stage 1: **${firstStageName}** (${teamSize}+${maxSubs} · \`${policy}\`)`, 0x23a55a, [row(btn('s:home', '← Hub'))])
      );
      return true;
    }

    if (id === 'modal:generate_plan') {
      if (!await requireStaff(interaction)) return true;
      const settings = await getGuildSettings(interaction.guildId);
      const dayDate = interaction.fields.getTextInputValue('day_date').trim();
      const startTime = interaction.fields.getTextInputValue('start_time').trim();
      const mode = interaction.fields.getTextInputValue('mode').trim().toUpperCase();
      const teamsPerMatch = intField(interaction.fields.getTextInputValue('teams_per_match'), 'Teams/match', 1, 25);
      const matchesPerDay = intField(interaction.fields.getTextInputValue('matches_per_day'), 'Matches/day', 1, 10);
      if (!['FIXED', 'SPLIT'].includes(mode)) throw userError('Mode must be FIXED or SPLIT.');

      const startDt = parseDateTime(dayDate, startTime, settings.timezone);
      const normalizedDayDate = startDt.toISODate();

      const plan = await tx(async c => {
        const tournament = await requireTournament(interaction.guildId, c);
        const stage = await requireStage(tournament.id, c);
        const pubRes = await c.query(`SELECT COUNT(*)::int AS cnt FROM matches WHERE stage_id = $1 AND day_date = $2 AND status = 'PUBLISHED'`, [stage.id, normalizedDayDate]);
        if (pubRes.rows[0].cnt > 0) throw userError(`Published matches already exist for ${normalizedDayDate}.`);
        await c.query(`DELETE FROM matches WHERE stage_id = $1 AND day_date = $2 AND status = 'DRAFT'`, [stage.id, normalizedDayDate]);

        const teamsRes = await c.query(
          `SELECT t.* FROM teams t
           WHERE t.tournament_id = $1 AND t.roster_locked = TRUE
             AND ($2::int = 1 OR EXISTS (SELECT 1 FROM qualifications q_in WHERE q_in.next_stage_id = $3 AND q_in.team_id = t.id AND q_in.status = 'QUALIFIED'))
           ORDER BY t.created_at`,
          [tournament.id, stage.round_number, stage.id]
        );
        const eligible = teamsRes.rows;
        if (!eligible.length) throw userError('No eligible confirmed squads in the active stage.');

        const maps = String(settings.mapRotation || 'Erangel,Miramar,Sanhok,Erangel').split(',').map(m => m.trim()).filter(Boolean);
        const fixedGroups = mode === 'FIXED' ? chunk(seededOrder(eligible, `${stage.id}:${normalizedDayDate}`), teamsPerMatch) : null;
        const createdMatches = [];

        for (let mNum = 1; mNum <= matchesPerDay; mNum += 1) {
          const groups = fixedGroups || chunk(seededOrder(eligible, `${stage.id}:${normalizedDayDate}:M${mNum}`), teamsPerMatch);
          const scheduledAt = startDt.plus({ minutes: (mNum - 1) * 45 }).toUTC().toJSDate();
          const mapNote = maps.length ? `Map: ${maps[(mNum - 1) % maps.length]}` : null;

          for (let gIdx = 0; gIdx < groups.length; gIdx += 1) {
            const lobbyName = lobbyLabelForIndex(gIdx);
            const matchId = shortId('m');
            const groupTeams = groups[gIdx];
            await c.query(
              `INSERT INTO matches (id, stage_id, tournament_id, day_date, match_number, lobby_name, scheduled_at, status, notes)
               VALUES ($1,$2,$3,$4,$5,$6,$7,'DRAFT',$8)`,
              [matchId, stage.id, tournament.id, normalizedDayDate, mNum, lobbyName, scheduledAt, mapNote]
            );
            for (let sIdx = 0; sIdx < groupTeams.length; sIdx += 1) {
              await c.query(`INSERT INTO match_teams (match_id, team_id, slot) VALUES ($1,$2,$3)`, [matchId, groupTeams[sIdx].id, sIdx + 1]);
            }
            createdMatches.push({ matchNumber: mNum, lobbyName, teamCount: groupTeams.length, scheduledAt });
          }
        }

        await audit({ guildId: interaction.guildId, actorId: interaction.user.id, action: 'DAY_PLAN_GENERATED', entityType: 'stage', entityId: stage.id, after: { dayDate: normalizedDayDate, mode, matchesCreated: createdMatches.length } }, c);
        return { stage, eligibleCount: eligible.length, createdMatches };
      });

      await refreshPanels(client, interaction.guildId);
      const lines = plan.createdMatches.slice(0, 15).map(m => `• M${m.matchNumber} Lobby ${m.lobbyName} (${m.teamCount} teams) — ${formatWhen(m.scheduledAt, settings.timezone)}`);
      await replyEphemeral(
        interaction,
        cardPayload({
          title: `Draft Plan Created (${mode})`,
          subtitle: `${plan.stage.name} · ${normalizedDayDate} · ${plan.eligibleCount} squads`,
          accentColor: 0x23a55a,
          blocks: [truncate(lines.join('\n'), 2000)],
          rows: [row(btn('s:brackets', 'View Brackets', ButtonStyle.Primary), btn('s:home', '← Hub'))]
        })
      );
      return true;
    }

    if (id === 'modal:publish_schedule') {
      if (!await requireStaff(interaction)) return true;
      const settings = await getGuildSettings(interaction.guildId);
      const dayDate = interaction.fields.getTextInputValue('day_date').trim();
      if (interaction.fields.getTextInputValue('confirm').trim().toUpperCase() !== 'PUBLISH') {
        throw userError('Type PUBLISH to publish the schedule.');
      }
      const parsedDate = DateTime.fromISO(dayDate, { zone: settings.timezone });
      if (!parsedDate.isValid) throw userError('Use date format YYYY-MM-DD.');
      const normalizedDayDate = parsedDate.toISODate();

      const publishedMatches = await tx(async c => {
        const tournament = await requireTournament(interaction.guildId, c);
        const stage = await requireStage(tournament.id, c);
        const res = await c.query(
          `UPDATE matches SET status = 'PUBLISHED', published_at = now() WHERE stage_id = $1 AND day_date = $2 AND status = 'DRAFT' RETURNING *`,
          [stage.id, normalizedDayDate]
        );
        if (!res.rows.length) throw userError(`No draft matches found for ${normalizedDayDate}.`);
        await audit({ guildId: interaction.guildId, actorId: interaction.user.id, action: 'SCHEDULE_PUBLISHED', entityType: 'stage', entityId: stage.id, after: { dayDate: normalizedDayDate, matchCount: res.rows.length } }, c);
        return res.rows.sort((a, b) => a.match_number - b.match_number || a.lobby_name.localeCompare(b.lobby_name));
      });

      let threads = 0;
      if (settings.autoThreads && settings.publicChannelId) {
        const parentCh = await client.channels.fetch(settings.publicChannelId).catch(() => null);
        if (parentCh?.threads?.create) {
          for (const match of publishedMatches.slice(0, 10)) {
            try {
              const thread = await parentCh.threads.create({
                name: truncate(`M${match.match_number}-Lobby-${match.lobby_name}`, 100),
                type: ChannelType.PrivateThread,
                reason: 'Auto lobby thread'
              }).catch(() => parentCh.threads.create({ name: truncate(`M${match.match_number}-Lobby-${match.lobby_name}`, 100), type: ChannelType.PublicThread }));
              if (thread) {
                threads += 1;
                await q('UPDATE matches SET thread_id = $1 WHERE id = $2', [thread.id, match.id]);
                const users = await q(`SELECT DISTINCT rs.discord_user_id FROM match_teams mt JOIN roster_snapshots rs ON rs.team_id = mt.team_id WHERE mt.match_id = $1`, [match.id]);
                for (const u of users) {
                  if (!String(u.discord_user_id).startsWith('990000000000')) await thread.members.add(u.discord_user_id).catch(() => {});
                }
                await thread.send(noticePayload(`M${match.match_number} Lobby ${match.lobby_name}`, `Starts ${formatWhen(match.scheduled_at, settings.timezone)}${match.notes ? ` · ${match.notes}` : ''}\nOpen **My Schedule** on the Member Hub for Room ID & Check-In.`, 0x5865f2)).catch(() => {});
              }
            } catch {
              // ignore individual thread failures
            }
          }
        }
      }

      if (settings.autoAnnounce && settings.publicChannelId) {
        await postPublicBoard(client, interaction.guildId, 'schedule', normalizedDayDate).catch(() => {});
      }
      await refreshPanels(client, interaction.guildId);
      notifyBroadcastUpdate(interaction.guildId);
      await replyEphemeral(
        interaction,
        noticePayload(`Published — ${normalizedDayDate}`, `Published **${publishedMatches.length}** matches${threads ? ` and ${threads} threads` : ''}.`, 0x23a55a, [row(btn('s:lobby_credentials', 'Set Room ID/Pass', ButtonStyle.Primary), btn('s:home', '← Hub'))])
      );
      return true;
    }

    if (id === 'modal:advance_bracket') {
      if (!await requireAdmin(interaction)) return true;
      const settings = await getGuildSettings(interaction.guildId);
      const topN = intField(interaction.fields.getTextInputValue('top_n'), 'Teams qualifying', 1, 500);
      const nextStageName = interaction.fields.getTextInputValue('next_stage_name').trim();
      const nextTpm = intField(interaction.fields.getTextInputValue('next_teams_per_match'), 'Teams/match', 1, 25);
      const nextMpd = intField(interaction.fields.getTextInputValue('next_matches_per_day'), 'Matches/day', 1, 10);
      if (interaction.fields.getTextInputValue('confirm').trim().toUpperCase() !== 'ADVANCE') {
        throw userError('Type ADVANCE to advance the stage.');
      }
      if (!nextStageName || nextStageName.length > 40) throw userError('Next stage name must be 1-40 chars.');

      const summary = await tx(async c => {
        const tRes = await c.query(`SELECT * FROM tournaments WHERE guild_id = $1 AND status = 'ACTIVE' ORDER BY created_at DESC LIMIT 1 FOR UPDATE`, [interaction.guildId]);
        const tournament = tRes.rows[0];
        if (!tournament) throw userError('No active tournament.');
        const sRes = await c.query(`SELECT * FROM stages WHERE tournament_id = $1 AND status = 'ACTIVE' ORDER BY round_number DESC LIMIT 1 FOR UPDATE`, [tournament.id]);
        const stage = sRes.rows[0];
        if (!stage) throw userError('No active stage.');
        const already = await c.query('SELECT 1 FROM qualifications WHERE stage_id = $1 LIMIT 1', [stage.id]);
        if (already.rows.length) throw userError('Stage already advanced.');
        const rows = await standingsRows(stage.id, tournament.id, c, stage.round_number);
        if (!rows.length) throw userError('No confirmed teams in active stage.');

        const nextStageId = shortId('stg');
        const nextRound = Number(stage.round_number) + 1;
        await c.query(`UPDATE stages SET status = 'COMPLETED' WHERE id = $1`, [stage.id]);
        await c.query(
          `INSERT INTO stages (id, tournament_id, round_number, name, status, teams_per_match, matches_per_day, qualification_rule) VALUES ($1,$2,$3,$4,'ACTIVE',$5,$6,$7::jsonb)`,
          [nextStageId, tournament.id, nextRound, nextStageName, nextTpm, nextMpd, JSON.stringify({ topN })]
        );

        let qualifiedCount = 0;
        let eliminatedCount = 0;
        for (let idx = 0; idx < rows.length; idx += 1) {
          const r = rows[idx];
          const pos = idx + 1;
          const qualStatus = pos <= topN ? 'QUALIFIED' : 'ELIMINATED';
          if (qualStatus === 'QUALIFIED') qualifiedCount += 1;
          else eliminatedCount += 1;
          await c.query(
            `INSERT INTO qualifications (stage_id, team_id, tournament_id, next_stage_id, status, cumulative_points, placement_points, total_kills, best_rank, position)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
            [stage.id, r.id, tournament.id, qualStatus === 'QUALIFIED' ? nextStageId : null, qualStatus, r.cumulative_points, r.placement_points, r.total_kills, r.best_rank, pos]
          );
        }
        await audit({ guildId: interaction.guildId, actorId: interaction.user.id, action: 'BRACKET_ADVANCED', entityType: 'stage', entityId: stage.id, after: { topN, qualifiedCount, eliminatedCount, nextStageId } }, c);
        await enqueue('SYNC_QUALIFICATION_ROLES', { guildId: interaction.guildId, stageId: stage.id }, c);
        return { previousStageId: stage.id, previousStageName: stage.name, nextStageName, nextRound, qualifiedCount, eliminatedCount };
      });

      scheduleOutboxKick();
      if (settings.autoAnnounce && settings.publicChannelId) {
        await postPublicBoard(client, interaction.guildId, 'brackets', summary.previousStageId).catch(() => {});
      }
      await refreshPanels(client, interaction.guildId);
      notifyBroadcastUpdate(interaction.guildId);
      await replyEphemeral(
        interaction,
        noticePayload('Stage Advanced', `Closed **${summary.previousStageName}** · **${summary.qualifiedCount}** Qualified / **${summary.eliminatedCount}** Eliminated · Active: **${summary.nextStageName}** (R${summary.nextRound}).`, 0x23a55a, [row(btn('s:brackets', 'View Brackets', ButtonStyle.Primary), btn('s:home', '← Hub'))])
      );
      return true;
    }

    if (id === 'modal:batch_credentials') {
      if (!await requireStaff(interaction)) return true;
      const scopeRaw = interaction.fields.getTextInputValue('scope').trim().toUpperCase();
      const roomId = interaction.fields.getTextInputValue('room_id').trim();
      const roomPassword = interaction.fields.getTextInputValue('room_password').trim();
      const notesRaw = interaction.fields.getTextInputValue('notes').trim();
      if (!roomId || !roomPassword) throw userError('Room ID and Room Password are required.');

      const result = await tx(async c => {
        const tournament = await requireTournament(interaction.guildId, c);
        const stage = await requireStage(tournament.id, c);
        const encPass = encryptSecret(roomPassword);

        let whereClause = '';
        const params = [stage.id, roomId, encPass];

        if (scopeRaw === 'ALL_UNSET') {
          whereClause = `AND (room_id IS NULL OR room_password IS NULL)`;
        } else if (scopeRaw.startsWith('DAY:')) {
          const d = scopeRaw.slice(4).trim();
          if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) throw userError('Day scope must be DAY:YYYY-MM-DD.');
          params.push(d);
          whereClause = `AND day_date = $${params.length}::date`;
        } else if (scopeRaw.startsWith('LOBBY:')) {
          const l = scopeRaw.slice(6).trim().toUpperCase();
          if (!l || l.length > 8) throw userError('Lobby scope must be LOBBY:<letter>, e.g. LOBBY:A.');
          params.push(l);
          whereClause = `AND UPPER(lobby_name) = $${params.length}`;
        } else {
          throw userError('Scope must be ALL_UNSET, DAY:YYYY-MM-DD, or LOBBY:A.');
        }

        const noteUpdate = notesRaw ? (params.push(notesRaw), `, notes = $${params.length}`) : '';
        const upd = await c.query(
          `UPDATE matches
           SET room_id = $2, room_password = $3${noteUpdate}
           WHERE stage_id = $1 ${whereClause}
           RETURNING id, match_number, lobby_name`,
          params
        );
        if (!upd.rows.length) throw userError(`No matches matched scope "${scopeRaw}".`);

        await audit({
          guildId: interaction.guildId,
          actorId: interaction.user.id,
          action: 'BATCH_LOBBY_CREDENTIALS_SET',
          entityType: 'stage',
          entityId: stage.id,
          after: { scope: scopeRaw, roomId, roomPassword: '[REDACTED]', updatedCount: upd.rows.length }
        }, c);
        return upd.rows;
      });

      await refreshPanels(client, interaction.guildId);
      await replyEphemeral(
        interaction,
        noticePayload('Batch Credentials Saved', `Updated **${result.length}** matches (${scopeRaw}) with Room ID \`${roomId}\`.`, 0x23a55a, [row(btn('s:lobby_credentials', '← Credentials'), btn('s:home', '← Hub'))])
      );
      return true;
    }

    if (id.startsWith('modal:lobby_credentials:')) {
      if (!await requireStaff(interaction)) return true;
      const matchId = id.slice('modal:lobby_credentials:'.length);
      const roomId = interaction.fields.getTextInputValue('room_id').trim();
      const roomPassword = interaction.fields.getTextInputValue('room_password').trim();
      const notes = interaction.fields.getTextInputValue('notes').trim() || null;
      if (!roomId || !roomPassword) throw userError('Room ID and Room Password are required.');

      const match = await tx(async c => {
        const mRes = await c.query('SELECT * FROM matches WHERE id = $1 FOR UPDATE', [matchId]);
        const found = mRes.rows[0];
        if (!found) throw userError('Match not found.');
        await c.query(`UPDATE matches SET room_id = $2, room_password = $3, notes = $4 WHERE id = $1`, [matchId, roomId, encryptSecret(roomPassword), notes]);
        await audit({
          guildId: interaction.guildId,
          actorId: interaction.user.id,
          action: 'MATCH_LOBBY_CREDENTIALS_SET',
          entityType: 'match',
          entityId: matchId,
          after: { roomId, roomPassword: '[REDACTED]', notes }
        }, c);
        return found;
      });

      await refreshPanels(client, interaction.guildId);
      await replyEphemeral(
        interaction,
        noticePayload('Credentials Saved', `M${match.match_number} Lobby ${match.lobby_name} · Room ID \`${roomId}\`.`, 0x23a55a, [row(btn('s:lobby_credentials', '← Credentials'), btn('s:home', '← Hub'))])
      );
      return true;
    }

    if (id.startsWith('modal:upload_results:')) {
      if (!await requireStaff(interaction)) return true;
      const settings = await getGuildSettings(interaction.guildId);
      const matchId = id.slice('modal:upload_results:'.length);
      const csv = interaction.fields.getTextInputValue('csv');
      const proofRaw = interaction.fields.getTextInputValue('proof_url').trim();
      if (proofRaw && !/^https?:\/\/\S+$/i.test(proofRaw)) throw userError('Proof URL must start with http:// or https://.');
      const proofUrl = proofRaw || null;

      const preview = await tx(async c => {
        const mRes = await c.query('SELECT * FROM matches WHERE id = $1 FOR UPDATE', [matchId]);
        const match = mRes.rows[0];
        if (!match) throw userError('Match not found.');
        if (match.status !== 'PUBLISHED') throw userError('Only published matches accept results.');
        const pubRes = await c.query(`SELECT COUNT(*)::int AS cnt FROM results WHERE match_id = $1 AND status = 'PUBLISHED'`, [matchId]);
        if (pubRes.rows[0].cnt > 0) throw userError('Results already published.');

        const assignedRes = await c.query(`SELECT t.id, t.tag FROM match_teams mt JOIN teams t ON t.id = mt.team_id WHERE mt.match_id = $1`, [matchId]);
        const teamByTag = new Map(assignedRes.rows.map(t => [t.tag.toUpperCase(), t.id]));
        const parsedRows = parseResultCsv(csv, teamByTag, settings);

        await c.query('UPDATE matches SET proof_url = $2 WHERE id = $1', [matchId, proofUrl]);
        await c.query(`DELETE FROM results WHERE match_id = $1 AND status = 'DRAFT'`, [matchId]);
        for (const r of parsedRows) {
          await c.query(
            `INSERT INTO results (match_id, team_id, rank, kills, placement_points, kill_points, total_points, status, submitted_by)
             VALUES ($1,$2,$3,$4,$5,$6,$7,'DRAFT',$8)`,
            [matchId, r.teamId, r.rank, r.kills, r.placementPoints, r.killPoints, r.totalPoints, interaction.user.id]
          );
        }
        await audit({ guildId: interaction.guildId, actorId: interaction.user.id, action: 'MATCH_RESULTS_UPLOADED_DRAFT', entityType: 'match', entityId: matchId, after: { rowCount: parsedRows.length } }, c);
        return { match, rows: parsedRows.sort((a, b) => a.rank - b.rank) };
      });

      await refreshPanels(client, interaction.guildId);
      const lines = preview.rows.map(r => `#${r.rank} [${r.tag}] — ${r.kills} kills · **${r.totalPoints} pts**`);
      await replyEphemeral(
        interaction,
        cardPayload({
          title: `Draft Results — M${preview.match.match_number} Lobby ${preview.match.lobby_name}`,
          subtitle: 'Saved as DRAFT. Publish to update Standings & Overlays.',
          accentColor: 0xf0b232,
          blocks: [truncate(lines.join('\n'), 2200)],
          rows: [row(btn('s:publish_results', 'Publish Scores', ButtonStyle.Success), btn('s:home', '← Hub'))]
        })
      );
      return true;
    }

    if (id.startsWith('modal:adjust_points:')) {
      if (!await requireStaff(interaction)) return true;
      const teamId = id.slice('modal:adjust_points:'.length);
      const pts = intField(interaction.fields.getTextInputValue('points'), 'Points adjustment', -500, 500);
      if (pts === 0) throw userError('Adjustment cannot be 0.');
      const reason = interaction.fields.getTextInputValue('reason').trim();
      if (!reason) throw userError('Provide a reason for this point adjustment.');

      const settings = await getGuildSettings(interaction.guildId);
      const saved = await tx(async c => {
        const tournament = await requireTournament(interaction.guildId, c);
        const stage = await requireStage(tournament.id, c);
        const teamRes = await c.query('SELECT * FROM teams WHERE id = $1 AND tournament_id = $2', [teamId, tournament.id]);
        const team = teamRes.rows[0];
        if (!team) throw userError('Team not found in active tournament.');

        const adjId = shortId('adj');
        await c.query(
          `INSERT INTO team_adjustments (id, stage_id, team_id, points, reason, created_by) VALUES ($1,$2,$3,$4,$5,$6)`,
          [adjId, stage.id, team.id, pts, reason, interaction.user.id]
        );
        await audit({
          guildId: interaction.guildId,
          actorId: interaction.user.id,
          action: 'TEAM_POINTS_ADJUSTED',
          entityType: 'team',
          entityId: team.id,
          reason,
          after: { stageId: stage.id, tag: team.tag, points: pts }
        }, c);
        return { team, stage };
      });

      if (settings.autoAnnounce && settings.publicChannelId) {
        await postPublicBoard(client, interaction.guildId, 'standings', saved.stage.id).catch(() => {});
      }
      await refreshPanels(client, interaction.guildId);
      notifyBroadcastUpdate(interaction.guildId);

      const nextCard = await buildAdjustmentsPayload(interaction.guildId);
      nextCard.components[0].addTextDisplayComponents(
        t => t.setContent(`-# Applied **${pts > 0 ? `+${pts}` : pts} pts** to **[${saved.team.tag}]** (${reason}).`)
      );
      await replyEphemeral(interaction, nextCard);
      return true;
    }

    return false;
  }

  return {
    handleButton,
    handleSelect,
    handleModal
  };
}
