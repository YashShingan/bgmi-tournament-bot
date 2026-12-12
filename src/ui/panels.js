import {
  ActionRowBuilder,
  ButtonStyle,
  ContainerBuilder,
  MessageFlags,
  SeparatorSpacingSize,
  TextDisplayBuilder
} from 'discord.js';

import { one, q } from '../db.js';
import { getGuildSettings } from '../settings.js';
import { activeStage, activeTournament, btn, embed, truncate } from '../shared.js';

function nextStepHint(stats) {
  if (!stats.tournament) {
    return 'Click **Create Tournament** (Admin) to start an active event and Round 1.';
  }
  if (stats.pendingVerifications > 0) {
    return `Open **Verification Queue** to review **${stats.pendingVerifications}** pending player(s).`;
  }
  if (stats.pendingForms > 0) {
    return `Open **Import Queue** to review **${stats.pendingForms}** Google Form submission(s).`;
  }
  if (stats.lockedTeams === 0) {
    return 'Wait for verified captains to create teams and click **Finalize Roster**.';
  }
  if (stats.draftMatches === 0 && stats.publishedMatches === 0) {
    return `You have **${stats.lockedTeams}** locked team(s). Click **Generate Day Plan** to build lobbies.`;
  }
  if (stats.draftMatches > 0) {
    return `Review **View Brackets**, then click **Publish Schedule** for **${stats.draftMatches}** draft match(es).`;
  }
  if (stats.missingCredentials > 0) {
    return `Click **Lobby Credentials** to enter Room ID & Password for **${stats.missingCredentials}** match(es).`;
  }
  if (stats.draftResults > 0) {
    return `Click **Publish Results** to release **${stats.draftResults}** draft result set(s).`;
  }
  return 'Use **Upload Results** after matches finish, or **Advance Bracket** (Admin) when the stage ends.';
}

async function fetchGuildLiveStats(guildId) {
  const tournament = await activeTournament(guildId);
  const stage = tournament ? await activeStage(tournament.id) : null;

  const [verifRow, formsRow] = await Promise.all([
    one(
      `SELECT COUNT(*)::int AS cnt FROM players
       WHERE guild_id = $1 AND verification_status = 'PENDING'`,
      [guildId]
    ),
    one(
      `SELECT COUNT(*)::int AS cnt FROM pending_registrations
       WHERE status = 'PENDING'`
    )
  ]);

  let lockedTeams = 0;
  let draftTeams = 0;
  let draftMatches = 0;
  let publishedMatches = 0;
  let missingCredentials = 0;
  let draftResults = 0;

  if (tournament) {
    const teamStats = await one(
      `SELECT
         COUNT(*) FILTER (WHERE roster_locked = TRUE)::int AS locked_cnt,
         COUNT(*) FILTER (WHERE roster_locked = FALSE)::int AS draft_cnt
       FROM teams
       WHERE tournament_id = $1`,
      [tournament.id]
    );
    lockedTeams = teamStats?.locked_cnt || 0;
    draftTeams = teamStats?.draft_cnt || 0;
  }

  if (stage) {
    const matchStats = await one(
      `SELECT
         COUNT(*) FILTER (WHERE status = 'DRAFT')::int AS draft_cnt,
         COUNT(*) FILTER (WHERE status = 'PUBLISHED')::int AS pub_cnt,
         COUNT(*) FILTER (WHERE status = 'PUBLISHED' AND (room_id IS NULL OR room_password IS NULL))::int AS missing_cred_cnt
       FROM matches
       WHERE stage_id = $1`,
      [stage.id]
    );
    draftMatches = matchStats?.draft_cnt || 0;
    publishedMatches = matchStats?.pub_cnt || 0;
    missingCredentials = matchStats?.missing_cred_cnt || 0;

    const resultStats = await one(
      `SELECT COUNT(DISTINCT r.match_id)::int AS cnt
       FROM results r
       JOIN matches m ON m.id = r.match_id
       WHERE m.stage_id = $1 AND r.status = 'DRAFT'`,
      [stage.id]
    );
    draftResults = resultStats?.cnt || 0;
  }

  return {
    tournament,
    stage,
    pendingVerifications: verifRow?.cnt || 0,
    pendingForms: formsRow?.cnt || 0,
    lockedTeams,
    draftTeams,
    draftMatches,
    publishedMatches,
    missingCredentials,
    draftResults
  };
}

