import {
  ButtonStyle,
  ChannelSelectMenuBuilder,
  ChannelType,
  RoleSelectMenuBuilder,
  TextInputStyle
} from 'discord.js';
import { DateTime } from 'luxon';

import { audit, tx } from '../db.js';
import { getGuildSettings, upsertGuildSettings } from '../settings.js';
import {
  btn,
  cardPayload,
  deferSmart,
  intField,
  makeModal,
  noticePayload,
  replyEphemeral,
  requireAdmin,
  requireStaff,
  row,
  section,
  standingsRows,
  text,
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
  buildStaffGuidePayload,
  buildStaffPanelPayload,
  refreshPanels
} from '../ui/panels.js';
import { notifyBroadcastUpdate } from '../web/broadcast.js';

const isSnowflake = v => typeof v === 'string' && /^\d{17,22}$/.test(v);
const roleLabel = r => (isSnowflake(r) ? `<@&${r}>` : 'Unset');
const chanLabel = c => (isSnowflake(c) ? `<#${c}>` : 'Unset');

/**
 * Create handlers for Tabbed Bot Settings, /panel deployment, Brackets, Guides & Finish Event.
 */
export function createStaffSettingsHandlers({ client }) {
  async function buildSettingsPayload(guildId, tab = 'channels', rolesPage = 1) {
    const s = await getGuildSettings(guildId);
    const activeTab = ['channels', 'roles', 'rules'].includes(tab) ? tab : 'channels';

    const tabRow = row(
      btn('settings:tab:channels', 'Channels & Stream', activeTab === 'channels' ? ButtonStyle.Success : ButtonStyle.Secondary),
      btn('settings:tab:roles', 'Discord Roles', activeTab === 'roles' ? ButtonStyle.Success : ButtonStyle.Secondary),
      btn('settings:tab:rules', 'Rules & Scoring', activeTab === 'rules' ? ButtonStyle.Success : ButtonStyle.Secondary),
      btn('s:home', '← Hub', ButtonStyle.Secondary)
    );

    if (activeTab === 'channels') {
      const staffSelect = new ChannelSelectMenuBuilder()
        .setCustomId('settings:channel:staff')
        .setPlaceholder('Staff Channel (reminders & alerts)')
        .setChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement)
        .setMinValues(1)
        .setMaxValues(1);
      if (isSnowflake(s.staffChannelId)) staffSelect.setDefaultChannels([s.staffChannelId]);

      const pubSelect = new ChannelSelectMenuBuilder()
        .setCustomId('settings:channel:public')
        .setPlaceholder('Public Announcements / Brackets Channel')
        .setChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement)
        .setMinValues(1)
        .setMaxValues(1);
      if (isSnowflake(s.publicChannelId)) pubSelect.setDefaultChannels([s.publicChannelId]);

      return cardPayload({
        title: 'Bot Settings — Channels & Automation',
        subtitle: `Staff: ${chanLabel(s.staffChannelId)} · Public: ${chanLabel(s.publicChannelId)}`,
        accentColor: 0xf0b232,
        blocks: [
          `Stream URL: ${s.streamUrl || 'Unset'}`
        ],
        rows: [
          row(staffSelect),
          row(pubSelect),
          row(
            btn('settings:toggle_auto', s.autoAnnounce ? 'Auto-Post: ON' : 'Auto-Post: OFF', s.autoAnnounce ? ButtonStyle.Success : ButtonStyle.Secondary),
            btn('settings:toggle_threads', s.autoThreads ? 'Auto-Threads: ON' : 'Auto-Threads: OFF', s.autoThreads ? ButtonStyle.Success : ButtonStyle.Secondary),
            btn('settings:toggle_two_person', s.requireTwoPersonApproval ? '2-Person Review: ON' : '2-Person Review: OFF', s.requireTwoPersonApproval ? ButtonStyle.Success : ButtonStyle.Secondary),
            btn('settings:stream_modal', 'Stream URL', ButtonStyle.Primary),
            btn('settings:obs_info', 'OBS URLs', ButtonStyle.Secondary)
          ),
          tabRow
        ],
        allowedMentions: { parse: [] }
      });
    }

    if (activeTab === 'roles') {
      const makeRoleSelect = (customId, placeholder, currentRoleId) => {
        const menu = new RoleSelectMenuBuilder()
          .setCustomId(customId)
          .setPlaceholder(placeholder)
          .setMinValues(1)
          .setMaxValues(1);
        if (isSnowflake(currentRoleId)) menu.setDefaultRoles([currentRoleId]);
        return menu;
      };

      const roleRows = rolesPage === 2
        ? [
            row(makeRoleSelect('settings:role:bracket_viewer', 'Select Bracket Viewer Role', s.bracketViewerRoleId)),
            row(btn('settings:roles_page:1', '← Roles 1-4', ButtonStyle.Primary)),
            tabRow
          ]
        : [
            row(makeRoleSelect('settings:role:staff', 'Select Staff (Mod) Role', s.staffRoleId)),
            row(makeRoleSelect('settings:role:verified', 'Select Verified Role', s.verifiedRoleId)),
            row(makeRoleSelect('settings:role:qualified', 'Select Qualified Role', s.qualifiedRoleId)),
            row(
              btn('settings:roles_page:2', 'Eliminated / Bracket Roles →', ButtonStyle.Secondary),
              btn('settings:tab:channels', 'Channels', ButtonStyle.Secondary),
              btn('settings:tab:rules', 'Rules & Scoring', ButtonStyle.Secondary),
              btn('s:home', '← Hub', ButtonStyle.Secondary)
            )
          ];

      if (rolesPage === 2) {
        roleRows.unshift(row(makeRoleSelect('settings:role:eliminated', 'Select Eliminated Role', s.eliminatedRoleId)));
        // Keep <= 4 rows on rolesPage 2: Eliminated + Bracket Viewer + Back/Nav
        roleRows.splice(2, 2, row(
          btn('settings:roles_page:1', '← Mod / Verified / Qualified', ButtonStyle.Primary),
          btn('settings:tab:channels', 'Channels', ButtonStyle.Secondary),
          btn('s:home', '← Hub', ButtonStyle.Secondary)
        ));
      }

      return cardPayload({
        title: `Bot Settings — Discord Roles (${rolesPage}/2)`,
        subtitle: `Mod: ${roleLabel(s.staffRoleId)} · Verified: ${roleLabel(s.verifiedRoleId)}\nQualified: ${roleLabel(s.qualifiedRoleId)} · Eliminated: ${roleLabel(s.eliminatedRoleId)} · Viewer: ${roleLabel(s.bracketViewerRoleId)}`,
        accentColor: 0xf0b232,
        rows: roleRows,
        allowedMentions: { parse: [] }
      });
    }

    return cardPayload({
      title: 'Bot Settings — Rules & Scoring',
      subtitle: 'Changes apply immediately and are stored in PostgreSQL.',
      accentColor: 0xf0b232,
      blocks: [
        [
          `**Timezone:** \`${s.timezone}\` · **Nickname Policy:** \`${s.nicknamePolicy}\``,
          `**Default Squad:** ${s.teamSize} + ${s.maxSubs} sub · **Lobby Size:** ${s.teamsPerMatch} · **Matches/Day:** ${s.matchesPerDay}`
        ].join('\n'),
        [
          `**Kill Points:** ${s.killPointsPerKill}/kill`,
          `**Placement Points:** \`${s.placementPoints.join(',')}\``,
          `**Map Rotation:** \`${s.mapRotation}\``
        ].join('\n')
      ],
      rows: [
        row(
          btn('settings:rules_modal', 'Edit Rules & Defaults', ButtonStyle.Primary),
          btn('settings:scoring_modal', 'Edit Scoring & Maps', ButtonStyle.Primary)
        ),
        tabRow
      ]
    });
  }

  async function handlePanelCommand(interaction) {
    if (!await requireAdmin(interaction)) return;
    await deferSmart(interaction);

    const settings = await getGuildSettings(interaction.guildId);
    const typeChoice = interaction.options.getString('type');
    const chosenChannel = interaction.options.getChannel('channel');
    const targetChannel = chosenChannel?.isTextBased() ? chosenChannel : interaction.channel;
    const hasDistinctStaff = Boolean(settings.staffChannelId && settings.staffChannelId !== targetChannel.id);

    if (!typeChoice && !chosenChannel) {
      const buttons = [
        btn('panel:post:member', 'Post Member Hub Here', ButtonStyle.Primary),
        btn('panel:post:staff', 'Post Staff Hub Here', ButtonStyle.Success)
      ];
      if (hasDistinctStaff) {
        buttons.push(btn('panel:post:both', 'Post Both (Staff → #staff)', ButtonStyle.Secondary));
      }
      await replyEphemeral(
        interaction,
        cardPayload({
          title: 'Choose Panel to Post',
          subtitle: hasDistinctStaff
            ? `Member & Staff panels stay in separate channels (Staff Channel: <#${settings.staffChannelId}>).`
            : 'Keep Member and Staff panels in separate channels.',
          rows: [row(...buttons)]
        })
      );
      return;
    }

    const mode = typeChoice || 'both';
    if (mode === 'both' && (!settings.staffChannelId || settings.staffChannelId === targetChannel.id)) {
      throw userError('Configure a separate Staff Channel in Bot Settings first, or run `/panel type:member` and `/panel type:staff` separately.');
    }

    const patch = {};
    if (mode === 'member' || mode === 'both') {
      const mMsg = await targetChannel.send(await buildMemberPanelPayload(interaction.guildId));
      patch.panelMemberChannelId = mMsg.channelId;
      patch.panelMemberMessageId = mMsg.id;
    }
    if (mode === 'staff' || mode === 'both') {
      const staffTarget = (mode === 'both' && !chosenChannel && settings.staffChannelId)
        ? await client.channels.fetch(settings.staffChannelId).catch(() => null)
        : targetChannel;
      if (!staffTarget?.isTextBased()) throw userError('Configured Staff Channel is missing or unreadable.');
      const sMsg = await staffTarget.send(await buildStaffPanelPayload(interaction.guildId));
      patch.panelStaffChannelId = sMsg.channelId;
      patch.panelStaffMessageId = sMsg.id;
      patch.panelStaffOwnerId = null;
    }

    await upsertGuildSettings(interaction.guildId, patch, interaction.user.id, false);
    const msg = mode === 'member'
      ? `Posted Member Hub in <#${patch.panelMemberChannelId}>.`
      : mode === 'staff'
        ? `Posted Staff Hub in <#${patch.panelStaffChannelId}>.`
        : `Posted Member Hub in <#${patch.panelMemberChannelId}> and Staff Hub in <#${patch.panelStaffChannelId}>.`;

    await replyEphemeral(interaction, noticePayload('Panel Posted', msg));
  }

  async function handleButton(interaction) {
    const id = interaction.customId;

    /* Modal triggers (never defer before showModal) */
    if (id === 'settings:rules_modal') {
      if (!await requireAdmin(interaction)) return true;
      const s = await getGuildSettings(interaction.guildId);
      await interaction.showModal(makeModal('modal:settings_rules', 'Edit Rules & Defaults', [
        row(text('timezone', 'Timezone (IANA)', TextInputStyle.Short, { value: s.timezone, maxLength: 50 })),
        row(text('team_size', 'Players per team (1-8)', TextInputStyle.Short, { value: s.teamSize, maxLength: 2 })),
        row(text('max_subs', 'Max substitutes (0-4)', TextInputStyle.Short, { value: s.maxSubs, maxLength: 2 })),
        row(text('lobby_defaults', 'Teams/match, Matches/day (e.g. 20,3)', TextInputStyle.Short, { value: `${s.teamsPerMatch},${s.matchesPerDay}`, maxLength: 10 })),
        row(text('nickname_policy', 'Nickname policy (TAG_IGN or IGN)', TextInputStyle.Short, { value: s.nicknamePolicy, maxLength: 10 }))
      ]));
      return true;
    }

    if (id === 'settings:scoring_modal') {
      if (!await requireAdmin(interaction)) return true;
      const s = await getGuildSettings(interaction.guildId);
      await interaction.showModal(makeModal('modal:settings_scoring', 'Edit Scoring & Maps', [
        row(text('kill_points', 'Points per Kill', TextInputStyle.Short, { value: s.killPointsPerKill, maxLength: 3 })),
        row(text('placement_points', 'Placement points CSV (Rank 1,2,3...)', TextInputStyle.Paragraph, { value: s.placementPoints.join(','), maxLength: 300 })),
        row(text('map_rotation', 'Map Rotation CSV', TextInputStyle.Short, { value: s.mapRotation, maxLength: 150 }))
      ]));
      return true;
    }

    if (id === 'settings:stream_modal') {
      if (!await requireAdmin(interaction)) return true;
      const s = await getGuildSettings(interaction.guildId);
      await interaction.showModal(makeModal('modal:settings_stream', 'Set Live Stream URL', [
        row(text('stream_url', 'YouTube / Twitch URL (blank to clear)', TextInputStyle.Short, {
          required: false,
          value: s.streamUrl || '',
          placeholder: 'https://youtube.com/@yourchannel/live',
          maxLength: 300
        }))
      ]));
      return true;
    }

    if (id === 's:finish_tournament') {
      if (!await requireAdmin(interaction)) return true;
      await interaction.showModal(makeModal('modal:finish_tournament', 'Finish Active Tournament', [
        row(text('confirm', 'Type FINISH to archive & post podium', TextInputStyle.Short, { maxLength: 10 }))
      ]));
      return true;
    }

    const handledButtons = [
      's:guide',
      's:brackets',
      's:settings',
      'settings:back',
      'settings:toggle_auto',
      'settings:toggle_threads',
      'settings:toggle_two_person',
      'settings:obs_info',
      's:post_public'
    ];
    const handledPrefixes = [
      's:guide_page:',
      'panel:post:',
      'brackets:post_public:',
      'brackets:export_csv:',
      'brackets:refresh_staff:',
      'brackets:page:',
      'settings:tab:',
      'settings:roles_page:',
      'public:post:'
    ];

    if (!handledButtons.includes(id) && !handledPrefixes.some(p => id.startsWith(p))) {
      return false;
    }

    await deferSmart(interaction);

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

      if (mode === 'both' && (!settings.staffChannelId || settings.staffChannelId === interaction.channelId)) {
        throw userError('Configure a separate Staff Channel in Bot Settings first, or run `/panel type:staff` in `#staff`.');
      }

      if (mode === 'member' || mode === 'both') {
        const mMsg = await interaction.channel.send(await buildMemberPanelPayload(interaction.guildId));
        patch.panelMemberChannelId = mMsg.channelId;
        patch.panelMemberMessageId = mMsg.id;
      }

      if (mode === 'staff' || mode === 'both') {
        const targetChannel = (mode === 'both' && settings.staffChannelId)
          ? await client.channels.fetch(settings.staffChannelId).catch(() => null)
          : interaction.channel;
        if (!targetChannel?.isTextBased()) throw userError('Configured Staff Channel is missing.');
        const sMsg = await targetChannel.send(await buildStaffPanelPayload(interaction.guildId));
        patch.panelStaffChannelId = sMsg.channelId;
        patch.panelStaffMessageId = sMsg.id;
        patch.panelStaffOwnerId = null;
      }

      await upsertGuildSettings(interaction.guildId, patch, interaction.user.id, false);
      const msg = mode === 'member'
        ? `Posted Member Hub in <#${patch.panelMemberChannelId}>.`
        : mode === 'staff'
          ? `Posted Staff Hub in <#${patch.panelStaffChannelId}>.`
          : `Posted Member Hub in <#${patch.panelMemberChannelId}> and Staff Hub in <#${patch.panelStaffChannelId}>.`;
      await replyEphemeral(interaction, noticePayload('Panel Posted', msg));
      return true;
    }

    if (id === 's:brackets') {
      if (!await requireStaff(interaction)) return true;
      await replyEphemeral(interaction, await buildBracketsOverview(interaction.guildId, interaction.user.id, { staffView: true }));
      return true;
    }

    if (id.startsWith('brackets:refresh_staff:')) {
      if (!await requireStaff(interaction)) return true;
      const stageId = id.slice('brackets:refresh_staff:'.length);
      await replyEphemeral(interaction, await buildBracketsOverview(interaction.guildId, interaction.user.id, { stageId, staffView: true }));
      return true;
    }

    if (id.startsWith('brackets:page:')) {
      const [, , mode, stageId, pageStr] = id.split(':');
      const staffView = mode === 'staff';
      if (staffView && !await requireStaff(interaction)) return true;
      await replyEphemeral(interaction, await buildBracketsOverview(interaction.guildId, interaction.user.id, { stageId, staffView, page: Number(pageStr) || 0 }));
      return true;
    }

    if (id.startsWith('brackets:export_csv:')) {
      if (!await requireStaff(interaction)) return true;
      const stageId = id.slice('brackets:export_csv:'.length);
      const attachments = await buildStageCsvAttachments(interaction.guildId, stageId);
      if (!attachments.length) {
        await replyEphemeral(interaction, noticePayload('Export CSV', 'No stage data to export.', 0xf0b232, [row(btn(`brackets:refresh_staff:${stageId}`, '← Brackets'), btn('s:home', '← Hub'))]));
        return true;
      }
      await replyEphemeral(
        interaction,
        cardPayload({
          title: 'Stage CSV Export',
          subtitle: 'Attached lobbies and standings CSV files.',
          accentColor: 0x23a55a,
          files: attachments,
          rows: [row(btn(`brackets:refresh_staff:${stageId}`, '← Brackets'), btn('s:home', '← Hub'))]
        })
      );
      return true;
    }

    if (id.startsWith('brackets:post_public:')) {
      if (!await requireStaff(interaction)) return true;
      const stageId = id.slice('brackets:post_public:'.length);
      const result = await postPublicBoard(client, interaction.guildId, 'brackets', stageId);
      await replyEphemeral(
        interaction,
        noticePayload(
          result.sent ? 'Brackets Posted' : 'Could Not Post',
          result.sent ? `Posted Brackets board to <#${result.channelId}>.` : result.reason,
          result.sent ? 0x23a55a : 0xf0b232,
          [row(btn(`brackets:refresh_staff:${stageId}`, '← Brackets'), btn('s:home', '← Hub'))]
        )
      );
      return true;
    }

    if (id === 's:settings' || id === 'settings:back') {
      if (!await requireAdmin(interaction)) return true;
      await replyEphemeral(interaction, await buildSettingsPayload(interaction.guildId, 'channels'));
      return true;
    }

    if (id.startsWith('settings:tab:')) {
      if (!await requireAdmin(interaction)) return true;
      const tab = id.slice('settings:tab:'.length);
      await replyEphemeral(interaction, await buildSettingsPayload(interaction.guildId, tab, 1));
      return true;
    }

    if (id.startsWith('settings:roles_page:')) {
      if (!await requireAdmin(interaction)) return true;
      const page = Number(id.slice('settings:roles_page:'.length)) === 2 ? 2 : 1;
      await replyEphemeral(interaction, await buildSettingsPayload(interaction.guildId, 'roles', page));
      return true;
    }

    if (id === 'settings:toggle_auto') {
      if (!await requireAdmin(interaction)) return true;
      const current = await getGuildSettings(interaction.guildId);
      await upsertGuildSettings(interaction.guildId, { autoAnnounce: !current.autoAnnounce }, interaction.user.id);
      await refreshPanels(client, interaction.guildId);
      await replyEphemeral(interaction, await buildSettingsPayload(interaction.guildId, 'channels'));
      return true;
    }

    if (id === 'settings:toggle_threads') {
      if (!await requireAdmin(interaction)) return true;
      const current = await getGuildSettings(interaction.guildId);
      await upsertGuildSettings(interaction.guildId, { autoThreads: !current.autoThreads }, interaction.user.id);
      await replyEphemeral(interaction, await buildSettingsPayload(interaction.guildId, 'channels'));
      return true;
    }

    if (id === 'settings:toggle_two_person') {
      if (!await requireAdmin(interaction)) return true;
      const current = await getGuildSettings(interaction.guildId);
      await upsertGuildSettings(interaction.guildId, { requireTwoPersonApproval: !current.requireTwoPersonApproval }, interaction.user.id);
      await replyEphemeral(interaction, await buildSettingsPayload(interaction.guildId, 'channels'));
      return true;
    }

    if (id === 'settings:obs_info') {
      if (!await requireAdmin(interaction)) return true;
      const settings = await getGuildSettings(interaction.guildId);
      const base = (process.env.PUBLIC_URL || `http://localhost:${process.env.PORT || 3000}`).replace(/\/+$/, '');
      await replyEphemeral(
        interaction,
        cardPayload({
          title: 'OBS & Live Web URLs',
          subtitle: 'Add Browser Sources (`1920x1080`) or share spectator links.',
          accentColor: 0x5865f2,
          blocks: [
            [
              `• **Studio Scene Builder:** \`${base}/studio\``,
              `• **Auto HUD:** \`${base}/overlay?mode=hud&cycle=12\``,
              `• **Bracket Overlay:** \`${base}/overlay?mode=bracket\``,
              `• **Standings Overlay:** \`${base}/overlay?mode=leaderboard&limit=16\``,
              `• **WWCD / Podium / Fraggers:** \`?mode=match_result\`, \`podium\`, \`fraggers\``,
              `• **Public Pages:** \`${base}/brackets\`, \`${base}/standings\`, \`${base}/casters\``,
              settings.streamUrl ? `• **Watch Link:** ${settings.streamUrl}` : ''
            ].filter(Boolean).join('\n')
          ],
          rows: [row(btn('settings:back', '← Settings', ButtonStyle.Primary), btn('s:home', '← Hub'))]
        })
      );
      return true;
    }

    if (id === 's:post_public') {
      if (!await requireStaff(interaction)) return true;
      const settings = await getGuildSettings(interaction.guildId);
      const rows = [];
      if (settings.publicChannelId) {
        rows.push(
          row(
            btn('public:post:schedule:configured', 'Schedule (Public Ch)', ButtonStyle.Primary),
            btn('public:post:standings:configured', 'Standings (Public Ch)', ButtonStyle.Primary),
            btn('public:post:brackets:configured', 'Brackets (Public Ch)', ButtonStyle.Success)
          )
        );
      }
      rows.push(
        row(
          btn('public:post:schedule:here', 'Schedule Here'),
          btn('public:post:standings:here', 'Standings Here'),
          btn('public:post:brackets:here', 'Brackets Here'),
          btn('s:home', '← Hub')
        )
      );
      await replyEphemeral(
        interaction,
        cardPayload({
          title: 'Post Public Board',
          subtitle: settings.publicChannelId ? `Public Channel: <#${settings.publicChannelId}>` : 'Public Channel unset — post here or configure in Bot Settings.',
          rows
        })
      );
      return true;
    }

    if (id.startsWith('public:post:')) {
      if (!await requireStaff(interaction)) return true;
      const [, , kind, target] = id.split(':');
      const result = await postPublicBoard(client, interaction.guildId, kind, null, target === 'here' ? interaction.channelId : null);
      await replyEphemeral(
        interaction,
        noticePayload(
          result.sent ? 'Board Posted' : 'Could Not Post',
          result.sent ? `Posted **${kind}** board to <#${result.channelId}>.` : result.reason,
          result.sent ? 0x23a55a : 0xf0b232,
          [row(btn('s:post_public', '← Post Board'), btn('s:home', '← Hub'))]
        )
      );
      return true;
    }

    return false;
  }

  async function handleSelect(interaction) {
    const id = interaction.customId;
    if (!id.startsWith('brackets:stage_select:') && !id.startsWith('settings:channel:') && !id.startsWith('settings:role:')) {
      return false;
    }

    await deferSmart(interaction);

    if (id.startsWith('brackets:stage_select:')) {
      const mode = id.slice('brackets:stage_select:'.length);
      const staffView = mode === 'staff';
      if (staffView && !await requireStaff(interaction)) return true;
      await replyEphemeral(interaction, await buildBracketsOverview(interaction.guildId, interaction.user.id, { stageId: interaction.values[0], staffView }));
      return true;
    }

    if (id.startsWith('settings:channel:')) {
      if (!await requireAdmin(interaction)) return true;
      const target = id.slice('settings:channel:'.length);
      const patch = target === 'staff' ? { staffChannelId: interaction.values[0] } : { publicChannelId: interaction.values[0] };
      await upsertGuildSettings(interaction.guildId, patch, interaction.user.id);
      await refreshPanels(client, interaction.guildId);
      await replyEphemeral(interaction, await buildSettingsPayload(interaction.guildId, 'channels'));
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
      await replyEphemeral(
        interaction,
        await buildSettingsPayload(interaction.guildId, 'roles', ['eliminated', 'bracket_viewer'].includes(target) ? 2 : 1)
      );
      return true;
    }

    return false;
  }

  async function handleModal(interaction) {
    const id = interaction.customId;
    if (!['modal:settings_rules', 'modal:settings_scoring', 'modal:settings_stream', 'modal:finish_tournament'].includes(id)) {
      return false;
    }

    await deferSmart(interaction);

    if (id === 'modal:settings_rules') {
      if (!await requireAdmin(interaction)) return true;
      const timezone = interaction.fields.getTextInputValue('timezone').trim();
      if (!DateTime.now().setZone(timezone).isValid) throw userError('Invalid IANA timezone (e.g. Asia/Kolkata).');
      const teamSize = intField(interaction.fields.getTextInputValue('team_size'), 'Players per team', 1, 8);
      const maxSubs = intField(interaction.fields.getTextInputValue('max_subs'), 'Max subs', 0, 4);
      const [tpmRaw, mpdRaw] = interaction.fields.getTextInputValue('lobby_defaults').split(',').map(x => x?.trim());
      const teamsPerMatch = intField(tpmRaw, 'Teams per match', 1, 25);
      const matchesPerDay = intField(mpdRaw, 'Matches per day', 1, 10);
      const nicknamePolicy = interaction.fields.getTextInputValue('nickname_policy').trim().toUpperCase();
      if (!['TAG_IGN', 'IGN'].includes(nicknamePolicy)) throw userError('Nickname policy must be TAG_IGN or IGN.');

      await upsertGuildSettings(interaction.guildId, { timezone, teamSize, maxSubs, teamsPerMatch, matchesPerDay, nicknamePolicy }, interaction.user.id);
      await refreshPanels(client, interaction.guildId);
      await replyEphemeral(interaction, await buildSettingsPayload(interaction.guildId, 'rules'));
      return true;
    }

    if (id === 'modal:settings_scoring') {
      if (!await requireAdmin(interaction)) return true;
      const killPointsPerKill = intField(interaction.fields.getTextInputValue('kill_points'), 'Kill points', 0, 20);
      const rawPts = interaction.fields.getTextInputValue('placement_points').split(',').map(x => Number.parseInt(x.trim(), 10));
      if (!rawPts.length || rawPts.length > 25 || rawPts.some(n => !Number.isFinite(n) || n < 0)) {
        throw userError('Placement points must be non-negative integers (up to 25).');
      }
      const mapRotation = interaction.fields.getTextInputValue('map_rotation').split(',').map(m => m.trim()).filter(Boolean).join(',');
      if (!mapRotation) throw userError('Provide at least one map name.');

      await upsertGuildSettings(interaction.guildId, { killPointsPerKill, placementPoints: rawPts, mapRotation }, interaction.user.id);
      await replyEphemeral(interaction, await buildSettingsPayload(interaction.guildId, 'rules'));
      return true;
    }

    if (id === 'modal:settings_stream') {
      if (!await requireAdmin(interaction)) return true;
      const raw = interaction.fields.getTextInputValue('stream_url').trim();
      if (raw && !/^https?:\/\/\S+$/i.test(raw)) throw userError('Stream URL must start with http:// or https://.');
      await upsertGuildSettings(interaction.guildId, { streamUrl: raw || null }, interaction.user.id);
      notifyBroadcastUpdate(interaction.guildId);
      await replyEphemeral(interaction, await buildSettingsPayload(interaction.guildId, 'channels'));
      return true;
    }

    if (id === 'modal:finish_tournament') {
      if (!await requireAdmin(interaction)) return true;
      if (interaction.fields.getTextInputValue('confirm').trim().toUpperCase() !== 'FINISH') {
        throw userError('Type FINISH to complete the tournament.');
      }
      const settings = await getGuildSettings(interaction.guildId);
      const finished = await tx(async c => {
        const trRes = await c.query(`SELECT * FROM tournaments WHERE guild_id = $1 AND status = 'ACTIVE' ORDER BY created_at DESC LIMIT 1 FOR UPDATE`, [interaction.guildId]);
        const tournament = trRes.rows[0];
        if (!tournament) throw userError('No active tournament to finish.');
        const stRes = await c.query(`SELECT * FROM stages WHERE tournament_id = $1 ORDER BY round_number DESC LIMIT 1`, [tournament.id]);
        const finalStage = stRes.rows[0] || null;
        const finalStandings = finalStage ? await standingsRows(finalStage.id, tournament.id, c, finalStage.round_number) : [];
        await c.query(`UPDATE stages SET status = 'COMPLETED' WHERE tournament_id = $1 AND status = 'ACTIVE'`, [tournament.id]);
        await c.query(`UPDATE tournaments SET status = 'COMPLETED' WHERE id = $1`, [tournament.id]);
        await audit({
          guildId: interaction.guildId,
          actorId: interaction.user.id,
          action: 'TOURNAMENT_COMPLETED',
          entityType: 'tournament',
          entityId: tournament.id,
          after: { top3: finalStandings.slice(0, 3).map(r => r.tag) }
        }, c);
        return { tournament, finalStage, finalStandings };
      });

      if (settings.autoAnnounce && settings.publicChannelId) {
        const channel = await client.channels.fetch(settings.publicChannelId).catch(() => null);
        if (channel?.isTextBased()) {
          await channel.send(buildPublicChampionBoard(finished.tournament, finished.finalStage, finished.finalStandings)).catch(() => {});
        }
      }
      await refreshPanels(client, interaction.guildId);
      notifyBroadcastUpdate(interaction.guildId);
      const champion = finished.finalStandings[0]
        ? `Winner: **[${finished.finalStandings[0].tag}] ${finished.finalStandings[0].name}** (${finished.finalStandings[0].cumulative_points} pts)`
        : 'No standings recorded.';
      await replyEphemeral(interaction, noticePayload(`Finished — ${finished.tournament.name}`, champion, 0x23a55a, [row(btn('s:home', '← Hub'))]));
      return true;
    }

    return false;
  }

  return {
    buildSettingsPayload,
    handlePanelCommand,
    handleButton,
    handleSelect,
    handleModal
  };
}
