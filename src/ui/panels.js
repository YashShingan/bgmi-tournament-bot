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

/**
 * Determine the single highest-priority next action for the guided Staff Hub.
 */
export function resolveNextStaffAction(stats, settings) {
  if (!settings?.staffChannelId || !settings?.publicChannelId) {
    return {
      label: 'Configure Channels',
      actionId: 's:settings',
      isModal: false,
      summary: 'Admin: pick Staff & Public Announcements channels in Bot Settings.'
    };
  }
  if (!stats.tournament) {
    return {
      label: 'New Event',
      actionId: 's:create_tournament',
      isModal: true,
      summary: 'Admin: click Run Next Step to start your tournament & Round 1.'
    };
  }
  if (stats.pendingVerifications > 0) {
    return {
      label: `Verify Queue (${stats.pendingVerifications})`,
      actionId: 's:verification_queue',
      isModal: false,
      summary: `Mod: review ${stats.pendingVerifications} pending player BGMI ID(s).`
    };
  }
  if (stats.pendingForms > 0) {
    return {
      label: `Form Queue (${stats.pendingForms})`,
      actionId: 's:import_queue',
      isModal: false,
      summary: `Mod: review ${stats.pendingForms} queued Google Form registration(s).`
    };
  }
  if (stats.lockedTeams === 0) {
    return {
      label: 'Players & Teams',
      actionId: 's:phase:players',
      isModal: false,
      summary: 'Wait for verified captains to create teams and click Finalize Roster.'
    };
  }
  if (stats.draftMatches === 0 && stats.publishedMatches === 0) {
    return {
      label: 'Plan Lobbies',
      actionId: 's:generate_day_plan',
      isModal: true,
      summary: `Mod: ${stats.lockedTeams} locked team(s) ready — build match lobbies next.`
    };
  }
  if (stats.draftMatches > 0) {
    return {
      label: `Publish Day (${stats.draftMatches})`,
      actionId: 's:publish_schedule',
      isModal: true,
      summary: `Mod: check Brackets diagram, then publish ${stats.draftMatches} draft match(es).`
    };
  }
  if (stats.missingCredentials > 0) {
    return {
      label: `Room ID/Pass (${stats.missingCredentials})`,
      actionId: 's:lobby_credentials',
      isModal: false,
      summary: `Mod: set Room ID & Password for ${stats.missingCredentials} live match(es).`
    };
  }
  if (stats.draftResults > 0) {
    return {
      label: `Publish Scores (${stats.draftResults})`,
      actionId: 's:publish_results',
      isModal: false,
      summary: `Mod: review & publish ${stats.draftResults} draft match result(s).`
    };
  }
  return {
    label: 'Scores & Brackets',
    actionId: 's:phase:scores',
    isModal: false,
    summary: 'Mod: upload match CSV scores after games finish, or Admin: Advance Round.'
  };
}

function buildProgressStrip(stats, settings) {
  const setupDone = Boolean(settings.staffChannelId && settings.publicChannelId && stats.tournament);
  const playersDone = stats.lockedTeams > 0;
  const lobbiesDone = stats.publishedMatches > 0 && stats.missingCredentials === 0;
  const scoresDone = stats.publishedResults > 0;
  const bracketDone = (stats.stage?.roundNumber || 1) > 1;

  const s1 = setupDone ? '✅ Setup' : '🔄 Setup';
  const s2 = playersDone ? '✅ Players' : stats.tournament ? '🔄 Players' : '⏳ Players';
  const s3 = lobbiesDone ? '✅ Lobbies' : (stats.draftMatches > 0 || stats.publishedMatches > 0) ? '🔄 Lobbies' : '⏳ Lobbies';
  const s4 = scoresDone ? '✅ Scores' : (stats.draftResults > 0 || stats.publishedMatches > 0) ? '🔄 Scores' : '⏳ Scores';
  const s5 = bracketDone ? '✅ Bracket' : '⏳ Bracket';

  return `${s1}  ➔  ${s2}  ➔  ${s3}  ➔  ${s4}  ➔  ${s5}`;
}

export async function fetchGuildLiveStats(guildId) {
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
  let publishedResults = 0;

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
      `SELECT
         COUNT(DISTINCT r.match_id) FILTER (WHERE r.status = 'DRAFT')::int AS draft_cnt,
         COUNT(DISTINCT r.match_id) FILTER (WHERE r.status = 'PUBLISHED')::int AS pub_cnt
       FROM results r
       JOIN matches m ON m.id = r.match_id
       WHERE m.stage_id = $1`,
      [stage.id]
    );
    draftResults = resultStats?.draft_cnt || 0;
    publishedResults = resultStats?.pub_cnt || 0;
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
    draftResults,
    publishedResults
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
        btn('m:brackets', 'Brackets & Diagram', ButtonStyle.Secondary)
      )
    );

  return {
    components: [container],
    flags: MessageFlags.IsComponentsV2
  };
}