/**
 * Build the Components v2 Member Panel payload.
 */
export async function buildMemberPanelPayload(guildId) {
  const tournament = await activeTournament(guildId);
  const stage = tournament ? await activeStage(tournament.id) : null;

  const statusText = tournament
    ? `**Active Event:** ${tournament.name} • **Stage:** ${stage ? `${stage.name} (Round ${stage.round_number})` : 'Preparing'}\n-# Roster rule: ${tournament.team_size} players + up to ${tournament.max_subs} sub(s) • Match name format: \`${tournament.nickname_policy}\``
    : `**No active tournament right now.**\n-# Staff will open registration shortly — you can still verify your BGMI ID ahead of time.`;

  const container = new ContainerBuilder()
    .setAccentColor(0x5865f2)
    .addTextDisplayComponents(
      new TextDisplayBuilder().setContent(
        `# BGMI Tournament Hub\n${truncate(statusText, 900)}`
      )
    )
    .addSeparatorComponents(s => s.setSpacing(SeparatorSpacingSize.Small))
    .addTextDisplayComponents(
      new TextDisplayBuilder().setContent(
        '### 1️⃣ Register & Squad Up\n-# Verify your BGMI UID once, get approved by staff, then create or join a locked team.'
      )
    )
    .addActionRowComponents(
      new ActionRowBuilder().addComponents(
        btn('m:verify', 'Verify BGMI ID', ButtonStyle.Primary),
        btn('m:create_team', 'Create Team', ButtonStyle.Primary),
        btn('m:my_team', 'My Team', ButtonStyle.Secondary)
      )
    )
    .addSeparatorComponents(s => s.setSpacing(SeparatorSpacingSize.Small))
    .addTextDisplayComponents(
      new TextDisplayBuilder().setContent(
        '### 2️⃣ Match Day, Lobby Cards & Standings\n-# Room ID & Password appear privately inside **My Schedule** once published.'
      )
    )
    .addActionRowComponents(
      new ActionRowBuilder().addComponents(
        btn('m:my_schedule', 'My Schedule', ButtonStyle.Success),
        btn('m:my_results', 'My Results', ButtonStyle.Secondary),
        btn('m:standings', 'Standings', ButtonStyle.Secondary),
        btn('m:brackets', 'Brackets', ButtonStyle.Secondary)
      )
    )
    .addActionRowComponents(
      new ActionRowBuilder().addComponents(
        btn('m:guide', 'How to Join (Guide)', ButtonStyle.Secondary)
      )
    );

  return {
    components: [container],
    flags: MessageFlags.IsComponentsV2
  };
}

/**
 * Build the Components v2 Guided Staff Control Center payload.
 */
