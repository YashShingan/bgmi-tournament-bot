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
import { activeStage, activeTournament, btn, section, truncate } from '../shared.js';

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
      summary: 'Start your active tournament & Stage 1 (Qualifiers).'
    };
  }
  if (stats.pendingVerifications > 0) {
    return {
      label: `Verify Queue (${stats.pendingVerifications})`,
      actionId: 's:verification_queue',
      isModal: false,
      summary: `Approve or reject ${stats.pendingVerifications} pending BGMI player(s).`
    };
  }
  if (stats.pendingForms > 0) {
    return {
      label: `Form Queue (${stats.pendingForms})`,
      actionId: 's:import_queue',
      isModal: false,
      summary: `Review ${stats.pendingForms} queued Google Form registration(s).`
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
      summary: `${stats.lockedTeams} locked team(s) ready — build match lobbies next.`
    };
  }
  if (stats.draftMatches > 0) {
    return {
      label: `Publish Day (${stats.draftMatches})`,
      actionId: 's:publish_schedule',
      isModal: true,
      summary: `Inspect draft Brackets, then publish ${stats.draftMatches} draft match(es).`
    };
  }
  if (stats.missingCredentials > 0) {
    return {
      label: `Room ID/Pass (${stats.missingCredentials})`,
      actionId: 's:lobby_credentials',
      isModal: false,
      summary: `Set Room ID & Password for ${stats.missingCredentials} live match(es).`
    };
  }
  if (stats.draftResults > 0) {
    return {
      label: `Publish Scores (${stats.draftResults})`,
      actionId: 's:publish_results',
      isModal: false,
      summary: `Review & publish ${stats.draftResults} draft match result(s).`
    };
  }
  return {
    label: 'Scores & Brackets',
    actionId: 's:phase:scores',
    isModal: false,
    summary: 'Upload match CSV scores after games finish, or Advance Round.'
  };
}