/**
 * Build the Slim Guided Components v2 Staff Control Center (6 focused buttons across 2 rows).
 */
export async function buildStaffPanelPayload(guildId) {
  const [stats, settings] = await Promise.all([
    fetchGuildLiveStats(guildId),
    getGuildSettings(guildId)
  ]);

  const nextAction = resolveNextStaffAction(stats, settings);
  const progressStrip = buildProgressStrip(stats, settings);

  const eventSummary = stats.tournament
    ? `**Event:** ${stats.tournament.name} • **Stage:** ${stats.stage ? `${stats.stage.name} (Round ${stats.stage.round_number})` : 'None'}`
    : '**Event:** None active yet.';

  const counters = [
    `Verify: **${stats.pendingVerifications}**`,
    `Teams: **${stats.lockedTeams}** locked`,
    `Matches: **${stats.publishedMatches}** live / **${stats.draftMatches}** draft`,
    `Draft Scores: **${stats.draftResults}**`
  ].join(' • ');

  const headerText = [
    '# BGMI Staff Control Center',
    progressStrip,
    eventSummary,
    counters,
    `➡️ **Next Step:** ${nextAction.summary}`,
    '-# Click **▶ Run Next** or open one of the 4 private workspaces below (only visible to you).'
  ].join('\n');

  const container = new ContainerBuilder()
    .setAccentColor(0xf0b232)
    .addTextDisplayComponents(
      new TextDisplayBuilder().setContent(truncate(headerText, 1800))
    )
    .addSeparatorComponents(s => s.setSpacing(SeparatorSpacingSize.Small))
    .addActionRowComponents(
      new ActionRowBuilder().addComponents(
        btn('s:next_step', truncate(`▶ ${nextAction.label}`, 36), ButtonStyle.Success),
        btn('s:phase:setup', '1. Setup', ButtonStyle.Secondary),
        btn('s:phase:players', '2. Players', ButtonStyle.Secondary)
      )
    )
    .addActionRowComponents(
      new ActionRowBuilder().addComponents(
        btn('s:phase:lobbies', '3. Lobbies', ButtonStyle.Secondary),
        btn('s:phase:scores', '4. Scores & Bracket', ButtonStyle.Secondary),
        btn('s:guide', '📖 Interactive Guide', ButtonStyle.Primary)
      )
    );

  return {
    components: [container],
    flags: MessageFlags.IsComponentsV2,
    allowedMentions: { parse: [] }
  };
}

/**
 * Build an ephemeral contextual Staff workspace for one tournament phase.
 */