export async function buildStaffPanelPayload(guildId) {
  const stats = await fetchGuildLiveStats(guildId);
  const settings = await getGuildSettings(guildId);

  const eventSummary = stats.tournament
    ? `**Tournament:** ${stats.tournament.name} • **Stage:** ${stats.stage ? `${stats.stage.name} (Round ${stats.stage.round_number})` : 'None'}`
    : '**Tournament:** None active — click **Create Tournament** to begin.';

  const counters = [
    `Pending Verifications: **${stats.pendingVerifications}**`,
    `Locked Teams: **${stats.lockedTeams}** (Draft: ${stats.draftTeams})`,
    `Matches: **${stats.publishedMatches}** Published / **${stats.draftMatches}** Draft`,
    `Draft Results: **${stats.draftResults}**`
  ].join(' • ');

  const channelSummary = [
    `Public Channel: ${settings.publicChannelId ? `<#${settings.publicChannelId}>` : '_Not set (Bot Settings)_'}`,
    `Auto-Post: **${settings.autoAnnounce ? 'ON' : 'OFF'}**`
  ].join(' • ');

  const headerText = [
    '# BGMI Staff Control Center',
    eventSummary,
    counters,
    `-# ${channelSummary}`,
    `➡️ **Next Step:** ${nextStepHint(stats)}`
  ].join('\n');

  const container = new ContainerBuilder()
    .setAccentColor(0xf0b232)
    .addTextDisplayComponents(
      new TextDisplayBuilder().setContent(truncate(headerText, 1800))
    )
    .addSeparatorComponents(s => s.setSpacing(SeparatorSpacingSize.Small))
    .addTextDisplayComponents(
      new TextDisplayBuilder().setContent(
        '### 1️⃣ Players & Teams\n-# Mods approve queues. Admins (Manage Server) create tournaments or unlock/disband teams.'
      )
    )
    .addActionRowComponents(
      new ActionRowBuilder().addComponents(
        btn('s:verification_queue', 'Verification Queue', ButtonStyle.Primary),
        btn('s:import_queue', 'Import Queue', ButtonStyle.Secondary),
        btn('s:manage_teams', 'Manage Teams (Admin)', ButtonStyle.Secondary),
        btn('s:create_tournament', 'Create Tournament (Admin)', ButtonStyle.Primary)
      )
    )
    .addSeparatorComponents(s => s.setSpacing(SeparatorSpacingSize.Small))
    .addTextDisplayComponents(
      new TextDisplayBuilder().setContent(
        '### 2️⃣ Schedule & Room Credentials\n-# Generate lobbies, inspect them in View Brackets, then publish and enter Room ID/Password.'
      )
    )
    .addActionRowComponents(
      new ActionRowBuilder().addComponents(
        btn('s:generate_day_plan', 'Generate Day Plan', ButtonStyle.Primary),
        btn('s:publish_schedule', 'Publish Schedule', ButtonStyle.Success),
        btn('s:lobby_credentials', 'Lobby Credentials', ButtonStyle.Secondary),
        btn('s:edit_matches', 'Edit Matches (Admin)', ButtonStyle.Secondary)
      )
    )
    .addSeparatorComponents(s => s.setSpacing(SeparatorSpacingSize.Small))
    .addTextDisplayComponents(
      new TextDisplayBuilder().setContent(
        '### 3️⃣ Results & Brackets\n-# Upload CSV results (`TAG,rank,kills`), publish to players, and advance top N teams.'
      )
    )
    .addActionRowComponents(
      new ActionRowBuilder().addComponents(
        btn('s:upload_results', 'Upload Results', ButtonStyle.Primary),
        btn('s:publish_results', 'Publish Results', ButtonStyle.Success),
        btn('s:brackets', 'View Brackets', ButtonStyle.Secondary),
        btn('s:advance_bracket', 'Advance Bracket (Admin)', ButtonStyle.Danger),
        btn('s:amend_results', 'Amend Results (Admin)', ButtonStyle.Secondary)
      )
    )
    .addSeparatorComponents(s => s.setSpacing(SeparatorSpacingSize.Small))
    .addTextDisplayComponents(
      new TextDisplayBuilder().setContent(
        '### ⚙️ Announcements, Settings & Help\n-# Configure roles/channels/scoring inside Discord without touching code or .env.'
      )
    )
    .addActionRowComponents(
      new ActionRowBuilder().addComponents(
        btn('s:post_public', 'Post Public Board', ButtonStyle.Secondary),
        btn('s:settings', 'Bot Settings (Admin)', ButtonStyle.Secondary),
        btn('s:audit_log', 'Audit Log', ButtonStyle.Secondary),
        btn('s:guide', 'Staff Guide', ButtonStyle.Secondary),
        btn('s:refresh', 'Refresh Panel', ButtonStyle.Secondary)
      )
    );

  return {
    components: [container],
    flags: MessageFlags.IsComponentsV2,
    allowedMentions: { parse: [] }
  };
}

/**
 * Silently update stored Member and Staff panels when state changes.
 */