function buildProgressStrip(stats, settings) {
  const setupDone = Boolean(settings.staffChannelId && settings.publicChannelId && stats.tournament);
  const playersDone = stats.lockedTeams > 0;
  const lobbiesDone = stats.publishedMatches > 0 && stats.missingCredentials === 0;
  const scoresDone = stats.publishedResults > 0;
  const bracketDone = (stats.stage?.roundNumber || 1) > 1;

  const s1 = setupDone ? '● Setup' : '◉ Setup';
  const s2 = playersDone ? '● Players' : stats.tournament ? '◉ Players' : '○ Players';
  const s3 = lobbiesDone ? '● Lobbies' : (stats.draftMatches > 0 || stats.publishedMatches > 0) ? '◉ Lobbies' : '○ Lobbies';
  const s4 = scoresDone ? '● Scores' : (stats.draftResults > 0 || stats.publishedMatches > 0) ? '◉ Scores' : '○ Scores';
  const s5 = bracketDone ? '● Bracket' : '○ Bracket';

  return `**Progress:** ${s1} ── ${s2} ── ${s3} ── ${s4} ── ${s5}`;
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
 * Build the Components v2 SectionBuilder Member Panel (Players Channel only).
 */
export async function buildMemberPanelPayload(guildId) {
  const tournament = await activeTournament(guildId);
  const stage = tournament ? await activeStage(tournament.id) : null;

  const statusText = tournament
    ? `**${tournament.name}** · Stage: **${stage ? `${stage.name} (Round ${stage.round_number})` : 'Preparing'}**\n-# Squad: ${tournament.team_size} + ${tournament.max_subs} sub(s) · Expected Match Name: \`${tournament.nickname_policy}\``
    : `**No active tournament right now.**\n-# Verify your BGMI ID now so you are ready when registration opens.`;

  const container = new ContainerBuilder()
    .setAccentColor(0x5865f2)
    .addTextDisplayComponents(
      new TextDisplayBuilder().setContent(
        `# BGMI Tournament Hub\n${truncate(statusText, 900)}`
      )
    )
    .addSeparatorComponents(s => s.setSpacing(SeparatorSpacingSize.Small))
    .addSectionComponents(
      section(
        '### 1️⃣ Verify Your BGMI ID\n-# Submit your numeric BGMI UID & exact IGN once for staff approval.',
        btn('m:verify', 'Verify BGMI ID', ButtonStyle.Primary)
      )
    )
    .addSectionComponents(
      section(
        '### 2️⃣ Build & Lock Your Squad\n-# Captain creates team, invites verified teammates, and locks roster.',
        btn('m:my_team', 'My Team', ButtonStyle.Secondary)
      )
    )
    .addActionRowComponents(
      new ActionRowBuilder().addComponents(
        btn('m:create_team', 'Create Team', ButtonStyle.Primary),
        btn('m:guide', 'How to Join (Guide)', ButtonStyle.Secondary)
      )
    )
    .addSeparatorComponents(s => s.setSpacing(SeparatorSpacingSize.Small))
    .addTextDisplayComponents(
      new TextDisplayBuilder().setContent(
        '### 3️⃣ Match Day, Credentials & Standings\n-# Room ID & Password open privately inside **My Schedule** once published.'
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
    files: [],
    flags: MessageFlags.IsComponentsV2
  };
}

/**
 * Build the Components v2 SectionBuilder Staff Control Center (pinned launcher OR personal 1-message hub).
 */
export async function buildStaffPanelPayload(guildId) {
  const [stats, settings] = await Promise.all([
    fetchGuildLiveStats(guildId),
    getGuildSettings(guildId)
  ]);

  const nextAction = resolveNextStaffAction(stats, settings);
  const progressStrip = buildProgressStrip(stats, settings);

  const eventSummary = stats.tournament
    ? `**Event:** ${stats.tournament.name} · **Stage:** ${stats.stage ? `${stats.stage.name} (Round ${stats.stage.round_number})` : 'Preparing'}`
    : '**Event:** None active yet — click **New Event** inside Setup.';

  const counters = [
    `Pending Verify: **${stats.pendingVerifications}**`,
    `Locked Teams: **${stats.lockedTeams}**`,
    `Matches: **${stats.publishedMatches}** Live / **${stats.draftMatches}** Draft`,
    `Draft Scores: **${stats.draftResults}**`
  ].join(' · ');

  const container = new ContainerBuilder()
    .setAccentColor(0xf0b232)
    .addTextDisplayComponents(
      new TextDisplayBuilder().setContent(
        truncate(
          `# BGMI Staff Control Center\n${progressStrip}\n${eventSummary}\n-# ${counters}`,
          1200
        )
      )
    )
    .addSeparatorComponents(s => s.setSpacing(SeparatorSpacingSize.Small))
    .addSectionComponents(
      section(
        `### ▶ Recommended Next Step\n-# ${truncate(nextAction.summary, 200)}`,
        btn('s:next_step', truncate(nextAction.label, 34), ButtonStyle.Success)
      )
    )
    .addSeparatorComponents(s => s.setSpacing(SeparatorSpacingSize.Small))
    .addSectionComponents(
      section(
        `### 1️⃣ Setup & Bot Settings\n-# Channels (${settings.staffChannelId && settings.publicChannelId ? 'Ready' : 'Needs setup'}), roles, scoring, OBS links & New Event.`,
        btn('s:phase:setup', 'Open Setup', ButtonStyle.Secondary)
      )
    )
    .addSectionComponents(
      section(
        `### 2️⃣ Players & Squads\n-# ${stats.pendingVerifications} pending verification · ${stats.pendingForms} form(s) · ${stats.lockedTeams} locked teams.`,
        btn('s:phase:players', 'Open Players', ButtonStyle.Secondary)
      )
    )
    .addSectionComponents(
      section(
        `### 3️⃣ Lobbies & Room Passwords\n-# ${stats.draftMatches} draft · ${stats.publishedMatches} published · ${stats.missingCredentials} missing Room ID/Pass.`,
        btn('s:phase:lobbies', 'Open Lobbies', ButtonStyle.Secondary)
      )
    )
    .addSectionComponents(
      section(
        `### 4️⃣ Scores, Brackets & Advancement\n-# ${stats.draftResults} draft score(s) · ${stats.publishedResults} published · Visual PNG & CSV.`,
        btn('s:phase:scores', 'Open Scores', ButtonStyle.Secondary)
      )
    )
    .addSeparatorComponents(s => s.setSpacing(SeparatorSpacingSize.Small))
    .addActionRowComponents(
      new ActionRowBuilder().addComponents(
        btn('s:guide', '📖 Staff Guide', ButtonStyle.Primary),
        btn('s:brackets', '🗺️ Bracket PNG', ButtonStyle.Secondary),
        btn('s:web_admin', '🌐 Web Admin', ButtonStyle.Secondary),
        btn('s:home', '🔄 Refresh', ButtonStyle.Secondary)
      )
    );

  return {
    components: [container],
    files: [],
    flags: MessageFlags.IsComponentsV2,
    allowedMentions: { parse: [] }
  };
}

/**
 * Build a contextual Components v2 SectionBuilder Phase Drawer (edits the user's 1-message workspace in-place).
 */
export async function buildStaffPhasePayload(guildId, phase = 'setup') {
  const safePhase = ['setup', 'players', 'lobbies', 'scores'].includes(phase) ? phase : 'setup';
  const [stats, settings] = await Promise.all([
    fetchGuildLiveStats(guildId),
    getGuildSettings(guildId)
  ]);

  const container = new ContainerBuilder().setAccentColor(0xf0b232);

  if (safePhase === 'setup') {
    container
      .addTextDisplayComponents(
        new TextDisplayBuilder().setContent(
          `## 1️⃣ Setup, Channels & Event Controls\n-# Staff Ch: ${settings.staffChannelId ? `<#${settings.staffChannelId}>` : '⚠️ Unset'} · Public Ch: ${settings.publicChannelId ? `<#${settings.publicChannelId}>` : '⚠️ Unset'} · Auto-Post: **${settings.autoAnnounce ? 'ON' : 'OFF'}**`
        )
      )
      .addSeparatorComponents(s => s.setSpacing(SeparatorSpacingSize.Small))
      .addSectionComponents(
        section(
          `**Start / Reset Tournament** (Admin)\n-# Active: ${stats.tournament ? stats.tournament.name : 'None'}`,
          btn('s:create_tournament', 'New Event', ButtonStyle.Primary)
        )
      )
      .addSectionComponents(
        section(
          '**Bot Settings** (Admin)\n-# Configure Discord channels, roles, scoring points, maps & live stream.',
          btn('s:settings', 'Bot Settings', ButtonStyle.Secondary)
        )
      )
      .addSectionComponents(
        section(
          '**Public Announcements & Logs**\n-# Post Schedule / Standings / Brackets or view staff Audit Log.',
          btn('s:post_public', 'Post Board', ButtonStyle.Secondary)
        )
      )
      .addActionRowComponents(
        new ActionRowBuilder().addComponents(
          btn('s:audit_log', 'Audit Log', ButtonStyle.Secondary),
          btn('s:web_admin', '🌐 Open Web Admin', ButtonStyle.Primary)
        )
      );
  } else if (safePhase === 'players') {
    container
      .addTextDisplayComponents(
        new TextDisplayBuilder().setContent(
          `## 2️⃣ Player Verification & Squads\n-# ${stats.pendingVerifications} pending verification · ${stats.pendingForms} form entry · ${stats.lockedTeams} locked / ${stats.draftTeams} draft teams`
        )
      )
      .addSeparatorComponents(s => s.setSpacing(SeparatorSpacingSize.Small))
      .addSectionComponents(
        section(
          `**Verification Queue** (${stats.pendingVerifications} waiting)\n-# Approve or reject BGMI UID submissions (single or bulk).`,
          btn('s:verification_queue', 'Verify Queue', ButtonStyle.Success)
        )
      )
      .addSectionComponents(
        section(
          `**Google Forms Import Queue** (${stats.pendingForms} waiting)\n-# Auto-stage verified players & draft squads from webhook submissions.`,
          btn('s:import_queue', 'Form Queue', ButtonStyle.Secondary)
        )
      )
      .addSectionComponents(
        section(
          '**Team & Roster Overrides** (Admin)\n-# Unlock roster, transfer captain, disband team or override verification.',
          btn('s:manage_teams', 'Manage Teams', ButtonStyle.Secondary)
        )
      );
  } else if (safePhase === 'lobbies') {
    container
      .addTextDisplayComponents(
        new TextDisplayBuilder().setContent(
          `## 3️⃣ Lobbies, Publish & Room Passwords\n-# ${stats.draftMatches} draft match(es) · ${stats.publishedMatches} live · ${stats.missingCredentials} missing Room ID/Pass`
        )
      )
      .addSeparatorComponents(s => s.setSpacing(SeparatorSpacingSize.Small))
      .addSectionComponents(
        section(
          '**Step A — Generate Draft Lobbies**\n-# Split eligible teams into balanced Lobby A/B/C groups (SPLIT or FIXED).',
          btn('s:generate_day_plan', 'Plan Lobbies', ButtonStyle.Primary)
        )
      )
      .addSectionComponents(
        section(
          `**Step B — Publish Schedule** (${stats.draftMatches} draft)\n-# Make draft lobbies visible to players & send T-15/T-5 reminders.`,
          btn('s:publish_schedule', 'Publish Day', ButtonStyle.Success)
        )
      )
      .addSectionComponents(
        section(
          `**Step C — Room ID & Password** (${stats.missingCredentials} missing)\n-# Encrypted at rest; revealed privately in players' Lobby Cards.`,
          btn('s:lobby_credentials', 'Room ID/Pass', ButtonStyle.Secondary)
        )
      )
      .addSectionComponents(
        section(
          '**Match Overrides** (Admin)\n-# Reschedule time, Ping Unchecked squads, Swap no-show team, or Delete.',
          btn('s:edit_matches', 'Edit Matches', ButtonStyle.Secondary)
        )
      );
  } else {
    container
      .addTextDisplayComponents(
        new TextDisplayBuilder().setContent(
          `## 4️⃣ Match Scores, Standings & Brackets\n-# Stage: ${stats.stage ? `**${stats.stage.name}** (Round ${stats.stage.round_number})` : '_None_'} · ${stats.draftResults} draft / ${stats.publishedResults} published score sets`
        )
      )
      .addSeparatorComponents(s => s.setSpacing(SeparatorSpacingSize.Small))
      .addSectionComponents(
        section(
          '**Step A — Upload Match Results**\n-# Modal pre-fills assigned team tags (`TAG,,`) for fast rank/kill entry.',
          btn('s:upload_results', 'Upload Scores', ButtonStyle.Primary)
        )
      )
      .addSectionComponents(
        section(
          `**Step B — Publish Scores** (${stats.draftResults} ready)\n-# Updates Discord Standings, public channel, and OBS overlays live via SSE.`,
          btn('s:publish_results', 'Publish Scores', ButtonStyle.Success)
        )
      )
      .addSectionComponents(
        section(
          '**Step C — Visual Brackets & Stage PNG**\n-# Inspect live stage diagram PNG, standings, or Finish Event.',
          btn('s:brackets', 'Brackets & PNG', ButtonStyle.Secondary)
        )
      )
      .addActionRowComponents(
        new ActionRowBuilder().addComponents(
          btn('s:advance_bracket', 'Next Round (Admin)', ButtonStyle.Danger),
          btn('s:amend_results', 'Fix Published Scores (Admin)', ButtonStyle.Secondary)
        )
      );
  }

  container
    .addSeparatorComponents(s => s.setSpacing(SeparatorSpacingSize.Small))
    .addActionRowComponents(
      new ActionRowBuilder().addComponents(
        btn('s:home', '← Hub', ButtonStyle.Secondary),
        btn('s:phase:setup', '1. Setup', safePhase === 'setup' ? ButtonStyle.Success : ButtonStyle.Secondary),
        btn('s:phase:players', '2. Players', safePhase === 'players' ? ButtonStyle.Success : ButtonStyle.Secondary),
        btn('s:phase:lobbies', '3. Lobbies', safePhase === 'lobbies' ? ButtonStyle.Success : ButtonStyle.Secondary),
        btn('s:phase:scores', '4. Scores', safePhase === 'scores' ? ButtonStyle.Success : ButtonStyle.Secondary)
      )
    );

  return {
    components: [container],
    files: [],
    flags: MessageFlags.IsComponentsV2,
    allowedMentions: { parse: [] }
  };
}

/**
 * Silently update stored Member and Staff channel launcher panels when tournament state changes.
 */
export async function refreshPanels(client, guildId, options = {}) {
  if (!client?.isReady() || !guildId) return;
  const { skipStaffPanel = false } = options;
  const settings = await getGuildSettings(guildId);

  const targets = [
    {
      channelId: settings.panelMemberChannelId,
      messageId: settings.panelMemberMessageId,
      build: () => buildMemberPanelPayload(guildId)
    }
  ];

  if (!skipStaffPanel) {
    targets.push({
      channelId: settings.panelStaffChannelId,
      messageId: settings.panelStaffMessageId,
      build: () => buildStaffPanelPayload(guildId)
    });
  }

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
        value: 'Run `/panel type:Member Panel only` inside your public tournament channel, and `/panel type:Staff Control Center only` inside your private `#staff` channel (or run `/staff` anywhere!).'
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
        name: '2. Inspect Visual Brackets (`Brackets & PNG`)',
        value: 'Open **Brackets & PNG** to view every lobby and inspect the visual stage progression PNG before players see them.'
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
    title: 'Step 5 / 5 — Web Admin, Fixing Mistakes & Cheat Sheet',
    color: 0xf23f43,
    actionLabel: 'Open Scores Drawer',
    desc: 'Use Web Admin (`/admin`) or quick Discord overrides without touching code.',
    fields: [
      {
        name: 'Prefer a browser dashboard?',
        value: 'Click **🌐 Web Admin** on the Staff Hub for a 1-click signed link to `/admin` (no password needed).'
      },
      {
        name: 'Wrong score or cancelled lobby?',
        value: 'Admin opens **4. Scores -> Fix Published Scores** (`AMEND`) or **3. Lobbies -> Edit Matches** (reschedule, **Ping Unchecked**, **Swap Team**, delete).'
      },
      {
        name: 'Role/Nickname warning in Staff Channel?',
        value: 'Open **Server Settings -> Roles** and drag the **NGF bot** role **ABOVE** `Verified`, `Qualified`, `Eliminated`, and `Bracket Viewer`.'
      }
    ]
  }
];

export function buildStaffGuidePayload(page = 1) {
  const safePage = Math.max(1, Math.min(STAFF_GUIDE_PAGES.length, Number(page) || 1));
  const data = STAFF_GUIDE_PAGES[safePage - 1];

  const bodyLines = data.fields.map(f => `### ${f.name}\n${f.value}`).join('\n\n');

  const container = new ContainerBuilder()
    .setAccentColor(data.color)
    .addTextDisplayComponents(
      new TextDisplayBuilder().setContent(
        `## ${data.title}\n-# ${data.desc}\n\n${truncate(bodyLines, 2600)}`
      )
    )
    .addSeparatorComponents(s => s.setSpacing(SeparatorSpacingSize.Small))
    .addSectionComponents(
      section(
        '**Jump Straight Into This Step**',
        btn(`s:guide_launch:${safePage}`, `▶ ${data.actionLabel}`, ButtonStyle.Success)
      )
    )
    .addActionRowComponents(
      new ActionRowBuilder().addComponents(
        btn(`s:guide_page:${safePage - 1}`, '← Prev', ButtonStyle.Secondary, safePage <= 1),
        btn(`s:guide_page:${safePage + 1}`, 'Next →', ButtonStyle.Primary, safePage >= STAFF_GUIDE_PAGES.length),
        btn('s:home', '← Hub', ButtonStyle.Secondary)
      )
    );

  return {
    components: [container],
    files: [],
    flags: MessageFlags.IsComponentsV2,
    allowedMentions: { parse: [] }
  };
}

export function buildPlayerGuidePayload() {
  const container = new ContainerBuilder()
    .setAccentColor(0x5865f2)
    .addTextDisplayComponents(
      new TextDisplayBuilder().setContent(
        [
          '## How to Join & Play — Player Guide',
          '-# Complete these 5 steps right inside Discord:',
          '',
          '**1. Verify Your BGMI ID** — Click **Verify BGMI ID**, enter your numeric UID + exact IGN, and wait for staff approval.',
          '**2. Form or Join a Team** — Captain clicks **Create Team** and invites verified teammates via dropdown.',
          '**3. Lock Roster** — Captain clicks **Finalize Roster -> Confirm Lock** (`TEAM | TAG` role + match nickname sync automatically).',
          '**4. Match Day Lobby Card** — Click **My Schedule** -> pick your match for your private **Room ID**, **Password**, **Slot**, and **Check In Ready**.',
          '**5. Standings & Brackets** — Use **My Results**, **Standings**, and **Brackets & Diagram** anytime.'
        ].join('\n')
      )
    )
    .addSeparatorComponents(s => s.setSpacing(SeparatorSpacingSize.Small))
    .addActionRowComponents(
      new ActionRowBuilder().addComponents(
        btn('m:verify', 'Verify BGMI ID', ButtonStyle.Primary),
        btn('m:my_team', 'My Team', ButtonStyle.Secondary),
        btn('m:brackets', 'Brackets & Diagram', ButtonStyle.Secondary)
      )
    );

  return {
    components: [container],
    files: [],
    flags: MessageFlags.IsComponentsV2
  };
}
