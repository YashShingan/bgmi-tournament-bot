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
 * Determine the highest-priority next action for the Staff Control Center.
 */
export function resolveNextStaffAction(stats, settings) {
  if (!settings?.staffChannelId || !settings?.publicChannelId) {
    return {
      label: 'Configure Channels',
      actionId: 's:settings',
      isModal: false,
      summary: 'Set Staff & Public channels in Bot Settings.'
    };
  }
  if (!stats.tournament) {
    return {
      label: 'New Event',
      actionId: 's:create_tournament',
      isModal: true,
      summary: 'Create an active tournament & Stage 1.'
    };
  }
  if (stats.pendingVerifications > 0) {
    return {
      label: `Verify (${stats.pendingVerifications})`,
      actionId: 's:verification_queue',
      isModal: false,
      summary: `${stats.pendingVerifications} player UID verification(s) waiting.`
    };
  }
  if (stats.pendingForms > 0) {
    return {
      label: `Import (${stats.pendingForms})`,
      actionId: 's:import_queue',
      isModal: false,
      summary: `${stats.pendingForms} form submission(s) waiting review.`
    };
  }
  if (stats.lockedTeams === 0) {
    return {
      label: 'Players & Squads',
      actionId: 's:phase:players',
      isModal: false,
      summary: 'Waiting for squads to finalize rosters.'
    };
  }
  if (stats.draftMatches === 0 && stats.publishedMatches === 0) {
    return {
      label: 'Plan Lobbies',
      actionId: 's:generate_day_plan',
      isModal: true,
      summary: `${stats.lockedTeams} confirmed squad(s) ready for lobby generation.`
    };
  }
  if (stats.draftMatches > 0) {
    return {
      label: `Publish Day (${stats.draftMatches})`,
      actionId: 's:publish_schedule',
      isModal: true,
      summary: `Inspect Brackets, then publish ${stats.draftMatches} draft match(es).`
    };
  }
  if (stats.missingCredentials > 0) {
    return {
      label: `Set Rooms (${stats.missingCredentials})`,
      actionId: 's:lobby_credentials',
      isModal: false,
      summary: `${stats.missingCredentials} live match(es) need Room ID & Password.`
    };
  }
  if (stats.draftResults > 0) {
    return {
      label: `Publish Scores (${stats.draftResults})`,
      actionId: 's:publish_results',
      isModal: false,
      summary: `${stats.draftResults} draft match result(s) ready to publish.`
    };
  }
  return {
    label: 'Scores & Brackets',
    actionId: 's:phase:scores',
    isModal: false,
    summary: 'Upload match scores or advance to the next stage.'
  };
}

function buildProgressStrip(stats, settings) {
  const setupDone = Boolean(settings.staffChannelId && settings.publicChannelId && stats.tournament);
  const playersDone = stats.lockedTeams > 0;
  const lobbiesDone = stats.publishedMatches > 0 && stats.missingCredentials === 0;
  const scoresDone = stats.publishedResults > 0;
  const bracketDone = (stats.stage?.round_number || stats.stage?.roundNumber || 1) > 1;

  const s1 = setupDone ? '● Setup' : '◉ Setup';
  const s2 = playersDone ? '● Squads' : stats.tournament ? '◉ Squads' : '○ Squads';
  const s3 = lobbiesDone ? '● Lobbies' : (stats.draftMatches > 0 || stats.publishedMatches > 0) ? '◉ Lobbies' : '○ Lobbies';
  const s4 = scoresDone ? '● Scores' : (stats.draftResults > 0 || stats.publishedMatches > 0) ? '◉ Scores' : '○ Scores';
  const s5 = bracketDone ? '● Bracket' : '○ Bracket';

  return `${s1}  ─  ${s2}  ─  ${s3}  ─  ${s4}  ─  ${s5}`;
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
 * Minimal Components v2 Member Panel (Players Channel).
 */
export async function buildMemberPanelPayload(guildId) {
  const tournament = await activeTournament(guildId);
  const stage = tournament ? await activeStage(tournament.id) : null;

  const statusText = tournament
    ? `**${tournament.name}** · ${stage ? `${stage.name} (R${stage.round_number})` : 'Preparing'}\n-# Roster: ${tournament.team_size} + ${tournament.max_subs} sub · Policy: \`${tournament.nickname_policy}\``
    : 'No active tournament right now.\n-# Verify your BGMI UID once to be ready when registration opens.';

  const container = new ContainerBuilder()
    .setAccentColor(0x5865f2)
    .addTextDisplayComponents(
      new TextDisplayBuilder().setContent(`# BGMI Tournament Hub\n${truncate(statusText, 900)}`)
    )
    .addSeparatorComponents(s => s.setSpacing(SeparatorSpacingSize.Small))
    .addSectionComponents(
      section(
        '**BGMI Verification**\n-# Link your numeric UID & IGN once.',
        btn('m:verify', 'Verify BGMI ID', ButtonStyle.Primary)
      ),
      section(
        '**Squad Management**\n-# Manage roster, invite teammates, or join by code.',
        btn('m:my_team', 'My Team', ButtonStyle.Secondary)
      )
    )
    .addActionRowComponents(
      new ActionRowBuilder().addComponents(
        btn('m:create_team', 'Create Team', ButtonStyle.Primary),
        btn('m:join_code', 'Join with Code', ButtonStyle.Secondary),
        btn('m:guide', 'How to Join', ButtonStyle.Secondary)
      )
    )
    .addSeparatorComponents(s => s.setSpacing(SeparatorSpacingSize.Small))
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
    files: [],
    flags: MessageFlags.IsComponentsV2
  };
}