export async function refreshPanels(client, guildId) {
  if (!client?.isReady() || !guildId) return;
  const settings = await getGuildSettings(guildId);

  const targets = [
    {
      channelId: settings.panelStaffChannelId,
      messageId: settings.panelStaffMessageId,
      build: () => buildStaffPanelPayload(guildId)
    },
    {
      channelId: settings.panelMemberChannelId,
      messageId: settings.panelMemberMessageId,
      build: () => buildMemberPanelPayload(guildId)
    }
  ];

  for (const target of targets) {
    if (!target.channelId || !target.messageId) continue;
    try {
      const channel = await client.channels.fetch(target.channelId).catch(() => null);
      if (!channel?.isTextBased()) continue;
      const message = await channel.messages.fetch(target.messageId).catch(() => null);
      if (!message) continue;
      const payload = await target.build();
      await message.edit(payload);
    } catch {
      // Panel message may have been deleted or lack edit permission.
    }
  }
}

export function buildStaffGuidePayload() {
  const guide = embed(
    'Staff Quick Guide (No Code Needed)',
    'Follow these steps in order for every tournament:'
  ).addFields(
    {
      name: '1. Setup (Admin — Manage Server)',
      value: '• Open **Bot Settings (Admin)** to pick Staff/Public channels, Discord roles, scoring points, and team size.\n• Click **Create Tournament (Admin)** to open a new tournament + Stage 1.'
    },
    {
      name: '2. Approve Players & Teams (Mod)',
      value: '• Click **Verification Queue** to approve or reject players who submitted their BGMI UID & IGN.\n• Wait for captains to create teams and click **Finalize Roster**.\n• Admins can fix mistakes anytime with **Manage Teams (Admin)** (Unlock / Remove / Disband / Override).'
    },
    {
      name: '3. Schedule & Lobbies (Mod)',
      value: '• Click **Generate Day Plan** (`SPLIT` groups 20 teams per lobby; `FIXED` keeps same lobbies across matches).\n• Click **View Brackets** to inspect every lobby and slotted team.\n• Click **Publish Schedule** (type `PUBLISH`), then **Lobby Credentials** to enter Room ID & Password.'
    },
    {
      name: '4. Results & Next Round (Mod -> Admin)',
      value: '• Click **Upload Results** (`TAG,rank,kills` one per line), then **Publish Results**.\n• Need to fix a typo after publishing? Admins can use **Amend Results (Admin)**.\n• When a stage finishes, Admins click **Advance Bracket (Admin)** to qualify Top N teams.'
    },
    {
      name: '5. Public Announcements',
      value: '• If **Public Channel** + **Auto-Post** are enabled in **Bot Settings**, Schedule/Results/Bracket updates post automatically. You can also click **Post Public Board** anytime.'
    }
  );

  return { embeds: [guide], components: [] };
}

export function buildPlayerGuidePayload() {
  const guide = embed(
    'How to Join & Play — Player Guide',
    'Complete these steps inside Discord:'
  ).addFields(
    {
      name: 'Step 1 — Verify Your BGMI ID',
      value: 'Click **Verify BGMI ID** and enter your numeric BGMI UID and exact in-game name (IGN). Wait for staff approval.'
    },
    {
      name: 'Step 2 — Form or Join a Team',
      value: 'Your team captain clicks **Create Team**, invites verified teammates from the dropdown, and teammates click **Accept** (in DMs or via **My Team**).'
    },
    {
      name: 'Step 3 — Lock Roster',
      value: 'Your captain clicks **Finalize Roster -> Confirm Lock**. The bot assigns your `TEAM | TAG` role and sets your tournament nickname.'
    },
    {
      name: 'Step 4 — Match Day Lobby Card',
      value: 'Click **My Schedule** and select your match to see your private **Room ID**, **Password**, **Slot**, and **Expected Match Name**.'
    },
    {
      name: 'Step 5 — Results & Brackets',
      value: 'Use **My Results**, **Standings**, and **Brackets** anytime to check published scores and lobby groupings.'
    }
  );

  return { embeds: [guide], components: [] };
}
