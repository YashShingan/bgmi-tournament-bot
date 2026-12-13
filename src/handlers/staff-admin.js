import {
  ButtonStyle,
  ChannelSelectMenuBuilder,
  ChannelType,
  RoleSelectMenuBuilder,
  StringSelectMenuBuilder,
  TextInputStyle
} from 'discord.js';
import { DateTime } from 'luxon';

import { one, q, tx, audit, enqueue } from '../db.js';
import { getGuildSettings, upsertGuildSettings } from '../settings.js';
import { notifyBroadcastUpdate } from '../web/broadcast.js';
import {
  activeStage,
  btn,
  deferEphemeral,
  deferInPlace,
  embed,
  formatWhen,
  intField,
  makeModal,
  parseDateTime,
  parseResultCsv,
  replyEphemeral,
  requireAdmin,
  requireStaff,
  requireStaffPanelOwner,
  requireStage,
  requireTournament,
  row,
  standingsRows,
  text,
  truncate,
  userError
} from '../shared.js';
import {
  buildBracketsOverview,
  buildPublicChampionBoard,
  buildStageCsvAttachments,
  postPublicBoard
} from '../ui/brackets.js';
import {
  buildMemberPanelPayload,
  buildPlayerGuidePayload,
  buildStaffGuidePayload,
  buildStaffPanelPayload,
  refreshPanels
} from '../ui/panels.js';

function isSnowflake(value) {
  return /^\d{17,20}$/.test(String(value || '').trim());
}

function roleLabel(roleId) {
  return roleId ? `<@&${roleId}>` : '_Not set_';
}

function channelLabel(channelId) {
  return channelId ? `<#${channelId}>` : '_Not set_';
}

async function buildSettingsPayload(guildId) {
  const s = await getGuildSettings(guildId);

  const info = embed(
    'Bot Settings (Admin)',
    'Changes take effect immediately and are saved in PostgreSQL (no restart required).',
    0xf0b232
  ).addFields(
    {
      name: 'Channels, Stream & Automation',
      value: [
        `Staff Channel: ${channelLabel(s.staffChannelId)}`,
        `Public Announcements: ${channelLabel(s.publicChannelId)}`,
        `Live Stream URL: ${s.streamUrl || '_Not set_'}`,
        `Auto-Post Boards: **${s.autoAnnounce ? 'ON' : 'OFF'}** • Auto Lobby Threads: **${s.autoThreads ? 'ON' : 'OFF'}**`,
        `2-Person Score Approval: **${s.requireTwoPersonApproval ? 'ON' : 'OFF'}**`
      ].join('\n'),
      inline: false
    },
    {
      name: 'Discord Roles',
      value: [
        `Staff (Mod): ${roleLabel(s.staffRoleId)}`,
        `Verified: ${roleLabel(s.verifiedRoleId)}`,
        `Qualified: ${roleLabel(s.qualifiedRoleId)}`,
        `Eliminated: ${roleLabel(s.eliminatedRoleId)}`,
        `Bracket Viewer: ${roleLabel(s.bracketViewerRoleId)}`
      ].join('\n'),
      inline: false
    },
    {
      name: 'Defaults & Scoring',
      value: [
        `Timezone: \`${s.timezone}\` • Nickname Policy: \`${s.nicknamePolicy}\``,
        `Team Size: **${s.teamSize}** + **${s.maxSubs}** sub(s) • Teams/Match: **${s.teamsPerMatch}** • Matches/Day: **${s.matchesPerDay}**`,
        `Kill Points: **${s.killPointsPerKill}**/kill • Placement: \`${s.placementPoints.join(',')}\``,
        `Map Rotation: \`${s.mapRotation}\``
      ].join('\n'),
      inline: false
    }
  );

  const staffChanSelect = new ChannelSelectMenuBuilder()
    .setCustomId('settings:channel:staff')
    .setPlaceholder('Set Staff Channel (reminders & warnings)')
    .setChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement)
    .setMinValues(1)
    .setMaxValues(1);
  if (isSnowflake(s.staffChannelId)) {
    staffChanSelect.setDefaultChannels([s.staffChannelId]);
  }

  const publicChanSelect = new ChannelSelectMenuBuilder()
    .setCustomId('settings:channel:public')
    .setPlaceholder('Set Public Announcements / Brackets Channel')
    .setChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement)
    .setMinValues(1)
    .setMaxValues(1);
  if (isSnowflake(s.publicChannelId)) {
    publicChanSelect.setDefaultChannels([s.publicChannelId]);
  }

  return {
    embeds: [info],
    components: [
      row(staffChanSelect),
      row(publicChanSelect),
      row(
        btn('settings:roles_page:1', 'Configure Roles', ButtonStyle.Primary),
        btn('settings:rules_modal', 'Edit Rules & Defaults'),
        btn('settings:scoring_modal', 'Edit Scoring & Maps'),
        btn('settings:stream_modal', 'Set Stream URL')
      ),
      row(
        btn('settings:toggle_auto', s.autoAnnounce ? 'Auto-Post: ON' : 'Auto-Post: OFF', s.autoAnnounce ? ButtonStyle.Success : ButtonStyle.Secondary),
        btn('settings:toggle_threads', s.autoThreads ? 'Auto-Threads: ON' : 'Auto-Threads: OFF', s.autoThreads ? ButtonStyle.Success : ButtonStyle.Secondary),
        btn('settings:toggle_two_person', s.requireTwoPersonApproval ? '2-Person Review: ON' : '2-Person Review: OFF', s.requireTwoPersonApproval ? ButtonStyle.Success : ButtonStyle.Secondary),
        btn('settings:obs_info', 'OBS / Stream Links'),
        btn('s:home', '← Hub')
      )
    ]
  };
}

async function buildSettingsRolesPayload(guildId, page = 1) {
  const s = await getGuildSettings(guildId);
  const info = embed(
    `Configure Discord Roles (Page ${page}/2)`,
    [
      `Staff (Mod): ${roleLabel(s.staffRoleId)}`,
      `Verified: ${roleLabel(s.verifiedRoleId)}`,
      `Qualified: ${roleLabel(s.qualifiedRoleId)}`,
      `Eliminated: ${roleLabel(s.eliminatedRoleId)}`,
      `Bracket Viewer: ${roleLabel(s.bracketViewerRoleId)}`
    ].join('\n'),
    0xf0b232
  );

  const makeRoleSelect = (customId, placeholder, currentRoleId) => {
    const menu = new RoleSelectMenuBuilder()
      .setCustomId(customId)
      .setPlaceholder(placeholder)
      .setMinValues(1)
      .setMaxValues(1);
    if (isSnowflake(currentRoleId)) {
      menu.setDefaultRoles([currentRoleId]);
    }
    return menu;
  };

  if (page === 1) {
    return {
      embeds: [info],
      components: [
        row(makeRoleSelect('settings:role:staff', 'Select Staff (Mod) Role', s.staffRoleId)),
        row(makeRoleSelect('settings:role:verified', 'Select Verified Role', s.verifiedRoleId)),
        row(makeRoleSelect('settings:role:qualified', 'Select Qualified Role', s.qualifiedRoleId)),
        row(makeRoleSelect('settings:role:eliminated', 'Select Eliminated Role', s.eliminatedRoleId)),
        row(
          btn('settings:roles_page:2', 'Bracket Viewer Role →', ButtonStyle.Primary),
          btn('settings:back', '← Back to Settings'),
          btn('s:home', '← Hub')
        )
      ]
    };
  }

  return {
    embeds: [info],
    components: [
      row(makeRoleSelect('settings:role:bracket_viewer', 'Select Bracket Viewer Role', s.bracketViewerRoleId)),
      row(
        btn('settings:roles_page:1', '← Roles Page 1'),
        btn('settings:back', '← Back to Settings', ButtonStyle.Primary),
        btn('s:home', '← Hub')
      )
    ]
  };
}

async function buildAdminTeamPayload(teamId) {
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

  const rosterLines = members.length
    ? members.map(m =>
        `• <@${m.discord_user_id}> — \`${m.bgmi_uid || 'NO UID'}\` / \`${m.ign || 'NO IGN'}\` — **${m.verification_status || 'UNVERIFIED'}** (${m.role})`
      )
    : ['No members.'];

  const info = embed(
    `Manage Team — ${team.name} [${team.tag}]`,
    [
      `Status: **${team.status}** • Locked: **${team.roster_locked ? 'YES' : 'NO'}**`,
      `Captain: <@${team.captain_discord_id}> • Team Role: ${team.role_id ? `<@&${team.role_id}>` : '_None_'}`
    ].join('\n'),
    0xf0b232
  ).addFields({
    name: `Members (${members.length})`,
    value: truncate(rosterLines.join('\n'), 1024)
  });

  const actionButtons = [];
  if (team.roster_locked) {
    actionButtons.push(btn(`admin:team_unlock:${team.id}`, 'Unlock Roster', ButtonStyle.Primary));
  } else if (members.length) {
    actionButtons.push(btn(`admin:team_remove_prompt:${team.id}`, 'Remove Member'));
  }
  if (members.length > 1) {
    actionButtons.push(btn(`admin:team_transfer_prompt:${team.id}`, 'Transfer Captain', ButtonStyle.Secondary));
  }
  actionButtons.push(btn(`admin:team_disband_prompt:${team.id}`, 'Disband Team', ButtonStyle.Danger));
  actionButtons.push(btn('s:manage_teams', '← All Teams'));
  actionButtons.push(btn('s:home', '← Hub'));

  return { embeds: [info], components: [row(...actionButtons)] };
}