/**
 * Minimal Components v2 Staff Control Center (pinned #staff launcher OR /staff workspace).
 */
export async function buildStaffPanelPayload(guildId) {
  const [stats, settings] = await Promise.all([
    fetchGuildLiveStats(guildId),
    getGuildSettings(guildId)
  ]);

  const nextAction = resolveNextStaffAction(stats, settings);
  const progressStrip = buildProgressStrip(stats, settings);

  const eventSummary = stats.tournament
    ? `**${stats.tournament.name}** · ${stats.stage ? `${stats.stage.name} (R${stats.stage.round_number})` : 'No Stage'}`
    : 'No active tournament';

  const counters = [
    `Verify: **${stats.pendingVerifications}**`,
    `Locked Squads: **${stats.lockedTeams}**`,
    `Matches: **${stats.publishedMatches}** Live / **${stats.draftMatches}** Draft`,
    `Draft Scores: **${stats.draftResults}**`
  ].join(' · ');

  const container = new ContainerBuilder()
    .setAccentColor(0xf0b232)
    .addTextDisplayComponents(
      new TextDisplayBuilder().setContent(
        truncate(
          `# Staff Control Center\n${eventSummary}\n-# ${progressStrip}\n-# ${counters}`,
          1200
        )
      )
    )
    .addSeparatorComponents(s => s.setSpacing(SeparatorSpacingSize.Small))
    .addSectionComponents(
      section(
        `**Next Step**\n-# ${truncate(nextAction.summary, 180)}`,
        btn('s:next_step', truncate(nextAction.label, 32), ButtonStyle.Success)
      )
    )
    .addSeparatorComponents(s => s.setSpacing(SeparatorSpacingSize.Small))
    .addSectionComponents(
      section(
        `**Players & Squads**\n-# ${stats.pendingVerifications} pending · ${stats.pendingForms} form · ${stats.lockedTeams} confirmed`,
        btn('s:phase:players', 'Players', ButtonStyle.Secondary)
      ),
      section(
        `**Lobbies & Room Pass**\n-# ${stats.draftMatches} draft · ${stats.publishedMatches} live · ${stats.missingCredentials} unset rooms`,
        btn('s:phase:lobbies', 'Lobbies', ButtonStyle.Secondary)
      ),
      section(
        `**Scores & Brackets**\n-# ${stats.draftResults} draft · ${stats.publishedResults} published · points & PNG`,
        btn('s:phase:scores', 'Scores', ButtonStyle.Secondary)
      ),
      section(
        `**Setup & Settings**\n-# Channels (${settings.staffChannelId && settings.publicChannelId ? 'Set' : 'Missing'}), roles, scoring & New Event`,
        btn('s:phase:setup', 'Setup', ButtonStyle.Secondary)
      )
    )
    .addSeparatorComponents(s => s.setSpacing(SeparatorSpacingSize.Small))
    .addActionRowComponents(
      new ActionRowBuilder().addComponents(
        btn('s:brackets', 'Brackets', ButtonStyle.Secondary),
        btn('s:web_admin', 'Web Admin', ButtonStyle.Primary),
        btn('s:guide', 'Guide', ButtonStyle.Secondary),
        btn('s:home', 'Refresh', ButtonStyle.Secondary)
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
 * Clean Components v2 Phase Drawer inside the user's 1-message ephemeral workspace.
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
          `## Setup & Channels\n-# Staff: ${settings.staffChannelId ? `<#${settings.staffChannelId}>` : 'Unset'} · Public: ${settings.publicChannelId ? `<#${settings.publicChannelId}>` : 'Unset'} · Auto-Post: **${settings.autoAnnounce ? 'ON' : 'OFF'}**`
        )
      )
      .addSeparatorComponents(s => s.setSpacing(SeparatorSpacingSize.Small))
      .addSectionComponents(
        section(
          `**Tournament Event** (Admin)\n-# Active: ${stats.tournament ? stats.tournament.name : 'None'}`,
          btn('s:create_tournament', 'New Event', ButtonStyle.Primary)
        ),
        section(
          '**Bot Settings** (Admin)\n-# Channels, roles, scoring, map rotation & OBS stream URL.',
          btn('s:settings', 'Bot Settings', ButtonStyle.Secondary)
        ),
        section(
          '**Public Boards & Logs**\n-# Post Schedule/Standings/Brackets or view Audit Log.',
          btn('s:post_public', 'Post Board', ButtonStyle.Secondary)
        )
      )
      .addActionRowComponents(
        new ActionRowBuilder().addComponents(
          btn('s:audit_log', 'Audit Log', ButtonStyle.Secondary),
          btn('s:web_admin', 'Web Admin', ButtonStyle.Primary)
        )
      );
  } else if (safePhase === 'players') {
    container
      .addTextDisplayComponents(
        new TextDisplayBuilder().setContent(
          `## Players & Squads\n-# ${stats.pendingVerifications} pending · ${stats.pendingForms} form · ${stats.lockedTeams} locked / ${stats.draftTeams} draft teams`
        )
      )
      .addSeparatorComponents(s => s.setSpacing(SeparatorSpacingSize.Small))
      .addSectionComponents(
        section(
          `**Verification Queue** (${stats.pendingVerifications})\n-# Single or bulk approve/reject player BGMI UIDs.`,
          btn('s:verification_queue', 'Verify Queue', ButtonStyle.Success)
        ),
        section(
          `**Forms Import Queue** (${stats.pendingForms})\n-# Stage verified teams from webhook submissions.`,
          btn('s:import_queue', 'Form Queue', ButtonStyle.Secondary)
        ),
        section(
          '**Team Overrides** (Admin)\n-# Unlock roster, transfer captain, disband, or override UID.',
          btn('s:manage_teams', 'Manage Teams', ButtonStyle.Secondary)
        )
      );
  } else if (safePhase === 'lobbies') {
    container
      .addTextDisplayComponents(
        new TextDisplayBuilder().setContent(
          `## Lobbies & Credentials\n-# ${stats.draftMatches} draft · ${stats.publishedMatches} live · ${stats.missingCredentials} missing Room ID/Pass`
        )
      )
      .addSeparatorComponents(s => s.setSpacing(SeparatorSpacingSize.Small))
      .addSectionComponents(
        section(
          '**Plan Draft Lobbies**\n-# Group locked squads into balanced Lobby A/B/C sets.',
          btn('s:generate_day_plan', 'Plan Lobbies', ButtonStyle.Primary)
        ),
        section(
          `**Publish Schedule** (${stats.draftMatches} draft)\n-# Make draft lobbies live & start T-15/T-5 alerts.`,
          btn('s:publish_schedule', 'Publish Day', ButtonStyle.Success)
        ),
        section(
          `**Room Credentials** (${stats.missingCredentials} unset)\n-# Set Room ID & Password per match OR batch by Day/Lobby.`,
          btn('s:lobby_credentials', 'Room ID/Pass', ButtonStyle.Secondary)
        ),
        section(
          '**Match Overrides** (Admin)\n-# Reschedule, ping unchecked squads, swap team, or delete.',
          btn('s:edit_matches', 'Edit Matches', ButtonStyle.Secondary)
        )
      );
  } else {
    container
      .addTextDisplayComponents(
        new TextDisplayBuilder().setContent(
          `## Scores & Brackets\n-# Stage: ${stats.stage ? `**${stats.stage.name}** (R${stats.stage.round_number})` : 'None'} · ${stats.draftResults} draft / ${stats.publishedResults} published`
        )
      )
      .addSeparatorComponents(s => s.setSpacing(SeparatorSpacingSize.Small))
      .addSectionComponents(
        section(
          '**Upload Results**\n-# Pre-filled \`TAG,,\` template for fast rank & kill entry.',
          btn('s:upload_results', 'Upload Scores', ButtonStyle.Primary)
        ),
        section(
          `**Publish Scores** (${stats.draftResults} ready)\n-# Updates Discord Standings, Public Channel & OBS overlays.`,
          btn('s:publish_results', 'Publish Scores', ButtonStyle.Success)
        ),
        section(
          '**Point Penalties / Bonuses**\n-# Apply +/- score adjustments (late join, foul play, fair play).',
          btn('s:adjust_points', 'Adjust Points', ButtonStyle.Secondary)
        ),
        section(
          '**Brackets & Stage PNG**\n-# View progression diagram, CSV export, or Finish Event.',
          btn('s:brackets', 'Brackets & PNG', ButtonStyle.Secondary)
        )
      )
      .addActionRowComponents(
        new ActionRowBuilder().addComponents(
          btn('s:advance_bracket', 'Advance Stage (Admin)', ButtonStyle.Danger),
          btn('s:amend_results', 'Fix Published Scores (Admin)', ButtonStyle.Secondary)
        )
      );
  }

  container
    .addSeparatorComponents(s => s.setSpacing(SeparatorSpacingSize.Small))
    .addActionRowComponents(
      new ActionRowBuilder().addComponents(
        btn('s:home', '← Hub', ButtonStyle.Secondary),
        btn('s:phase:setup', 'Setup', safePhase === 'setup' ? ButtonStyle.Success : ButtonStyle.Secondary),
        btn('s:phase:players', 'Players', safePhase === 'players' ? ButtonStyle.Success : ButtonStyle.Secondary),
        btn('s:phase:lobbies', 'Lobbies', safePhase === 'lobbies' ? ButtonStyle.Success : ButtonStyle.Secondary),
        btn('s:phase:scores', 'Scores', safePhase === 'scores' ? ButtonStyle.Success : ButtonStyle.Secondary)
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
 * Silently update stored Member and Staff channel launcher panels when state changes.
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
    title: 'Staff Guide 1/5 — Initial Setup',
    color: 0x5865f2,
    actionLabel: 'Open Bot Settings',
    desc: 'Admin setup (requires Manage Server).',
    steps: [
      '**Channels & Roles** — Open Bot Settings to set Staff Channel, Public Announcements Channel, and Mod/Verified/Qualified/Eliminated roles.',
      '**Separate Panels** — Post Member Hub in your public channel (`/panel type:member`) and Staff Hub in `#staff` (`/panel type:staff` or `/staff`).',
      '**Create Tournament** — Open Setup -> New Event and configure name, roster size, nickname policy, and Stage 1.'
    ]
  },
  {
    title: 'Staff Guide 2/5 — Players & Squads',
    color: 0x23a55a,
    actionLabel: 'Open Verify Queue',
    desc: 'Verify UIDs while captains assemble locked squads.',
    steps: [
      '**Approve UIDs** — Review pending players in Verify Queue (single or bulk). Verified players auto-receive the Verified role.',
      '**Squad Assembly** — Captains create teams and invite teammates via dropdown OR share their 6-character **Join Code**.',
      '**Lock Roster** — Finalize Roster freezes IGNs/UIDs and assigns `TEAM | TAG` roles + match nicknames.'
    ]
  },
  {
    title: 'Staff Guide 3/5 — Lobbies & Room Pass',
    color: 0xf0b232,
    actionLabel: 'Open Plan Lobbies',
    desc: 'Build DRAFT lobbies, inspect Brackets, then publish.',
    steps: [
      '**Plan Lobbies** — Pick `SPLIT` (reshuffled each match) or `FIXED` (sticky lobbies for the day). Matches stay `DRAFT` until published.',
      '**Publish Day** — Confirm `PUBLISH` to expose schedules to players and arm T-15/T-5 reminders.',
      '**Batch Room ID/Pass** — Set Room ID & Password for one match, or batch-apply to a whole Day or Lobby (`A`/`B`/`C`).'
    ]
  },
  {
    title: 'Staff Guide 4/5 — Scores & Next Round',
    color: 0x38bdf8,
    actionLabel: 'Open Upload Scores',
    desc: 'Submit CSV results, apply adjustments, and advance stages.',
    steps: [
      '**Upload Scores** — Assigned tags pre-fill automatically; fill `TAG,rank,kills` and save Draft.',
      '**Publish & Adjustments** — Publish Scores to push public standings + OBS overlays live. Use **Adjust Points** for late/rule deductions.',
      '**Advance Stage** — Admin opens Advance Stage, sets Top N qualifying, and syncs Qualified/Eliminated roles.'
    ]
  },
  {
    title: 'Staff Guide 5/5 — Web Portal & Overrides',
    color: 0xf23f43,
    actionLabel: 'Open Scores Drawer',
    desc: 'Use Web Admin or quick Discord overrides when plans change.',
    steps: [
      '**Web Admin Portal** — Click **Web Admin** on the Staff Hub for a 1-click 12h signed session at `/admin`.',
      '**Admin Overrides** — Unlock rosters, transfer captain, swap no-show teams, ping unchecked rosters, or amend published results (`AMEND`).',
      '**Role Hierarchy Fix** — If rename warnings appear in `#staff`, drag the bot role above member/team roles in Server Settings -> Roles.'
    ]
  }
];