export async function buildStaffPhasePayload(guildId, phase = 'setup') {
  const safePhase = ['setup', 'players', 'lobbies', 'scores'].includes(phase) ? phase : 'setup';
  const [stats, settings] = await Promise.all([
    fetchGuildLiveStats(guildId),
    getGuildSettings(guildId)
  ]);

  let title = '';
  let desc = '';
  let actionButtons = [];

  if (safePhase === 'setup') {
    title = '1️⃣ Phase 1 — Setup, Channels & Settings';
    desc = [
      `• **Staff Channel:** ${settings.staffChannelId ? `<#${settings.staffChannelId}>` : '⚠️ Not set'}`,
      `• **Public Channel:** ${settings.publicChannelId ? `<#${settings.publicChannelId}>` : '⚠️ Not set'}`,
      `• **Auto-Post:** **${settings.autoAnnounce ? 'ON' : 'OFF'}** • **Live Stream:** ${settings.streamUrl ? 'Configured' : '_Not set_'}`,
      `• **Active Event:** ${stats.tournament ? `**${stats.tournament.name}**` : '_None — click New Event_'}`
    ].join('\n');
    actionButtons = [
      btn('s:create_tournament', 'New Event (Admin)', ButtonStyle.Primary),
      btn('s:settings', 'Bot Settings (Admin)', ButtonStyle.Secondary),
      btn('s:post_public', 'Post Board', ButtonStyle.Secondary),
      btn('s:audit_log', 'Audit Log', ButtonStyle.Secondary),
      btn('s:refresh', 'Refresh Main Panel', ButtonStyle.Secondary)
    ];
  } else if (safePhase === 'players') {
    title = '2️⃣ Phase 2 — Player Verification & Squads';
    desc = [
      `• **Pending Verifications:** **${stats.pendingVerifications}** (Mods review here)`,
      `• **Pending Google Forms:** **${stats.pendingForms}**`,
      `• **Teams:** **${stats.lockedTeams}** locked • **${stats.draftTeams}** draft`,
      '-# Approved players verify once, create a team, and click **Finalize Roster**.'
    ].join('\n');
    actionButtons = [
      btn('s:verification_queue', `Verify Queue (${stats.pendingVerifications})`, ButtonStyle.Primary),
      btn('s:import_queue', `Form Queue (${stats.pendingForms})`, ButtonStyle.Secondary),
      btn('s:manage_teams', 'Manage Teams (Admin)', ButtonStyle.Secondary)
    ];
  } else if (safePhase === 'lobbies') {
    title = '3️⃣ Phase 3 — Lobbies, Publish & Room Passwords';
    desc = [
      `• **Draft Matches:** **${stats.draftMatches}** (review in Brackets before publishing)`,
      `• **Published Matches:** **${stats.publishedMatches}**`,
      `• **Missing Room ID/Pass:** **${stats.missingCredentials}**`,
      '-# Flow: **Plan Lobbies** ➔ check **Brackets** ➔ **Publish Day** ➔ **Room ID/Pass**.'
    ].join('\n');
    actionButtons = [
      btn('s:generate_day_plan', 'Plan Lobbies', ButtonStyle.Primary),
      btn('s:publish_schedule', 'Publish Day', ButtonStyle.Success),
      btn('s:lobby_credentials', `Room ID/Pass (${stats.missingCredentials})`, ButtonStyle.Secondary),
      btn('s:brackets', 'Brackets & Diagram', ButtonStyle.Secondary),
      btn('s:edit_matches', 'Edit Matches (Admin)', ButtonStyle.Secondary)
    ];
  } else {
    title = '4️⃣ Phase 4 — Match Scores, Standings & Brackets';
    desc = [
      `• **Active Stage:** ${stats.stage ? `**${stats.stage.name}** (Round ${stats.stage.round_number})` : '_No active stage_'}`,
      `• **Draft Result Sets:** **${stats.draftResults}** • **Published Result Sets:** **${stats.publishedResults}**`,
      '-# Flow: **Upload Scores** (`TAG,rank,kills`) ➔ **Publish Scores** ➔ inspect **Brackets** ➔ **Next Round**.'
    ].join('\n');
    actionButtons = [
      btn('s:upload_results', 'Upload Scores', ButtonStyle.Primary),
      btn('s:publish_results', `Publish Scores (${stats.draftResults})`, ButtonStyle.Success),
      btn('s:brackets', 'Brackets & Diagram', ButtonStyle.Secondary),
      btn('s:advance_bracket', 'Next Round (Admin)', ButtonStyle.Danger),
      btn('s:amend_results', 'Fix Scores (Admin)', ButtonStyle.Secondary)
    ];
  }

  const navButtons = [
    btn('s:phase:setup', '1. Setup', safePhase === 'setup' ? ButtonStyle.Success : ButtonStyle.Secondary),
    btn('s:phase:players', '2. Players', safePhase === 'players' ? ButtonStyle.Success : ButtonStyle.Secondary),
    btn('s:phase:lobbies', '3. Lobbies', safePhase === 'lobbies' ? ButtonStyle.Success : ButtonStyle.Secondary),
    btn('s:phase:scores', '4. Scores', safePhase === 'scores' ? ButtonStyle.Success : ButtonStyle.Secondary),
    btn('s:guide', '📖 Guide', ButtonStyle.Primary)
  ];

  const card = embed(title, desc, 0xf0b232).setFooter({
    text: 'Private workspace — switch tabs below without changing the pinned panel.'
  });

  return {
    embeds: [card],
    components: [row(...actionButtons), row(...navButtons)],
    files: []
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
    actionLabel: 'Open Bot Settings',
    desc: 'Do this once before players register (requires **Manage Server** permission).',
    fields: [
      {
        name: '1. Configure Bot Settings',
        value: 'Open **Bot Settings** -> choose **Staff Channel** (reminders/alerts), **Public Announcements Channel** (schedules & standings), and your Discord **Roles** (`Mod`, `Verified`, `Qualified`, `Eliminated`, `Bracket Viewer`).'
      },
      {
        name: '2. Post Panels Separately',
        value: 'Run `/panel type:Member Panel only` inside your public tournament channel, and `/panel type:Staff Control Center only` inside your private staff channel.'
      },
      {
        name: '3. Start the Tournament',
        value: 'Click **1. Setup -> New Event** -> enter tournament name, team size (e.g. `4`), max subs (`1`), nickname policy (`TAG_IGN`), and Stage 1 name (`Qualifiers`).'
      }
    ]
  },
  {
    title: 'Step 2 / 5 — Approving Players & Teams (Mod)',
    color: 0x23a55a,
    actionLabel: 'Open Verify Queue',
    desc: 'Mods approve player IDs while captains build & lock squads.',
    fields: [
      {
        name: '1. Review Players (`Verify Queue`)',
        value: 'When players click **Verify BGMI ID**, open **Verify Queue** and pick **Approve** or **Reject**. Approved players automatically get the `Verified` role.'
      },
      {
        name: '2. Wait for Captains to Lock Rosters',
        value: 'Captains click **Create Team**, invite verified teammates, and click **Finalize Roster -> Confirm Lock**. The bot creates `TEAM | <TAG>` and updates nicknames.'
      },
      {
        name: '3. Fix Mistakes (`Manage Teams` — Admin)',
        value: 'Need to unlock a squad, transfer captain, kick a player, or disband a duplicate team? Open **2. Players -> Manage Teams**.'
      }
    ]
  },
  {
    title: 'Step 3 / 5 — Lobbies & Room Passwords (Mod)',
    color: 0xf0b232,
    actionLabel: 'Launch Plan Lobbies',
    desc: 'Generate lobbies safely as DRAFT first, inspect the visual bracket diagram, then publish.',
    fields: [
      {
        name: '1. Build Lobbies (`Plan Lobbies`)',
        value: 'Enter Date (`YYYY-MM-DD`), Start Time (`19:00`), and Mode:\n• **SPLIT** = reshuffles lobbies per match (recommended for 40+ teams).\n• **FIXED** = same teams stay in Lobby A/B/C for all matches that day.'
      },
      {
        name: '2. Inspect Visual Brackets (`Brackets & Diagram`)',
        value: 'Open **Brackets & Diagram** to view every lobby (`Lobby A`, `Lobby B`...) and download/inspect the stage progression diagram PNG before players see it.'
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
    actionLabel: 'Open Upload Scores',
    desc: 'Upload match results, publish standings, and advance top teams.',
    fields: [
      {
        name: '1. Upload Results (`Upload Scores`)',
        value: 'Pick a published match (pre-filled with assigned `[TAG],,`) and fill in rank and kills:\n```text\nNXG,1,12\nSOUL,2,8\nGODL,3,5\n```'
      },
      {
        name: '2. Publish (`Publish Scores`)',
        value: 'Review the draft preview, then click **Publish Scores**. If `Auto-Post` is ON, standings post automatically to your Public Channel and OBS overlays refresh live.'
      },
      {
        name: '3. Advance (`Next Round` — Admin)',
        value: 'When the stage ends, Admin opens **4. Scores -> Next Round**, enters how many teams qualify (`top_n`), names the next stage (`Semifinals`), and types `ADVANCE`.'
      }
    ]
  },
  {
    title: 'Step 5 / 5 — Fixing Mistakes & Cheat Sheet',
    color: 0xf23f43,
    actionLabel: 'Open Scores Drawer',
    desc: 'Quick fixes without touching code or the database.',
    fields: [
      {
        name: 'Wrong score published?',
        value: 'Admin opens **4. Scores -> Fix Scores**, selects the match, edits the pre-filled CSV rows, and types `AMEND`. Old & new scores are saved in **Audit Log**.'
      },
      {
        name: 'Wrong match time or no-show squad?',
        value: 'Admin opens **3. Lobbies -> Edit Matches** to reschedule, **Ping Unchecked**, **Swap Team**, or delete a match.'
      },
      {
        name: 'Role/Nickname warning in Staff Channel?',
        value: 'Open **Server Settings -> Roles** and drag the **NGF bot** role **ABOVE** `Verified`, `Qualified`, `Eliminated`, and `Bracket Viewer` (server owners cannot be renamed by Discord bots).'
      },
      {
        name: 'Visual Docs & OBS Studio Room',
        value: 'Open `docs/staff-guide.html` for an animated visual guide, or open `/studio` from **Bot Settings -> OBS / Stream Links** for live stream overlays.'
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
    btn(
      `s:guide_launch:${safePage}`,
      `▶ ${data.actionLabel}`,
      ButtonStyle.Success
    ),
    btn('s:guide_page:1', '1', safePage === 1 ? ButtonStyle.Primary : ButtonStyle.Secondary),
    btn('s:guide_page:5', '5', safePage === 5 ? ButtonStyle.Primary : ButtonStyle.Secondary)
  ];

  return { embeds: [guide], components: [row(...navButtons)], files: [] };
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
      value: 'Use **My Results**, **Standings**, and **Brackets & Diagram** anytime to check published scores and visual bracket progression.'
    }
  );

  return { embeds: [guide], components: [] };
}