async function buildAdminMatchPayload(matchId, timezone) {
  const match = await one(
    `SELECT m.*, s.name AS stage_name,
            (SELECT COUNT(*)::int FROM match_teams mt WHERE mt.match_id = m.id) AS team_count,
            (SELECT COUNT(*)::int FROM match_teams mt WHERE mt.match_id = m.id AND mt.check_in_status = 'CHECKED_IN') AS checked_in_count,
            (SELECT COUNT(*)::int FROM results r WHERE r.match_id = m.id AND r.status = 'PUBLISHED') AS pub_results
     FROM matches m
     JOIN stages s ON s.id = m.stage_id
     WHERE m.id = $1`,
    [matchId]
  );
  if (!match) throw userError('That match no longer exists.');

  const slotted = await q(
    `SELECT mt.slot, mt.check_in_status, t.tag
     FROM match_teams mt
     JOIN teams t ON t.id = mt.team_id
     WHERE mt.match_id = $1
     ORDER BY mt.slot`,
    [matchId]
  );

  const checkInList = slotted.length
    ? slotted.map(s => `${s.check_in_status === 'CHECKED_IN' ? '✅' : '⏳'} ${s.slot}. [${s.tag}]`).join(' • ')
    : '_No teams assigned_';

  const info = embed(
    `Edit Match — M${match.match_number} Lobby ${match.lobby_name}`,
    [
      `Stage: **${match.stage_name}** • Status: **${match.status}**`,
      `When: ${formatWhen(match.scheduled_at, timezone)}`,
      `Assigned Teams: **${match.team_count}** • Checked In: **${match.checked_in_count}/${match.team_count}** • Published Results: **${match.pub_results}**`,
      `Room ID: ${match.room_id ? `\`${match.room_id}\`` : '_Not set_'}${match.notes ? ` • ${match.notes}` : ''}`
    ].join('\n'),
    0xf0b232
  ).addFields({
    name: 'Team Check-In Status',
    value: truncate(checkInList, 1024)
  });

  return {
    embeds: [info],
    components: [
      row(
        btn(`admin:match_reschedule:${match.id}`, 'Reschedule', ButtonStyle.Primary),
        btn(`admin:match_ping_unchecked:${match.id}`, 'Ping Unchecked', ButtonStyle.Success),
        btn(`admin:match_swap:${match.id}`, 'Swap Team', ButtonStyle.Secondary, match.pub_results > 0),
        btn(`admin:match_delete_prompt:${match.id}`, 'Delete', ButtonStyle.Danger, match.pub_results > 0),
        btn('s:edit_matches', '← Matches')
      ),
      row(btn('s:home', '← Hub'))
    ]
  };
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
     FROM teams t
     LEFT JOIN team_members tm ON tm.team_id = t.id
     WHERE t.tournament_id = $1
     GROUP BY t.id
     ORDER BY t.roster_locked DESC, t.created_at DESC
     LIMIT $2 OFFSET $3`,
    [tournament.id, pageSize, safePage * pageSize]
  );

  const components = [];
  if (teams.length) {
    components.push(
      row(
        new StringSelectMenuBuilder()
          .setCustomId('admin:team_select')
          .setPlaceholder(`Choose a team (Page ${safePage + 1}/${totalPages})`)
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

  const navBtns = [
    btn('admin:team_search_modal', 'Find Team by Tag', ButtonStyle.Primary),
    btn('admin:verify_override_modal', 'Override Verification')
  ];
  if (totalPages > 1) {
    navBtns.push(
      btn(`admin:teams_page:${safePage - 1}`, '← Prev', ButtonStyle.Secondary, safePage <= 0),
      btn(`admin:teams_page:${safePage + 1}`, 'Next →', ButtonStyle.Secondary, safePage >= totalPages - 1)
    );
  }
  navBtns.push(btn('s:home', '← Hub'));
  components.push(row(...navBtns));

  return {
    embeds: [
      embed(
        `Team & Roster Manager — ${tournament.name}`,
        total
          ? `Showing page **${safePage + 1}/${totalPages}** (**${total}** total teams). Pick one below or search by tag.`
          : 'No teams registered yet. You can still override a player verification below.',
        0xf0b232
      )
    ],
    components
  };
}

async function buildAdminMatchesPagePayload(guildId, page = 0) {
  const settings = await getGuildSettings(guildId);
  const tournament = await requireTournament(guildId);
  const stage = await requireStage(tournament.id);
  const pageSize = 25;

  const countRow = await one('SELECT COUNT(*)::int AS cnt FROM matches WHERE stage_id = $1', [stage.id]);
  const total = countRow?.cnt || 0;
  if (!total) {
    return { content: 'No matches created in the active stage yet.', embeds: [], components: [row(btn('s:home', '← Hub'))] };
  }

  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  const safePage = Math.max(0, Math.min(totalPages - 1, page));
  const matches = await q(
    `SELECT * FROM matches
     WHERE stage_id = $1
     ORDER BY day_date, match_number, lobby_name
     LIMIT $2 OFFSET $3`,
    [stage.id, pageSize, safePage * pageSize]
  );

  const components = [
    row(
      new StringSelectMenuBuilder()
        .setCustomId('admin:match_select')
        .setPlaceholder(`Choose a match (Page ${safePage + 1}/${totalPages})`)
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
    components.push(
      row(
        btn(`admin:matches_page:${safePage - 1}`, '← Prev', ButtonStyle.Secondary, safePage <= 0),
        btn(`admin:matches_page:${safePage + 1}`, 'Next →', ButtonStyle.Secondary, safePage >= totalPages - 1),
        btn('s:home', '← Hub')
      )
    );
  } else {
    components.push(row(btn('s:home', '← Hub')));
  }

  return {
    embeds: [
      embed(
        `Edit Matches — ${stage.name}`,
        `Page **${safePage + 1}/${totalPages}** (**${total}** matches). Select a match to reschedule, delete, or check team check-ins.`,
        0xf0b232
      )
    ],
    components
  };
}

/**
 * Handle buttons belonging to new Staff/Admin management & guide flows.
 * Returns true if handled.
 */
export async function handleStaffAdminButton(interaction, client, customIdOverride = null) {
  const id = customIdOverride || interaction.customId;

  const isPublicMemberHelp = id === 'm:guide';
  if (!isPublicMemberHelp) {
    const handledOrPrefixed = [
      'settings:',
      's:',
      'panel:post:',
      'brackets:',
      'admin:',
      'public:post:'
    ];
    if (handledOrPrefixed.some(p => id === p || id.startsWith(p))) {
      if (!await requireStaffPanelOwner(interaction)) return true;
    }
  }

  /* Modals that must NOT defer first */
  if (id === 'settings:rules_modal') {
    if (!await requireAdmin(interaction)) return true;
    const s = await getGuildSettings(interaction.guildId);
    const modal = makeModal('modal:settings_rules', 'Edit Rules & Defaults', [
      row(text('timezone', 'Timezone (IANA)', TextInputStyle.Short, { value: s.timezone, maxLength: 50 })),
      row(text('team_size', 'Players per team (1-8)', TextInputStyle.Short, { value: s.teamSize, maxLength: 2 })),
      row(text('max_subs', 'Max substitutes (0-4)', TextInputStyle.Short, { value: s.maxSubs, maxLength: 2 })),
      row(text('lobby_defaults', 'Teams/match,Matches/day (e.g. 20,3)', TextInputStyle.Short, {
        value: `${s.teamsPerMatch},${s.matchesPerDay}`,
        maxLength: 10
      })),
      row(text('nickname_policy', 'Nickname policy (TAG_IGN or IGN)', TextInputStyle.Short, {
        value: s.nicknamePolicy,
        maxLength: 10
      }))
    ]);
    await interaction.showModal(modal);
    return true;
  }

  if (id === 'settings:scoring_modal') {
    if (!await requireAdmin(interaction)) return true;
    const s = await getGuildSettings(interaction.guildId);
    const modal = makeModal('modal:settings_scoring', 'Edit Scoring & Maps', [
      row(text('kill_points', 'Points per kill', TextInputStyle.Short, {
        value: s.killPointsPerKill,
        maxLength: 3
      })),
      row(text('placement_points', 'Placement points CSV (Rank 1..20)', TextInputStyle.Paragraph, {
        value: s.placementPoints.join(','),
        maxLength: 250
      })),
      row(text('map_rotation', 'Map rotation CSV (M1, M2, M3...)', TextInputStyle.Short, {
        value: s.mapRotation,
        maxLength: 150
      }))
    ]);
    await interaction.showModal(modal);
    return true;
  }

  if (id === 'settings:stream_modal') {
    if (!await requireAdmin(interaction)) return true;
    const s = await getGuildSettings(interaction.guildId);
    const modal = makeModal('modal:settings_stream', 'Set Live Stream URL', [
      row(text('stream_url', 'YouTube / Twitch URL (blank to clear)', TextInputStyle.Short, {
        required: false,
        value: s.streamUrl,
        placeholder: 'https://youtube.com/live/...',
        maxLength: 300
      }))
    ]);
    await interaction.showModal(modal);
    return true;
  }

  if (id === 's:finish_tournament') {
    if (!await requireAdmin(interaction)) return true;
    const tournament = await requireTournament(interaction.guildId);
    const modal = makeModal('modal:finish_tournament', 'Finish Tournament & Crown Winner', [
      row(text('confirm', `Type FINISH to close ${truncate(tournament.name, 20)}`, TextInputStyle.Short, {
        maxLength: 10,
        placeholder: 'FINISH'
      }))
    ]);
    await interaction.showModal(modal);
    return true;
  }

  if (id === 'admin:team_search_modal') {
    if (!await requireAdmin(interaction)) return true;
    const modal = makeModal('modal:admin_team_search', 'Find Team by Tag', [
      row(text('tag', 'Team tag', TextInputStyle.Short, { maxLength: 8, placeholder: 'ABCD' }))
    ]);
    await interaction.showModal(modal);
    return true;
  }

  if (id === 'admin:verify_override_modal') {
    if (!await requireAdmin(interaction)) return true;
    const modal = makeModal('modal:admin_verify_override', 'Override Player Verification', [
      row(text('user_id', 'Discord User ID (digits)', TextInputStyle.Short, { maxLength: 25 })),
      row(text('status', 'Status: VERIFIED, REJECTED, or PENDING', TextInputStyle.Short, {
        value: 'VERIFIED',
        maxLength: 12
      }))
    ]);
    await interaction.showModal(modal);
    return true;
  }

  if (id.startsWith('admin:match_reschedule:')) {
    if (!await requireAdmin(interaction)) return true;
    const matchId = id.slice('admin:match_reschedule:'.length);
    const match = await one('SELECT * FROM matches WHERE id = $1', [matchId]);
    if (!match) throw userError('That match no longer exists.');
    const settings = await getGuildSettings(interaction.guildId);
    const dt = DateTime.fromJSDate(new Date(match.scheduled_at), { zone: 'utc' }).setZone(settings.timezone);
    const modal = makeModal(`modal:match_reschedule:${matchId}`, 'Reschedule Match', [
      row(text('day_date', 'Date YYYY-MM-DD', TextInputStyle.Short, { value: dt.toISODate(), maxLength: 10 })),
      row(text('start_time', 'Time HH:mm (24h)', TextInputStyle.Short, { value: dt.toFormat('HH:mm'), maxLength: 5 }))
    ]);
    await interaction.showModal(modal);
    return true;
  }

  const handledButtons = [
    'm:guide',
    's:guide',
    's:refresh',
    's:brackets',
    's:settings',
    'settings:back',
    'settings:toggle_auto',
    'settings:toggle_threads',
    'settings:toggle_two_person',
    'settings:obs_info',
    's:manage_teams',
    's:edit_matches',
    's:amend_results',
    's:post_public'
  ];
  const handledPrefixes = [
    's:guide_page:',
    'panel:post:',
    'settings:roles_page:',
    'brackets:post_public:',
    'brackets:export_csv:',
    'brackets:refresh_staff:',
    'brackets:page:',
    'admin:teams_page:',
    'admin:matches_page:',
    'admin:team_unlock:',
    'admin:team_remove_prompt:',
    'admin:team_transfer_prompt:',
    'admin:team_disband_prompt:',
    'admin:team_disband_confirm:',
    'admin:match_ping_unchecked:',
    'admin:match_swap:',
    'admin:match_delete_prompt:',
    'admin:match_delete_confirm:',
    'public:post:'
  ];

  if (!handledButtons.includes(id) && !handledPrefixes.some(p => id.startsWith(p))) {
    return false;
  }

  /* Buttons clicked INSIDE an ephemeral window update in-place; buttons on public panels open a new ephemeral reply. */
  const inPlaceButtons = [
    'settings:back',
    'settings:toggle_auto',
    'settings:toggle_threads',
    'settings:toggle_two_person'
  ];
  const inPlacePrefixes = [
    's:guide_page:',
    'panel:post:',
    'settings:roles_page:',
    'brackets:refresh_staff:',
    'brackets:page:',
    'admin:teams_page:',
    'admin:matches_page:',
    'admin:team_unlock:',
    'admin:team_remove_prompt:',
    'admin:team_transfer_prompt:',
    'admin:team_disband_prompt:',
    'admin:team_disband_confirm:',
    'admin:match_swap:',
    'admin:match_delete_prompt:',
    'admin:match_delete_confirm:'
  ];
  const shouldUpdateInPlace = id !== 'm:guide';

  if (shouldUpdateInPlace) {
    await deferInPlace(interaction);
  } else {
    await deferEphemeral(interaction);
  }

  if (id === 'm:guide') {
    await replyEphemeral(interaction, buildPlayerGuidePayload());
    return true;
  }

  if (id === 's:guide') {
    if (!await requireStaff(interaction)) return true;
    await replyEphemeral(interaction, buildStaffGuidePayload(1));
    return true;
  }

  if (id.startsWith('s:guide_page:')) {
    if (!await requireStaff(interaction)) return true;
    const page = Number(id.slice('s:guide_page:'.length)) || 1;
    await replyEphemeral(interaction, buildStaffGuidePayload(page));
    return true;
  }

  if (id.startsWith('panel:post:')) {
    if (!await requireAdmin(interaction)) return true;
    const mode = id.slice('panel:post:'.length);
    const settings = await getGuildSettings(interaction.guildId);
    const patch = {};

    if (mode === 'member' || mode === 'both') {
      const mMsg = await interaction.channel.send(await buildMemberPanelPayload(interaction.guildId));
      patch.panelMemberChannelId = mMsg.channelId;
      patch.panelMemberMessageId = mMsg.id;
    }

    if (mode === 'staff' || mode === 'both') {
      const targetChannel = (mode === 'both' && settings.staffChannelId)
        ? await client.channels.fetch(settings.staffChannelId).catch(() => interaction.channel)
        : interaction.channel;
      const safeChannel = targetChannel?.isTextBased() ? targetChannel : interaction.channel;
      const sMsg = await safeChannel.send(await buildStaffPanelPayload(interaction.guildId, interaction.user.id));
      patch.panelStaffChannelId = sMsg.channelId;
      patch.panelStaffMessageId = sMsg.id;
      patch.panelStaffOwnerId = interaction.user.id;
    }

    await upsertGuildSettings(interaction.guildId, patch, interaction.user.id, false);
    await replyEphemeral(interaction, {
      embeds: [
        embed(
          'Panel Posted',
          mode === 'member'
            ? `✅ Posted **BGMI Tournament Hub (Players)** in <#${patch.panelMemberChannelId}>.`
            : mode === 'staff'
              ? `✅ Posted **BGMI Staff Control Center** in <#${patch.panelStaffChannelId}>.`
              : `✅ Posted Member Panel in <#${patch.panelMemberChannelId}> and Staff Panel in <#${patch.panelStaffChannelId}>.`,
          0x23a55a
        )
      ],
      components: []
    });
    return true;
  }

  if (id === 's:refresh') {
    if (!await requireStaff(interaction)) return true;
    await refreshPanels(client, interaction.guildId, { skipStaffPanel: true });
    await replyEphemeral(interaction, await buildStaffPanelPayload(interaction.guildId));
    return true;
  }

  if (id === 's:brackets') {
    if (!await requireStaff(interaction)) return true;
    const payload = await buildBracketsOverview(interaction.guildId, interaction.user.id, { staffView: true });
    await replyEphemeral(interaction, payload);
    return true;
  }

  if (id.startsWith('brackets:refresh_staff:')) {
    if (!await requireStaff(interaction)) return true;
    const stageId = id.slice('brackets:refresh_staff:'.length);
    const payload = await buildBracketsOverview(interaction.guildId, interaction.user.id, { stageId, staffView: true });
    await replyEphemeral(interaction, payload);
    return true;
  }

  if (id.startsWith('brackets:page:')) {
    const [, , mode, stageId, pageRaw] = id.split(':');
    const staffView = mode === 'staff';
    if (staffView && !await requireStaff(interaction)) return true;
    const payload = await buildBracketsOverview(interaction.guildId, interaction.user.id, {
      stageId,
      staffView,
      page: Number(pageRaw) || 0
    });
    await replyEphemeral(interaction, payload);
    return true;
  }

  if (id.startsWith('brackets:export_csv:')) {
    if (!await requireStaff(interaction)) return true;
    const stageId = id.slice('brackets:export_csv:'.length);
    const files = await buildStageCsvAttachments(interaction.guildId, stageId);
    if (!files.length) {
      await replyEphemeral(interaction, {
        content: 'No stage data available to export.',
        components: [row(btn(`brackets:refresh_staff:${stageId}`, '← Brackets'), btn('s:home', '← Hub'))]
      });
      return true;
    }
    await replyEphemeral(interaction, {
      content: '📎 Exported stage lobbies & standings CSV files:',
      files,
      components: [row(btn(`brackets:refresh_staff:${stageId}`, '← Brackets'), btn('s:home', '← Hub'))]
    });
    return true;
  }

  if (id.startsWith('brackets:post_public:')) {
    if (!await requireStaff(interaction)) return true;
    const stageId = id.slice('brackets:post_public:'.length);
    const result = await postPublicBoard(client, interaction.guildId, 'brackets', stageId);
    await replyEphemeral(interaction, {
      content: result.sent
        ? `✅ Posted Brackets board to <#${result.channelId}>.`
        : `⚠️ ${result.reason}`
    });
    return true;
  }

  if (id === 's:settings' || id === 'settings:back') {
    if (!await requireAdmin(interaction)) return true;
    await replyEphemeral(interaction, await buildSettingsPayload(interaction.guildId));
    return true;
  }

  if (id.startsWith('settings:roles_page:')) {
    if (!await requireAdmin(interaction)) return true;
    const page = Number(id.slice('settings:roles_page:'.length)) === 2 ? 2 : 1;
    await replyEphemeral(interaction, await buildSettingsRolesPayload(interaction.guildId, page));
    return true;
  }

  if (id === 'settings:toggle_auto') {
    if (!await requireAdmin(interaction)) return true;
    const current = await getGuildSettings(interaction.guildId);
    await upsertGuildSettings(interaction.guildId, { autoAnnounce: !current.autoAnnounce }, interaction.user.id);
    await refreshPanels(client, interaction.guildId);
    await replyEphemeral(interaction, await buildSettingsPayload(interaction.guildId));
    return true;
  }

  if (id === 'settings:toggle_threads') {
    if (!await requireAdmin(interaction)) return true;
    const current = await getGuildSettings(interaction.guildId);
    await upsertGuildSettings(interaction.guildId, { autoThreads: !current.autoThreads }, interaction.user.id);
    await replyEphemeral(interaction, await buildSettingsPayload(interaction.guildId));
    return true;
  }

  if (id === 'settings:toggle_two_person') {
    if (!await requireAdmin(interaction)) return true;
    const current = await getGuildSettings(interaction.guildId);
    await upsertGuildSettings(interaction.guildId, { requireTwoPersonApproval: !current.requireTwoPersonApproval }, interaction.user.id);
    await replyEphemeral(interaction, await buildSettingsPayload(interaction.guildId));
    return true;
  }

  if (id === 'settings:obs_info') {
    if (!await requireAdmin(interaction)) return true;
    const settings = await getGuildSettings(interaction.guildId);
    const port = process.env.PORT || 3000;
    const base = (process.env.PUBLIC_URL || `http://localhost:${port}`).replace(/\/+$/, '');
    await replyEphemeral(interaction, {
      embeds: [
        embed(
          'OBS Studio & Live Stream URLs',
          [
            `Add these URLs as **Browser Sources** in OBS Studio (e.g. \`1920x1080\`):`,
            `• **OBS Broadcast Studio Room (Scene Builder):** \`${base}/studio\``,
            `• **Visual Bracket Tree Overlay:** \`${base}/overlay?mode=bracket\``,
            `• **Visual Bracket Progression Diagram:** \`${base}/brackets\``,
            `• **Auto-Rotating Broadcast HUD (All-in-One):** \`${base}/overlay?mode=hud&cycle=12\``,
            `• **Latest Match WWCD Recap:** \`${base}/overlay?mode=match_result\``,
            `• **Live Standings Overlay (Transparent):** \`${base}/overlay?mode=leaderboard&limit=16\``,
            `• **OBS Top 3 Podium Overlay (Transparent):** \`${base}/overlay?mode=podium\``,
            `• **Top Fraggers Overlay (Transparent):** \`${base}/overlay?mode=fraggers&limit=10\``,
            `• **Bottom Ticker Overlay (Transparent):** \`${base}/overlay?mode=ticker\``,
            `• **Lobby Slot & Check-In Overlay:** \`${base}/overlay?mode=lobby&match=1\``,
            `• **Parameters:** append \`&lobby=B\`, \`&cutline=12\`, \`&accent=ff4655\`, or \`&stageId=...\``,
            `• **Caster Prep Sheet (Timers & Check-Ins):** \`${base}/casters\``,
            `• **Full Public Spectator Portal:** \`${base}/standings\``,
            `• **Sanitized Live JSON API:** \`${base}/api/live\``,
            settings.streamUrl ? `\nConfigured Watch Link: ${settings.streamUrl}` : ''
          ].join('\n'),
          0x5865f2
        )
      ],
      components: [
        row(
          btn('settings:back', '← Back to Settings', ButtonStyle.Primary),
          btn('s:home', '← Hub')
        )
      ]
    });
    return true;
  }

  if (id === 's:post_public') {
    if (!await requireStaff(interaction)) return true;
    const settings = await getGuildSettings(interaction.guildId);
    const info = embed(
      'Post Public Board',
      settings.publicChannelId
        ? `Configured Public Channel: <#${settings.publicChannelId}>\nChoose a board to post there (or post directly into this channel):`
        : 'No Public Channel is configured in **Bot Settings** yet. You can still post directly into this channel:'
    );

    const rows = [];
    if (settings.publicChannelId) {
      rows.push(
        row(
          btn('public:post:schedule:configured', 'Post Schedule (Public Ch)', ButtonStyle.Primary),
          btn('public:post:standings:configured', 'Post Standings (Public Ch)', ButtonStyle.Primary),
          btn('public:post:brackets:configured', 'Post Brackets (Public Ch)', ButtonStyle.Success)
        )
      );
    }
    rows.push(
      row(
        btn('public:post:schedule:here', 'Post Schedule Here'),
        btn('public:post:standings:here', 'Post Standings Here'),
        btn('public:post:brackets:here', 'Post Brackets Here'),
        btn('s:home', '← Hub')
      )
    );

    await replyEphemeral(interaction, { embeds: [info], components: rows });
    return true;
  }

  if (id.startsWith('public:post:')) {
    if (!await requireStaff(interaction)) return true;
    const [, , kind, target] = id.split(':');
    const overrideChannelId = target === 'here' ? interaction.channelId : null;
    const result = await postPublicBoard(client, interaction.guildId, kind, null, overrideChannelId);
    await replyEphemeral(interaction, {
      content: result.sent
        ? `✅ Posted **${kind}** board to <#${result.channelId}>.`
        : `⚠️ ${result.reason}`,
      components: [row(btn('s:post_public', '← Post Board'), btn('s:home', '← Hub'))]
    });
    return true;
  }

  if (id === 's:manage_teams' || id.startsWith('admin:teams_page:')) {
    if (!await requireAdmin(interaction)) return true;
    const page = id.startsWith('admin:teams_page:') ? Number(id.slice('admin:teams_page:'.length)) || 0 : 0;
    await replyEphemeral(interaction, await buildAdminTeamsPagePayload(interaction.guildId, page));
    return true;
  }

  if (id.startsWith('admin:team_unlock:')) {
    if (!await requireAdmin(interaction)) return true;
    const teamId = id.slice('admin:team_unlock:'.length);
    await tx(async c => {
      const teamRes = await c.query('SELECT * FROM teams WHERE id = $1 FOR UPDATE', [teamId]);
      const team = teamRes.rows[0];
      if (!team) throw userError('That team no longer exists.');
      if (!team.roster_locked) throw userError('This team is already unlocked.');

      await c.query(
        `UPDATE teams
         SET roster_locked = FALSE, status = 'DRAFT', locked_at = NULL, locked_by = NULL
         WHERE id = $1`,
        [teamId]
      );
      await c.query('DELETE FROM roster_snapshots WHERE team_id = $1', [teamId]);
      await audit(
        {
          guildId: interaction.guildId,
          actorId: interaction.user.id,
          action: 'TEAM_UNLOCKED',
          entityType: 'team',
          entityId: teamId,
          before: { rosterLocked: true, status: team.status },
          after: { rosterLocked: false, status: 'DRAFT' }
        },
        c
      );
    });
    await refreshPanels(client, interaction.guildId, { skipStaffPanel: true });
    await replyEphemeral(interaction, await buildAdminTeamPayload(teamId));
    return true;
  }

  if (id.startsWith('admin:team_remove_prompt:')) {
    if (!await requireAdmin(interaction)) return true;
    const teamId = id.slice('admin:team_remove_prompt:'.length);
    const team = await one('SELECT * FROM teams WHERE id = $1', [teamId]);
    if (!team) throw userError('Team not found.');
    if (team.roster_locked) throw userError('Unlock the roster first before removing a member.');

    const members = await q(
      `SELECT tm.discord_user_id, tm.role, p.ign
       FROM team_members tm
       LEFT JOIN players p ON p.guild_id = $2 AND p.discord_user_id = tm.discord_user_id
       WHERE tm.team_id = $1 AND tm.discord_user_id <> $3`,
      [teamId, team.guild_id, team.captain_discord_id]
    );
    if (!members.length) throw userError('Only the captain is on this team (disband the team instead).');

    await replyEphemeral(interaction, {
      content: `Select a member to remove from **[${team.tag}] ${team.name}**:`,
      components: [
        row(
          new StringSelectMenuBuilder()
            .setCustomId(`admin:team_remove_select:${teamId}`)
            .setPlaceholder('Choose member to remove')
            .setMinValues(1)
            .setMaxValues(1)
            .addOptions(
              members.map(m => ({
                label: truncate(m.ign ? `${m.ign} (${m.role})` : `User ${m.discord_user_id}`, 100),
                value: m.discord_user_id,
                description: `Discord ID ${m.discord_user_id}`
              }))
            )
        )
      ]
    });
    return true;
  }

  if (id.startsWith('admin:team_transfer_prompt:')) {
    if (!await requireAdmin(interaction)) return true;
    const teamId = id.slice('admin:team_transfer_prompt:'.length);
    const team = await one('SELECT * FROM teams WHERE id = $1', [teamId]);
    if (!team) throw userError('Team not found.');

    const candidates = await q(
      `SELECT tm.discord_user_id, tm.role, p.ign
       FROM team_members tm
       LEFT JOIN players p ON p.guild_id = $2 AND p.discord_user_id = tm.discord_user_id
       WHERE tm.team_id = $1 AND tm.discord_user_id <> $3
       ORDER BY tm.joined_at`,
      [teamId, team.guild_id, team.captain_discord_id]
    );
    if (!candidates.length) {
      throw userError('No other roster member available to promote as captain.');
    }

    await replyEphemeral(interaction, {
      content: `Select the **new Captain** for **[${team.tag}] ${team.name}** (current captain becomes PLAYER):`,
      embeds: [],
      components: [
        row(
          new StringSelectMenuBuilder()
            .setCustomId(`admin:team_transfer_select:${teamId}`)
            .setPlaceholder('Choose new captain')
            .setMinValues(1)
            .setMaxValues(1)
            .addOptions(
              candidates.map(m => ({
                label: truncate(m.ign ? `${m.ign} (${m.role})` : `User ${m.discord_user_id}`, 100),
                value: m.discord_user_id,
                description: `Discord ID ${m.discord_user_id}`
              }))
            )
        ),
        row(btn('s:manage_teams', '← All Teams'))
      ]
    });
    return true;
  }

  if (id.startsWith('admin:team_disband_prompt:')) {
    if (!await requireAdmin(interaction)) return true;
    const teamId = id.slice('admin:team_disband_prompt:'.length);
    const team = await one('SELECT * FROM teams WHERE id = $1', [teamId]);
    if (!team) throw userError('Team not found.');

    await replyEphemeral(interaction, {
      embeds: [
        embed(
          'Confirm Disband Team',
          `This permanently deletes **[${team.tag}] ${team.name}**, removes all roster entries, and deletes its Discord team role if present.`,
          0xf23f43
        )
      ],
      components: [
        row(
          btn(`admin:team_disband_confirm:${teamId}`, 'Confirm Disband', ButtonStyle.Danger),
          btn('s:manage_teams', 'Cancel')
        )
      ]
    });
    return true;
  }

  if (id.startsWith('admin:team_disband_confirm:')) {
    if (!await requireAdmin(interaction)) return true;
    const teamId = id.slice('admin:team_disband_confirm:'.length);
    const deletedTeam = await tx(async c => {
      const teamRes = await c.query('SELECT * FROM teams WHERE id = $1 FOR UPDATE', [teamId]);
      const team = teamRes.rows[0];
      if (!team) throw userError('Team already deleted.');

      await c.query('DELETE FROM teams WHERE id = $1', [teamId]);
      await audit(
        {
          guildId: interaction.guildId,
          actorId: interaction.user.id,
          action: 'TEAM_DISBANDED',
          entityType: 'team',
          entityId: teamId,
          before: { tag: team.tag, name: team.name, captain: team.captain_discord_id }
        },
        c
      );
      return team;
    });

    if (deletedTeam.role_id && interaction.guild) {
      await interaction.guild.roles.delete(deletedTeam.role_id, 'Team disbanded by admin').catch(() => {});
    }

    await refreshPanels(client, interaction.guildId, { skipStaffPanel: true });
    await replyEphemeral(interaction, {
      content: `✅ Disbanded team **[${deletedTeam.tag}] ${deletedTeam.name}**.`,
      components: [row(btn('s:manage_teams', '← All Teams'), btn('s:home', '← Hub'))]
    });
    return true;
  }

  if (id === 's:edit_matches' || id.startsWith('admin:matches_page:')) {
    if (!await requireAdmin(interaction)) return true;
    const page = id.startsWith('admin:matches_page:') ? Number(id.slice('admin:matches_page:'.length)) || 0 : 0;
    await replyEphemeral(interaction, await buildAdminMatchesPagePayload(interaction.guildId, page));
    return true;
  }

  if (id.startsWith('admin:match_ping_unchecked:')) {
    if (!await requireAdmin(interaction)) return true;
    const matchId = id.slice('admin:match_ping_unchecked:'.length);
    const settings = await getGuildSettings(interaction.guildId);
    const match = await one('SELECT * FROM matches WHERE id = $1', [matchId]);
    if (!match) throw userError('Match not found.');

    const missing = await q(
      `SELECT t.tag, t.name, t.role_id, mt.slot
       FROM match_teams mt
       JOIN teams t ON t.id = mt.team_id
       WHERE mt.match_id = $1 AND mt.check_in_status <> 'CHECKED_IN'
       ORDER BY mt.slot`,
      [matchId]
    );

    if (!missing.length) {
      await replyEphemeral(interaction, {
        content: '✅ All slotted teams have already checked in!',
        components: [row(btn('s:edit_matches', '← Matches'), btn('s:home', '← Hub'))]
      });
      return true;
    }

    const targetChannelId = match.thread_id || settings.publicChannelId || interaction.channelId;
    const targetChannel = await client.channels.fetch(targetChannelId).catch(() => null);
    if (!targetChannel?.isTextBased()) {
      throw userError('Target channel/thread is unavailable to send check-in ping.');
    }

    const roleIds = missing.map(m => m.role_id).filter(Boolean);
    const mentions = missing.map(m => (m.role_id ? `<@&${m.role_id}>` : `[${m.tag}]`)).join(' ');

    await targetChannel.send({
      content: `⏰ **Check-In Reminder — M${match.match_number} Lobby ${match.lobby_name}**\nMissing check-in (${missing.length} teams): ${mentions}\nCaptains/players: open **My Schedule** -> select this match -> tap **Check In Ready**.`,
      allowedMentions: { roles: roleIds }
    });

    await replyEphemeral(interaction, {
      content: `📣 Pinged **${missing.length}** unchecked team(s) in <#${targetChannel.id}>.`,
      components: [row(btn('s:edit_matches', '← Matches'), btn('s:home', '← Hub'))]
    });
    return true;
  }

  if (id.startsWith('admin:match_swap:')) {
    if (!await requireAdmin(interaction)) return true;
    const matchId = id.slice('admin:match_swap:'.length);
    const slotted = await q(
      `SELECT mt.slot, t.id, t.tag, t.name, mt.check_in_status
       FROM match_teams mt
       JOIN teams t ON t.id = mt.team_id
       WHERE mt.match_id = $1
       ORDER BY mt.slot`,
      [matchId]
    );
    if (!slotted.length) throw userError('No teams assigned to this match.');

    await replyEphemeral(interaction, {
      embeds: [embed('Swap Team (Step 1/2)', 'Select the **no-show / outgoing** team to replace:', 0xf0b232)],
      components: [
        row(
          new StringSelectMenuBuilder()
            .setCustomId(`admin:swap_remove_select:${matchId}`)
            .setPlaceholder('Choose team to replace')
            .setMinValues(1)
            .setMaxValues(1)
            .addOptions(
              slotted.slice(0, 25).map(t => ({
                label: truncate(`Slot ${t.slot}: [${t.tag}] ${t.name}`, 100),
                value: t.id,
                description: `Check-in: ${t.check_in_status}`
              }))
            )
        ),
        row(btn('s:edit_matches', 'Cancel'))
      ]
    });
    return true;
  }

  if (id.startsWith('admin:match_delete_prompt:')) {
    if (!await requireAdmin(interaction)) return true;
    const matchId = id.slice('admin:match_delete_prompt:'.length);
    const match = await one('SELECT * FROM matches WHERE id = $1', [matchId]);
    if (!match) throw userError('Match not found.');

    await replyEphemeral(interaction, {
      embeds: [
        embed(
          'Confirm Delete Match',
          `Delete **M${match.match_number} Lobby ${match.lobby_name}** (${match.status})? This cannot be undone.`,
          0xf23f43
        )
      ],
      components: [
        row(
          btn(`admin:match_delete_confirm:${matchId}`, 'Confirm Delete', ButtonStyle.Danger),
          btn('s:edit_matches', 'Cancel')
        )
      ]
    });
    return true;
  }

  if (id.startsWith('admin:match_delete_confirm:')) {
    if (!await requireAdmin(interaction)) return true;
    const matchId = id.slice('admin:match_delete_confirm:'.length);
    const deleted = await tx(async c => {
      const matchRes = await c.query('SELECT * FROM matches WHERE id = $1 FOR UPDATE', [matchId]);
      const match = matchRes.rows[0];
      if (!match) throw userError('Match already deleted.');

      const pubRes = await c.query(
        `SELECT COUNT(*)::int AS cnt FROM results WHERE match_id = $1 AND status = 'PUBLISHED'`,
        [matchId]
      );
      if (pubRes.rows[0].cnt > 0) {
        throw userError('Cannot delete a match that already has published results.');
      }

      await c.query('DELETE FROM matches WHERE id = $1', [matchId]);
      await audit(
        {
          guildId: interaction.guildId,
          actorId: interaction.user.id,
          action: 'MATCH_DELETED',
          entityType: 'match',
          entityId: matchId,
          before: { matchNumber: match.match_number, lobbyName: match.lobby_name, status: match.status }
        },
        c
      );
      return match;
    });

    await refreshPanels(client, interaction.guildId, { skipStaffPanel: true });
    await replyEphemeral(interaction, {
      content: `✅ Deleted match **M${deleted.match_number} • Lobby ${deleted.lobby_name}**.`,
      components: [row(btn('s:edit_matches', '← Matches'), btn('s:home', '← Hub'))]
    });
    return true;
  }

  if (id === 's:amend_results') {
    if (!await requireAdmin(interaction)) return true;
    const settings = await getGuildSettings(interaction.guildId);
    const tournament = await requireTournament(interaction.guildId);
    const stage = await requireStage(tournament.id);

    const matches = await q(
      `SELECT DISTINCT m.*
       FROM results r
       JOIN matches m ON m.id = r.match_id
       WHERE m.stage_id = $1 AND r.status = 'PUBLISHED'
       ORDER BY m.scheduled_at
       LIMIT 25`,
      [stage.id]
    );

    if (!matches.length) {
      await replyEphemeral(interaction, {
        content: 'No published results found in the active stage yet.',
        components: [row(btn('s:phase:scores', '← Scores Drawer'), btn('s:home', '← Hub'))]
      });
      return true;
    }

    await replyEphemeral(interaction, {
      embeds: [
        embed(
          'Amend Published Results (Admin)',
          'Choose a match to replace its published scores (logged to Audit Log).',
          0xf23f43
        )
      ],
      components: [
        row(
          new StringSelectMenuBuilder()
            .setCustomId('admin:amend_result_select')
            .setPlaceholder('Choose a published match to amend')
            .setMinValues(1)
            .setMaxValues(1)
            .addOptions(
              matches.map(m => ({
                label: truncate(`M${m.match_number} Lobby ${m.lobby_name}`, 100),
                value: m.id,
                description: truncate(formatWhen(m.scheduled_at, settings.timezone), 100)
              }))
            )
        )
      ]
    });
    return true;
  }

  return false;
}

/**
 * Handle string, channel, and role select menus for Staff/Admin flows.
 * Returns true if handled.
 */
export async function handleStaffAdminSelect(interaction, client) {
  const id = interaction.customId;
  if (
    id.startsWith('settings:')
    || id.startsWith('admin:')
    || id === 'brackets:stage_select:staff'
  ) {
    if (!await requireStaffPanelOwner(interaction)) return true;
  }

  /* Admin string select opening modal directly (do NOT defer) */
  if (id === 'admin:amend_result_select') {
    if (!await requireAdmin(interaction)) return true;
    const matchId = interaction.values[0];
    const existing = await q(
      `SELECT r.rank, r.kills, t.tag
       FROM results r
       JOIN teams t ON t.id = r.team_id
       WHERE r.match_id = $1
       ORDER BY r.rank`,
      [matchId]
    );

    const prefill = existing.map(r => `${r.tag},${r.rank},${r.kills}`).join('\n');
    const modal = makeModal(`modal:amend_results:${matchId}`, 'Amend Published Results', [
      row(text('csv', 'Updated TAG,rank,kills rows', TextInputStyle.Paragraph, {
        value: truncate(prefill, 3900),
        maxLength: 4000
      })),
      row(text('confirm', 'Type AMEND to overwrite published scores', TextInputStyle.Short, { maxLength: 10 }))
    ]);
    await interaction.showModal(modal);
    return true;
  }

  const handledPrefixes = [
    'brackets:stage_select:',
    'settings:channel:',
    'settings:role:',
    'admin:team_select',
    'admin:team_remove_select:',
    'admin:team_transfer_select:',
    'admin:match_select',
    'admin:swap_remove_select:',
    'admin:swap_add_select:'
  ];

  if (!handledPrefixes.some(p => id === p || id.startsWith(p))) {
    return false;
  }

  await deferInPlace(interaction);

  if (id.startsWith('brackets:stage_select:')) {
    const mode = id.slice('brackets:stage_select:'.length);
    const staffView = mode === 'staff';
    if (staffView && !await requireStaff(interaction)) return true;
    const payload = await buildBracketsOverview(interaction.guildId, interaction.user.id, {
      stageId: interaction.values[0],
      staffView
    });
    await replyEphemeral(interaction, payload);
    return true;
  }

  if (id.startsWith('settings:channel:')) {
    if (!await requireAdmin(interaction)) return true;
    const target = id.slice('settings:channel:'.length);
    const channelId = interaction.values[0];
    const patch = target === 'staff' ? { staffChannelId: channelId } : { publicChannelId: channelId };
    await upsertGuildSettings(interaction.guildId, patch, interaction.user.id);
    await refreshPanels(client, interaction.guildId, { skipStaffPanel: true });
    await replyEphemeral(interaction, await buildSettingsPayload(interaction.guildId));
    return true;
  }

  if (id.startsWith('settings:role:')) {
    if (!await requireAdmin(interaction)) return true;
    const target = id.slice('settings:role:'.length);
    const roleId = interaction.values[0];
    const keyMap = {
      staff: 'staffRoleId',
      verified: 'verifiedRoleId',
      qualified: 'qualifiedRoleId',
      eliminated: 'eliminatedRoleId',
      bracket_viewer: 'bracketViewerRoleId'
    };
    const key = keyMap[target];
    if (!key) throw userError('Unknown role setting.');
    await upsertGuildSettings(interaction.guildId, { [key]: roleId }, interaction.user.id);
    await replyEphemeral(interaction, await buildSettingsRolesPayload(interaction.guildId, target === 'bracket_viewer' ? 2 : 1));
    return true;
  }

  if (id === 'admin:team_select') {
    if (!await requireAdmin(interaction)) return true;
    await replyEphemeral(interaction, await buildAdminTeamPayload(interaction.values[0]));
    return true;
  }

  if (id.startsWith('admin:team_remove_select:')) {
    if (!await requireAdmin(interaction)) return true;
    const teamId = id.slice('admin:team_remove_select:'.length);
    const targetUserId = interaction.values[0];

    await tx(async c => {
      const teamRes = await c.query('SELECT * FROM teams WHERE id = $1 FOR UPDATE', [teamId]);
      const team = teamRes.rows[0];
      if (!team) throw userError('Team not found.');
      if (team.roster_locked) throw userError('Unlock the roster first.');
      if (team.captain_discord_id === targetUserId) throw userError('Cannot remove captain; disband the team instead.');

      await c.query(
        'DELETE FROM team_members WHERE team_id = $1 AND discord_user_id = $2',
        [teamId, targetUserId]
      );
      if (team.role_id) {
        await enqueue(
          'REMOVE_TEAM_ROLE',
          { guildId: interaction.guildId, discordUserId: targetUserId, roleId: team.role_id },
          c
        );
      }
      await audit(
        {
          guildId: interaction.guildId,
          actorId: interaction.user.id,
          action: 'ADMIN_TEAM_MEMBER_REMOVED',
          entityType: 'team',
          entityId: teamId,
          after: { removedUserId: targetUserId }
        },
        c
      );
    });

    await replyEphemeral(interaction, await buildAdminTeamPayload(teamId));
    return true;
  }

  if (id.startsWith('admin:team_transfer_select:')) {
    if (!await requireAdmin(interaction)) return true;
    const teamId = id.slice('admin:team_transfer_select:'.length);
    const newCaptainId = interaction.values[0];

    await tx(async c => {
      const teamRes = await c.query('SELECT * FROM teams WHERE id = $1 FOR UPDATE', [teamId]);
      const team = teamRes.rows[0];
      if (!team) throw userError('Team not found.');
      if (team.captain_discord_id === newCaptainId) {
        throw userError('That player is already the captain.');
      }

      const memberCheck = await c.query(
        'SELECT * FROM team_members WHERE team_id = $1 AND discord_user_id = $2',
        [teamId, newCaptainId]
      );
      if (!memberCheck.rows.length) {
        throw userError('Selected player is no longer on this team.');
      }

      const previousCaptainId = team.captain_discord_id;

      await c.query(
        'UPDATE teams SET captain_discord_id = $2 WHERE id = $1',
        [teamId, newCaptainId]
      );
      await c.query(
        `UPDATE team_members
         SET role = CASE WHEN discord_user_id = $2 THEN 'CAPTAIN' ELSE 'PLAYER' END
         WHERE team_id = $1 AND discord_user_id IN ($2, $3)`,
        [teamId, newCaptainId, previousCaptainId]
      );
      if (team.roster_locked) {
        await c.query(
          `UPDATE roster_snapshots
           SET role = CASE WHEN discord_user_id = $2 THEN 'CAPTAIN' ELSE 'PLAYER' END
           WHERE team_id = $1 AND discord_user_id IN ($2, $3)`,
          [teamId, newCaptainId, previousCaptainId]
        );
      }

      await audit(
        {
          guildId: interaction.guildId,
          actorId: interaction.user.id,
          action: 'ADMIN_CAPTAIN_TRANSFERRED',
          entityType: 'team',
          entityId: teamId,
          before: { captainDiscordId: previousCaptainId },
          after: { captainDiscordId: newCaptainId }
        },
        c
      );
    });

    await refreshPanels(client, interaction.guildId, { skipStaffPanel: true });
    await replyEphemeral(interaction, await buildAdminTeamPayload(teamId));
    return true;
  }

  if (id === 'admin:match_select') {
    if (!await requireAdmin(interaction)) return true;
    const settings = await getGuildSettings(interaction.guildId);
    await replyEphemeral(interaction, await buildAdminMatchPayload(interaction.values[0], settings.timezone));
    return true;
  }

  if (id.startsWith('admin:swap_remove_select:')) {
    if (!await requireAdmin(interaction)) return true;
    const matchId = id.slice('admin:swap_remove_select:'.length);
    const removeTeamId = interaction.values[0];

    const match = await one(
      `SELECT m.*, s.round_number
       FROM matches m JOIN stages s ON s.id = m.stage_id
       WHERE m.id = $1`,
      [matchId]
    );
    if (!match) throw userError('Match not found.');

    const candidates = await q(
      `SELECT t.id, t.tag, t.name
       FROM teams t
       WHERE t.tournament_id = $1
         AND t.roster_locked = TRUE
         AND NOT EXISTS (
           SELECT 1 FROM match_teams mt WHERE mt.match_id = $2 AND mt.team_id = t.id
         )
         AND (
           $3::int = 1
           OR EXISTS (
             SELECT 1 FROM qualifications q_in
             WHERE q_in.next_stage_id = $4 AND q_in.team_id = t.id AND q_in.status = 'QUALIFIED'
           )
         )
       ORDER BY t.tag
       LIMIT 25`,
      [match.tournament_id, matchId, match.round_number, match.stage_id]
    );

    if (!candidates.length) {
      await replyEphemeral(interaction, {
        content: 'No reserve/unassigned locked teams available for this stage.',
        embeds: [],
        components: [row(btn('s:edit_matches', '← Back to Matches'))]
      });
      return true;
    }

    await replyEphemeral(interaction, {
      embeds: [embed('Swap Team (Step 2/2)', 'Select the **replacement** team to place in that slot:', 0xf0b232)],
      components: [
        row(
          new StringSelectMenuBuilder()
            .setCustomId(`admin:swap_add_select:${matchId}:${removeTeamId}`)
            .setPlaceholder('Choose replacement team')
            .setMinValues(1)
            .setMaxValues(1)
            .addOptions(
              candidates.map(t => ({
                label: truncate(`[${t.tag}] ${t.name}`, 100),
                value: t.id
              }))
            )
        ),
        row(btn('s:edit_matches', 'Cancel'))
      ]
    });
    return true;
  }

  if (id.startsWith('admin:swap_add_select:')) {
    if (!await requireAdmin(interaction)) return true;
    const [, , matchId, removeTeamId] = id.split(':');
    const addTeamId = interaction.values[0];
    const settings = await getGuildSettings(interaction.guildId);

    await tx(async c => {
      const pubRes = await c.query(
        `SELECT COUNT(*)::int AS cnt FROM results WHERE match_id = $1 AND status = 'PUBLISHED'`,
        [matchId]
      );
      if (pubRes.rows[0].cnt > 0) {
        throw userError('Cannot swap teams after results are published.');
      }

      const upd = await c.query(
        `UPDATE match_teams
         SET team_id = $3, check_in_status = 'PENDING'
         WHERE match_id = $1 AND team_id = $2
         RETURNING slot`,
        [matchId, removeTeamId, addTeamId]
      );
      if (!upd.rows.length) {
        throw userError('Outgoing team is no longer assigned to this match.');
      }

      await audit(
        {
          guildId: interaction.guildId,
          actorId: interaction.user.id,
          action: 'MATCH_TEAM_SWAPPED',
          entityType: 'match',
          entityId: matchId,
          before: { teamId: removeTeamId, slot: upd.rows[0].slot },
          after: { teamId: addTeamId, slot: upd.rows[0].slot }
        },
        c
      );
    });

    notifyBroadcastUpdate(interaction.guildId);
    await replyEphemeral(interaction, await buildAdminMatchPayload(matchId, settings.timezone));
    return true;
  }

  return false;
}

/**
 * Handle modal submissions belonging to Staff/Admin management flows.
 * Returns true if handled.
 */
export async function handleStaffAdminModal(interaction, client) {
  const id = interaction.customId;
  const handled = [
    'modal:settings_rules',
    'modal:settings_scoring',
    'modal:settings_stream',
    'modal:admin_team_search',
    'modal:admin_verify_override',
    'modal:finish_tournament'
  ];
  const handledPrefixes = [
    'modal:match_reschedule:',
    'modal:amend_results:'
  ];

  if (!handled.includes(id) && !handledPrefixes.some(p => id.startsWith(p))) {
    return false;
  }

  if (!await requireStaffPanelOwner(interaction)) return true;

  if (interaction.isFromMessage?.()) {
    await deferInPlace(interaction);
  } else {
    await deferEphemeral(interaction);
  }

  if (id === 'modal:settings_rules') {
    if (!await requireAdmin(interaction)) return true;
    const timezone = interaction.fields.getTextInputValue('timezone').trim();
    if (!DateTime.now().setZone(timezone).isValid) {
      throw userError('Invalid IANA timezone, e.g. Asia/Kolkata or UTC.');
    }
    const teamSize = intField(interaction.fields.getTextInputValue('team_size'), 'Players per team', 1, 8);
    const maxSubs = intField(interaction.fields.getTextInputValue('max_subs'), 'Max substitutes', 0, 4);
    const [tpmRaw, mpdRaw] = interaction.fields.getTextInputValue('lobby_defaults').split(',').map(x => x?.trim());
    const teamsPerMatch = intField(tpmRaw, 'Teams per match', 1, 25);
    const matchesPerDay = intField(mpdRaw, 'Matches per day', 1, 10);
    const nicknamePolicy = interaction.fields.getTextInputValue('nickname_policy').trim().toUpperCase();
    if (!['TAG_IGN', 'IGN'].includes(nicknamePolicy)) {
      throw userError('Nickname policy must be TAG_IGN or IGN.');
    }

    await upsertGuildSettings(
      interaction.guildId,
      { timezone, teamSize, maxSubs, teamsPerMatch, matchesPerDay, nicknamePolicy },
      interaction.user.id
    );
    await refreshPanels(client, interaction.guildId, { skipStaffPanel: true });
    await replyEphemeral(interaction, await buildSettingsPayload(interaction.guildId));
    return true;
  }

  if (id === 'modal:settings_scoring') {
    if (!await requireAdmin(interaction)) return true;
    const killPointsPerKill = intField(interaction.fields.getTextInputValue('kill_points'), 'Kill points', 0, 20);
    const rawPts = interaction.fields.getTextInputValue('placement_points').split(',').map(x => Number.parseInt(x.trim(), 10));
    if (!rawPts.length || rawPts.length > 25 || rawPts.some(n => !Number.isFinite(n) || n < 0)) {
      throw userError('Placement points must be a comma-separated list of non-negative integers (up to 25 ranks).');
    }
    const mapRotation = interaction.fields.getTextInputValue('map_rotation')
      .split(',')
      .map(m => m.trim())
      .filter(Boolean)
      .join(',');
    if (!mapRotation) {
      throw userError('Map rotation must include at least one map name, e.g. Erangel,Miramar,Sanhok.');
    }

    await upsertGuildSettings(
      interaction.guildId,
      { killPointsPerKill, placementPoints: rawPts, mapRotation },
      interaction.user.id
    );
    await replyEphemeral(interaction, await buildSettingsPayload(interaction.guildId));
    return true;
  }

  if (id === 'modal:settings_stream') {
    if (!await requireAdmin(interaction)) return true;
    const raw = interaction.fields.getTextInputValue('stream_url').trim();
    if (raw && !/^https?:\/\/\S+$/i.test(raw)) {
      throw userError('Stream URL must start with http:// or https:// (or leave blank to clear).');
    }
    await upsertGuildSettings(interaction.guildId, { streamUrl: raw || null }, interaction.user.id);
    notifyBroadcastUpdate(interaction.guildId);
    await replyEphemeral(interaction, await buildSettingsPayload(interaction.guildId));
    return true;
  }

  if (id === 'modal:finish_tournament') {
    if (!await requireAdmin(interaction)) return true;
    const confirm = interaction.fields.getTextInputValue('confirm').trim().toUpperCase();
    if (confirm !== 'FINISH') {
      throw userError('Type FINISH in the confirmation box to complete the tournament.');
    }

    const settings = await getGuildSettings(interaction.guildId);
    const finished = await tx(async c => {
      const trRes = await c.query(
        `SELECT * FROM tournaments
         WHERE guild_id = $1 AND status = 'ACTIVE'
         ORDER BY created_at DESC LIMIT 1 FOR UPDATE`,
        [interaction.guildId]
      );
      const tournament = trRes.rows[0];
      if (!tournament) throw userError('No active tournament to finish.');

      const stRes = await c.query(
        `SELECT * FROM stages
         WHERE tournament_id = $1
         ORDER BY round_number DESC LIMIT 1`,
        [tournament.id]
      );
      const finalStage = stRes.rows[0] || null;
      const finalStandings = finalStage
        ? await standingsRows(finalStage.id, tournament.id, c, finalStage.round_number)
        : [];

      await c.query(
        `UPDATE stages SET status = 'COMPLETED' WHERE tournament_id = $1 AND status = 'ACTIVE'`,
        [tournament.id]
      );
      await c.query(
        `UPDATE tournaments SET status = 'COMPLETED' WHERE id = $1`,
        [tournament.id]
      );

      await audit(
        {
          guildId: interaction.guildId,
          actorId: interaction.user.id,
          action: 'TOURNAMENT_COMPLETED',
          entityType: 'tournament',
          entityId: tournament.id,
          after: {
            winner: finalStandings[0] ? `[${finalStandings[0].tag}] ${finalStandings[0].name}` : null,
            top3: finalStandings.slice(0, 3).map(r => r.tag)
          }
        },
        c
      );

      return { tournament, finalStage, finalStandings };
    });

    if (settings.autoAnnounce && settings.publicChannelId) {
      const channel = await client.channels.fetch(settings.publicChannelId).catch(() => null);
      if (channel?.isTextBased()) {
        await channel.send(buildPublicChampionBoard(finished.tournament, finished.finalStage, finished.finalStandings)).catch(() => {});
      }
    }
    await refreshPanels(client, interaction.guildId, { skipStaffPanel: true });
    notifyBroadcastUpdate(interaction.guildId);

    const championText = finished.finalStandings[0]
      ? `Champion: **[${finished.finalStandings[0].tag}] ${finished.finalStandings[0].name}** (${finished.finalStandings[0].cumulative_points} pts)`
      : 'No final standings recorded.';
    await replyEphemeral(interaction, {
      embeds: [
        embed(
          `Tournament Finished — ${finished.tournament.name}`,
          `Marked **COMPLETED** and refreshed panels.\n${championText}`,
          0x23a55a
        )
      ],
      components: [row(btn('s:home', '← Hub'))]
    });
    return true;
  }

  if (id === 'modal:admin_team_search') {
    if (!await requireAdmin(interaction)) return true;
    const tournament = await requireTournament(interaction.guildId);
    const tag = interaction.fields.getTextInputValue('tag').trim().toUpperCase();
    const team = await one(
      'SELECT * FROM teams WHERE tournament_id = $1 AND UPPER(tag) = $2',
      [tournament.id, tag]
    );
    if (!team) throw userError(`No team found with tag "${tag}" in the active tournament.`);
    await replyEphemeral(interaction, await buildAdminTeamPayload(team.id));
    return true;
  }

  if (id === 'modal:admin_verify_override') {
    if (!await requireAdmin(interaction)) return true;
    const targetUserId = interaction.fields.getTextInputValue('user_id').replace(/\D/g, '');
    const status = interaction.fields.getTextInputValue('status').trim().toUpperCase();
    if (!targetUserId) throw userError('Provide a valid Discord User ID.');
    if (!['VERIFIED', 'REJECTED', 'PENDING'].includes(status)) {
      throw userError('Status must be VERIFIED, REJECTED, or PENDING.');
    }

    const updated = await tx(async c => {
      const existing = await c.query(
        'SELECT * FROM players WHERE guild_id = $1 AND discord_user_id = $2 FOR UPDATE',
        [interaction.guildId, targetUserId]
      );
      if (!existing.rows.length) {
        throw userError('That user has not submitted Verify BGMI ID yet.');
      }

      const res = await c.query(
        `UPDATE players
         SET verification_status = $3, verified_at = now(), verified_by = $4, updated_at = now()
         WHERE guild_id = $1 AND discord_user_id = $2
         RETURNING *`,
        [interaction.guildId, targetUserId, status, interaction.user.id]
      );
      await audit(
        {
          guildId: interaction.guildId,
          actorId: interaction.user.id,
          action: 'ADMIN_VERIFICATION_OVERRIDE',
          entityType: 'player',
          entityId: targetUserId,
          before: { status: existing.rows[0].verification_status },
          after: { status }
        },
        c
      );
      if (status === 'VERIFIED' || status === 'REJECTED') {
        await enqueue(
          'ASSIGN_VERIFIED_ROLE',
          { guildId: interaction.guildId, discordUserId: targetUserId, verified: status === 'VERIFIED' },
          c
        );
      }
      return res.rows[0];
    });

    await refreshPanels(client, interaction.guildId, { skipStaffPanel: true });
    await replyEphemeral(interaction, {
      content: `✅ Updated <@${targetUserId}> (\`${updated.bgmi_uid}\` / \`${updated.ign}\`) to **${status}**.`,
      components: [row(btn('s:manage_teams', '← All Teams'), btn('s:home', '← Hub'))]
    });
    return true;
  }

  if (id.startsWith('modal:match_reschedule:')) {
    if (!await requireAdmin(interaction)) return true;
    const matchId = id.slice('modal:match_reschedule:'.length);
    const settings = await getGuildSettings(interaction.guildId);
    const dt = parseDateTime(
      interaction.fields.getTextInputValue('day_date'),
      interaction.fields.getTextInputValue('start_time'),
      settings.timezone
    );
    const newDate = dt.toISODate();
    const newTime = dt.toUTC().toJSDate();

    try {
      await tx(async c => {
        const matchRes = await c.query('SELECT * FROM matches WHERE id = $1 FOR UPDATE', [matchId]);
        const match = matchRes.rows[0];
        if (!match) throw userError('Match not found.');

        await c.query(
          'UPDATE matches SET day_date = $2, scheduled_at = $3 WHERE id = $1',
          [matchId, newDate, newTime]
        );
        await audit(
          {
            guildId: interaction.guildId,
            actorId: interaction.user.id,
            action: 'MATCH_RESCHEDULED',
            entityType: 'match',
            entityId: matchId,
            before: { scheduledAt: match.scheduled_at },
            after: { dayDate: newDate, scheduledAt: newTime }
          },
          c
        );
      });
    } catch (error) {
      if (error.code === '23505') {
        throw userError(`A match with the same match number and lobby already exists on ${newDate}.`);
      }
      throw error;
    }

    await replyEphemeral(interaction, await buildAdminMatchPayload(matchId, settings.timezone));
    return true;
  }

  if (id.startsWith('modal:amend_results:')) {
    if (!await requireAdmin(interaction)) return true;
    const matchId = id.slice('modal:amend_results:'.length);
    const confirm = interaction.fields.getTextInputValue('confirm').trim().toUpperCase();
    if (confirm !== 'AMEND') {
      throw userError('Type AMEND in the confirmation box to update published scores.');
    }

    const csv = interaction.fields.getTextInputValue('csv');
    const settings = await getGuildSettings(interaction.guildId);

    const amended = await tx(async c => {
      const matchRes = await c.query('SELECT * FROM matches WHERE id = $1 FOR UPDATE', [matchId]);
      const match = matchRes.rows[0];
      if (!match) throw userError('Match not found.');

      const beforeRes = await c.query(
        `SELECT r.rank, r.kills, r.total_points, t.tag
         FROM results r JOIN teams t ON t.id = r.team_id
         WHERE r.match_id = $1 ORDER BY r.rank`,
        [matchId]
      );

      const assignedRes = await c.query(
        `SELECT t.id, t.tag
         FROM match_teams mt
         JOIN teams t ON t.id = mt.team_id
         WHERE mt.match_id = $1`,
        [matchId]
      );
      const teamByTag = new Map(assignedRes.rows.map(t => [t.tag.toUpperCase(), t.id]));
      const parsedRows = parseResultCsv(csv, teamByTag, settings);

      await c.query('DELETE FROM results WHERE match_id = $1', [matchId]);
      for (const r of parsedRows) {
        await c.query(
          `INSERT INTO results (
             match_id, team_id, rank, kills, placement_points,
             kill_points, total_points, status, submitted_by, published_by, published_at
           ) VALUES ($1,$2,$3,$4,$5,$6,$7,'PUBLISHED',$8,$8,now())`,
          [matchId, r.teamId, r.rank, r.kills, r.placementPoints, r.killPoints, r.totalPoints, interaction.user.id]
        );
      }

      await audit(
        {
          guildId: interaction.guildId,
          actorId: interaction.user.id,
          action: 'MATCH_RESULTS_AMENDED',
          entityType: 'match',
          entityId: matchId,
          before: beforeRes.rows,
          after: parsedRows.map(r => ({ tag: r.tag, rank: r.rank, kills: r.kills, totalPoints: r.totalPoints }))
        },
        c
      );

      return { match, rows: parsedRows.sort((a, b) => a.rank - b.rank) };
    });

    if (settings.autoAnnounce && settings.publicChannelId) {
      await postPublicBoard(client, interaction.guildId, 'standings', amended.match.stage_id).catch(() => {});
    }
    await refreshPanels(client, interaction.guildId, { skipStaffPanel: true });
    notifyBroadcastUpdate(interaction.guildId);

    const lines = amended.rows.map(r =>
      `#${r.rank} [${r.tag}] — ${r.kills} kills (${r.placementPoints} + ${r.killPoints} = **${r.totalPoints} pts**)`
    );
    await replyEphemeral(interaction, {
      embeds: [
        embed(
          `Amended Results Published — M${amended.match.match_number} Lobby ${amended.match.lobby_name}`,
          lines.join('\n'),
          0x23a55a
        )
      ],
      components: [row(btn('s:phase:scores', '← Scores Drawer'), btn('s:home', '← Hub'))]
    });
    return true;
  }

  return false;
}