export function buildStaffGuidePayload(page = 1) {
  const safePage = Math.max(1, Math.min(STAFF_GUIDE_PAGES.length, Number(page) || 1));
  const data = STAFF_GUIDE_PAGES[safePage - 1];

  const container = new ContainerBuilder()
    .setAccentColor(data.color)
    .addTextDisplayComponents(
      new TextDisplayBuilder().setContent(
        `## ${data.title}\n-# ${data.desc}\n\n${truncate(data.steps.join('\n\n'), 2600)}`
      )
    )
    .addSeparatorComponents(s => s.setSpacing(SeparatorSpacingSize.Small))
    .addSectionComponents(
      section(
        '**Open This Tool**',
        btn(`s:guide_launch:${safePage}`, data.actionLabel, ButtonStyle.Success)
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
          '## How to Join & Play',
          '-# 5 quick steps from signup to match day:',
          '',
          '**1. Verify BGMI ID** — Submit your numeric UID & exact IGN once.',
          '**2. Create or Join a Team** — Create a squad, accept a Discord invite, or enter a captain\'s 6-char **Join Code**.',
          '**3. Finalize Roster** — Captain locks the squad once all members are verified (`TEAM | TAG` + nickname sync).',
          '**4. Match Day Lobby Card** — Open **My Schedule** -> pick your match for your private Room ID, Password & Check-In.',
          '**5. Track Standings** — View **My Results**, **Standings**, and **Brackets** anytime.'
        ].join('\n')
      )
    )
    .addSeparatorComponents(s => s.setSpacing(SeparatorSpacingSize.Small))
    .addActionRowComponents(
      new ActionRowBuilder().addComponents(
        btn('m:verify', 'Verify BGMI ID', ButtonStyle.Primary),
        btn('m:join_code', 'Join with Code', ButtonStyle.Secondary),
        btn('m:my_team', 'My Team', ButtonStyle.Secondary),
        btn('m:brackets', 'Brackets', ButtonStyle.Secondary)
      )
    );

  return {
    components: [container],
    files: [],
    flags: MessageFlags.IsComponentsV2
  };
}
