import {
  ActionRowBuilder,
  ButtonStyle,
  ContainerBuilder,
  MessageFlags,
  SeparatorSpacingSize,
  TextDisplayBuilder
} from 'discord.js';

import { one } from '../db.js';
import { getGuildSettings } from '../settings.js';
import { activeStage, activeTournament, btn, embed, row, truncate } from '../shared.js';

function nextStepHint(stats) {
  if (!stats.tournament) {
    return 'Admin: click **New Event** to start an active tournament & Round 1.';
  }
  if (stats.pendingVerifications > 0) {
    return `Mod: open **Verify Queue** to review **${stats.pendingVerifications}** pending player(s).`;
  }
  if (stats.pendingForms > 0) {
    return `Mod: open **Form Queue** to review **${stats.pendingForms}** Google Form entry.`;
  }
  if (stats.lockedTeams === 0) {
    return 'Players: verify BGMI ID, create teams, and click **Finalize Roster**.';
  }
  if (stats.draftMatches === 0 && stats.publishedMatches === 0) {
    return `Mod: **${stats.lockedTeams}** team(s) locked! Click **Plan Lobbies** to build matches.`;
  }
  if (stats.draftMatches > 0) {
    return `Mod: check **Brackets**, then click **Publish Day** for **${stats.draftMatches}** draft match(es).`;
  }
  if (stats.missingCredentials > 0) {
    return `Mod: click **Room ID/Pass** to enter credentials for **${stats.missingCredentials}** match(es).`;
  }
  if (stats.draftResults > 0) {
    return `Mod: click **Publish Scores** to release **${stats.draftResults}** draft result set(s).`;
  }
  return 'Mod: click **Upload Scores** after matches, or Admin: click **Next Round** when stage ends.';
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
       WHERE status = 'PENDING' AND (guild_id = $1 OR guild_id IS NULL)`,
      [guildId]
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
    ? `**Event:** ${tournament.name} • **Stage:** ${stage ? `${stage.name} (Round ${stage.round_number})` : 'Preparing'}\n-# Squad size: ${tournament.team_size} + ${tournament.max_subs} sub(s) • Match name: \`${tournament.nickname_policy}\``
    : `**No active tournament right now.**\n-# You can still verify your BGMI ID now so you are ready when registration opens.`;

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
        '### 1️⃣ Register & Form Squad\n-# Verify BGMI UID -> wait for staff approval -> Create or Join a team.'
      )
    )
    .addActionRowComponents(
      new ActionRowBuilder().addComponents(
        btn('m:verify', 'Verify BGMI ID', ButtonStyle.Primary),
        btn('m:create_team', 'Create Team', ButtonStyle.Primary),
        btn('m:my_team', 'My Team', ButtonStyle.Secondary),
        btn('m:guide', 'How to Join', ButtonStyle.Secondary)
      )
    )
    .addSeparatorComponents(s => s.setSpacing(SeparatorSpacingSize.Small))
    .addTextDisplayComponents(
      new TextDisplayBuilder().setContent(
        '### 2️⃣ Match Day & Standings\n-# Room ID & Password appear privately inside **My Schedule** once published.'
      )
    )
    .addActionRowComponents(
      new ActionRowBuilder().addComponents(
        btn('m:my_schedule', 'My Schedule', ButtonStyle.Success),
        btn('m:my_results', 'My Results', ButtonStyle.Secondary),
        btn('m:standings', 'Standings', ButtonStyle.Secondary),
        btn('m:brackets', 'Brackets', ButtonStyle.Secondary)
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
    ? `**Event:** ${stats.tournament.name} • **Stage:** ${stats.stage ? `${stats.stage.name} (Round ${stats.stage.round_number})` : 'None'}`
    : '**Event:** None active — Admin: click **New Event** below.';

  const counters = [
    `Pending Verify: **${stats.pendingVerifications}**`,
    `Locked Teams: **${stats.lockedTeams}** (Draft: ${stats.draftTeams})`,
    `Matches: **${stats.publishedMatches}** Live / **${stats.draftMatches}** Draft`,
    `Draft Scores: **${stats.draftResults}**`
  ].join(' • ');

  const channelSummary = [
    `Staff Ch: ${settings.staffChannelId ? `<#${settings.staffChannelId}>` : '_Unset_'}`,
    `Public Ch: ${settings.publicChannelId ? `<#${settings.publicChannelId}>` : '_Unset_'}`,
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
        '### 1️⃣ Players & Teams\n-# **Mod:** Verify Queue, Form Queue • **Admin:** Manage Teams, New Event'
      )
    )
    .addActionRowComponents(
      new ActionRowBuilder().addComponents(
        btn('s:verification_queue', 'Verify Queue', ButtonStyle.Primary),
        btn('s:import_queue', 'Form Queue', ButtonStyle.Secondary),
        btn('s:manage_teams', 'Manage Teams', ButtonStyle.Secondary),
        btn('s:create_tournament', 'New Event', ButtonStyle.Primary)
      )
    )
    .addSeparatorComponents(s => s.setSpacing(SeparatorSpacingSize.Small))
    .addTextDisplayComponents(
      new TextDisplayBuilder().setContent(
        '### 2️⃣ Lobbies & Room Passwords\n-# **Mod:** Plan Lobbies -> check Brackets -> Publish Day -> Room ID/Pass • **Admin:** Edit Matches'
      )
    )
    .addActionRowComponents(
      new ActionRowBuilder().addComponents(
        btn('s:generate_day_plan', 'Plan Lobbies', ButtonStyle.Primary),
        btn('s:publish_schedule', 'Publish Day', ButtonStyle.Success),
        btn('s:lobby_credentials', 'Room ID/Pass', ButtonStyle.Secondary),
        btn('s:edit_matches', 'Edit Matches', ButtonStyle.Secondary)
      )
    )
    .addSeparatorComponents(s => s.setSpacing(SeparatorSpacingSize.Small))
    .addTextDisplayComponents(
      new TextDisplayBuilder().setContent(
        '### 3️⃣ Scores & Brackets\n-# **Mod:** Upload Scores, Publish Scores, Brackets • **Admin:** Next Round, Fix Scores'
      )
    )
    .addActionRowComponents(
      new ActionRowBuilder().addComponents(
        btn('s:upload_results', 'Upload Scores', ButtonStyle.Primary),
        btn('s:publish_results', 'Publish Scores', ButtonStyle.Success),
        btn('s:brackets', 'Brackets', ButtonStyle.Secondary),
        btn('s:advance_bracket', 'Next Round', ButtonStyle.Danger),
        btn('s:amend_results', 'Fix Scores', ButtonStyle.Secondary)
      )
    )
    .addSeparatorComponents(s => s.setSpacing(SeparatorSpacingSize.Small))
    .addTextDisplayComponents(
      new TextDisplayBuilder().setContent(
        '### ⚙️ Announcements, Settings & Help\n-# New to the bot? Click **Staff Guide** for a 5-step interactive walkthrough.'
      )
    )
    .addActionRowComponents(
      new ActionRowBuilder().addComponents(
        btn('s:post_public', 'Post Board', ButtonStyle.Secondary),
        btn('s:settings', 'Bot Settings', ButtonStyle.Secondary),
        btn('s:audit_log', 'Audit Log', ButtonStyle.Secondary),
        btn('s:guide', 'Staff Guide', ButtonStyle.Primary),
        btn('s:refresh', 'Refresh', ButtonStyle.Secondary)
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

const STAFF_GUIDE_PAGES = [
  {
    title: 'Step 1 / 5 — Initial Setup (Admin)',
    color: 0x5865f2,
    desc: 'Do this once before players register (requires **Manage Server** permission).',
    fields: [
      {
        name: '1. Configure Bot Settings',
        value: 'Click **Bot Settings** -> choose **Staff Channel** (reminders/alerts), **Public Announcements Channel** (schedules & standings), and your Discord **Roles** (`Mod`, `Verified`, `Qualified`, `Eliminated`, `Bracket Viewer`).'
      },
      {
        name: '2. Post Panels Separately',
        value: 'Run `/panel type:Member Panel only` inside your public tournament channel, and `/panel type:Staff Control Center only` inside your private staff channel.'
      },
      {
        name: '3. Start the Tournament',
        value: 'Click **New Event** -> enter tournament name, team size (e.g. `4`), max subs (`1`), nickname policy (`TAG_IGN`), and Stage 1 name (`Qualifiers`).'
      }
    ]
  },
  {
    title: 'Step 2 / 5 — Approving Players & Teams (Mod)',
    color: 0x23a55a,
    desc: 'Mods approve player IDs while captains build & lock squads.',
    fields: [
      {
        name: '1. Review Players (`Verify Queue`)',
        value: 'When players click **Verify BGMI ID**, click **Verify Queue** and pick **Approve** or **Reject**. Approved players automatically get the `Verified` role.'
      },
      {
        name: '2. Wait for Captains to Lock Rosters',
        value: 'Captains click **Create Team**, invite verified teammates, and click **Finalize Roster -> Confirm Lock**. The bot creates `TEAM | <TAG>` and updates nicknames.'
      },
      {
        name: '3. Fix Mistakes (`Manage Teams` — Admin)',
        value: 'Need to unlock a squad, kick a player, disband a duplicate team, or manually approve someone? Click **Manage Teams**.'
      }
    ]
  },
  {
    title: 'Step 3 / 5 — Lobbies & Room Passwords (Mod)',
    color: 0xf0b232,
    desc: 'Generate lobbies safely as DRAFT first, check them, then publish.',
    fields: [
      {
        name: '1. Build Lobbies (`Plan Lobbies`)',
        value: 'Enter Date (`YYYY-MM-DD`), Start Time (`19:00`), and Mode:\n• **SPLIT** = reshuffles lobbies per match (recommended for 40+ teams).\n• **FIXED** = same teams stay in Lobby A/B/C for all matches that day.'
      },
      {
        name: '2. Inspect Lobbies (`Brackets`)',
        value: 'Click **Brackets** on the Staff Panel to inspect every lobby (`Lobby A`, `Lobby B`...) and all assigned teams before players see them.'
      },
      {
        name: '3. Publish & Enter Room (`Publish Day` -> `Room ID/Pass`)',
        value: 'Click **Publish Day** (type `PUBLISH`), then **Room ID/Pass** for each match. Players view their private Room ID & Password inside **My Schedule**.'
      }
    ]
  },
  {
    title: 'Step 4 / 5 — Scores & Next Round (Mod -> Admin)',
    color: 0x38bdf8,
    desc: 'Upload match results, publish standings, and advance top teams.',
    fields: [
      {
        name: '1. Upload Results (`Upload Scores`)',
        value: 'Pick a published match and paste **one line per team** in `TAG,rank,kills` format:\n```text\nNXG,1,12\nSOUL,2,8\nGODL,3,5\n```'
      },
      {
        name: '2. Publish (`Publish Scores`)',
        value: 'Review the draft preview, then click **Publish Scores**. If `Auto-Post` is ON, standings post automatically to your Public Channel.'
      },
      {
        name: '3. Advance (`Next Round` — Admin)',
        value: 'When the stage ends, Admin clicks **Next Round**, enters how many teams qualify (`top_n`), names the next stage (`Semifinals`), and types `ADVANCE`.'
      }
    ]
  },
  {
    title: 'Step 5 / 5 — Fixing Mistakes & Cheat Sheet',
    color: 0xf23f43,
    desc: 'Quick fixes without touching code or the database.',
    fields: [
      {
        name: 'Wrong score published?',
        value: 'Admin clicks **Fix Scores**, selects the match, edits the pre-filled CSV rows, and types `AMEND`. Old & new scores are saved in **Audit Log**.'
      },
      {
        name: 'Wrong match time or cancelled lobby?',
        value: 'Admin clicks **Edit Matches** to reschedule date/time or delete a match.'
      },
      {
        name: 'Role/Nickname warning in Staff Channel?',
        value: 'Open **Server Settings -> Roles** and drag the **NGF bot** role **ABOVE** `Verified`, `Qualified`, `Eliminated`, and `Bracket Viewer` (server owners cannot be renamed by Discord bots).'
      },
      {
        name: 'Animated Web Guide',
        value: 'For an animated visual walkthrough + CSV score tester, open `docs/staff-guide.html` in any browser!'
      }
    ]
  }
];

export function buildStaffGuidePayload(page = 1) {
  const safePage = Math.max(1, Math.min(STAFF_GUIDE_PAGES.length, Number(page) || 1));
  const data = STAFF_GUIDE_PAGES[safePage - 1];

  const guide = embed(data.title, data.desc, data.color).addFields(data.fields);

  const navButtons = [
    btn(
      `s:guide_page:${safePage - 1}`,
      '← Prev',
      ButtonStyle.Secondary,
      safePage <= 1
    ),
    btn(
      `s:guide_page:${safePage + 1}`,
      'Next →',
      ButtonStyle.Primary,
      safePage >= STAFF_GUIDE_PAGES.length
    ),
    btn('s:guide_page:1', '1', safePage === 1 ? ButtonStyle.Success : ButtonStyle.Secondary),
    btn('s:guide_page:3', '3', safePage === 3 ? ButtonStyle.Success : ButtonStyle.Secondary),
    btn('s:guide_page:5', '5', safePage === 5 ? ButtonStyle.Success : ButtonStyle.Secondary)
  ];

  return { embeds: [guide], components: [row(...navButtons)] };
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
