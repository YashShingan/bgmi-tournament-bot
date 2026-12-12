import {
  ButtonStyle,
  ContainerBuilder,
  MessageFlags,
  SeparatorSpacingSize,
  StringSelectMenuBuilder,
  TextDisplayBuilder
} from 'discord.js';

import { one, q } from '../db.js';
import { getGuildSettings } from '../settings.js';
import {
  activeStage,
  btn,
  chunk,
  embed,
  formatWhen,
  getTeamForUser,
  requireTournament,
  row,
  standingsRows,
  truncate
} from '../shared.js';

async function loadStageLobbies(stageId, includeDraft) {
  const matches = await q(
    `SELECT * FROM matches
     WHERE stage_id = $1
       AND ($2::boolean = TRUE OR status = 'PUBLISHED')
     ORDER BY day_date, match_number, lobby_name`,
    [stageId, includeDraft]
  );

  if (!matches.length) return [];

  const matchIds = matches.map(m => m.id);
  const assignments = await q(
    `SELECT mt.match_id, mt.slot, t.id AS team_id, t.tag, t.name
     FROM match_teams mt
     JOIN teams t ON t.id = mt.team_id
     WHERE mt.match_id = ANY($1::text[])
     ORDER BY mt.match_id, mt.slot`,
    [matchIds]
  );

  const byMatch = new Map();
  for (const a of assignments) {
    if (!byMatch.has(a.match_id)) byMatch.set(a.match_id, []);
    byMatch.get(a.match_id).push(a);
  }

  return matches.map(m => ({
    ...m,
    teams: byMatch.get(m.id) || []
  }));
}

function formatLobbySummary(lobbies, timezone, includeStaffMeta) {
  if (!lobbies.length) {
    return includeStaffMeta
      ? 'No matches generated for this stage yet. Click **Generate Day Plan** to build lobbies.'
      : 'No published lobbies for this stage yet.';
  }

  const lines = [];
  for (const m of lobbies.slice(0, 8)) {
    const teamTags = m.teams.map(t => `\`${t.slot}.\` [${t.tag}] ${t.name}`);
    const credTag = includeStaffMeta
      ? (m.room_id ? ' • 🔑 Room set' : ' • ⚠️ Room unset')
      : '';
    const statusTag = includeStaffMeta ? ` [${m.status}]` : '';
    lines.push(
      `**M${m.match_number} • Lobby ${m.lobby_name}**${statusTag}${credTag} — ${formatWhen(m.scheduled_at, timezone)} (${m.teams.length} teams)\n` +
      (teamTags.length ? truncate(teamTags.join(' • '), 350) : '_No teams assigned_')
    );
  }

  if (lobbies.length > 8) {
    lines.push(`…and **${lobbies.length - 8}** more lobby/match entries.`);
  }

  return truncate(lines.join('\n\n'), 3500);
}

/**
 * Build interactive stage + lobby brackets overview for staff or players.
 */
export async function buildBracketsOverview(guildId, viewerDiscordId, options = {}) {
  const { stageId = null, staffView = false } = options;
  const settings = await getGuildSettings(guildId);
  const tournament = await requireTournament(guildId);

  const stages = await q(
    `SELECT s.*,
            COUNT(q.team_id) FILTER (WHERE q.status = 'QUALIFIED')::int AS qualified_count,
            COUNT(q.team_id) FILTER (WHERE q.status = 'ELIMINATED')::int AS eliminated_count
     FROM stages s
     LEFT JOIN qualifications q ON q.stage_id = s.id
     WHERE s.tournament_id = $1
     GROUP BY s.id
     ORDER BY s.round_number`,
    [tournament.id]
  );

  if (!stages.length) {
    return { embeds: [embed(tournament.name, 'No stages created yet.')], components: [] };
  }

  const selectedStage = (stageId && stages.find(s => s.id === stageId))
    || stages.find(s => s.status === 'ACTIVE')
    || stages[stages.length - 1];

  const [lobbies, quals, standings, lockedTeams] = await Promise.all([
    loadStageLobbies(selectedStage.id, staffView),
    q(
      `SELECT q.*, t.tag, t.name
       FROM qualifications q
       JOIN teams t ON t.id = q.team_id
       WHERE q.stage_id = $1
       ORDER BY q.position ASC NULLS LAST, q.cumulative_points DESC`,
      [selectedStage.id]
    ),
    standingsRows(selectedStage.id, tournament.id, undefined, selectedStage.round_number),
    q(
      `SELECT id, tag, name
       FROM teams
       WHERE tournament_id = $1 AND roster_locked = TRUE
       ORDER BY created_at`,
      [tournament.id]
    )
  ]);

  const stageLines = stages.map(s => {
    const marker = s.id === selectedStage.id ? '👉 ' : '• ';
    return `${marker}Round ${s.round_number}: **${s.name}** (${s.status}) — ${s.qualified_count} qualified, ${s.eliminated_count} eliminated`;
  });

  const mainEmbed = embed(
    `Brackets — ${tournament.name} (${selectedStage.name})`,
    stageLines.join('\n'),
    staffView ? 0xf0b232 : 0x5865f2
  );

  mainEmbed.addFields({
    name: `Lobbies & Teams — ${selectedStage.name}`,
    value: truncate(formatLobbySummary(lobbies, settings.timezone, staffView), 1024)
  });

  if (quals.length) {
    const qualLines = quals.slice(0, 20).map(qRow => {
      const icon = qRow.status === 'QUALIFIED' ? '✅' : '❌';
      return `${icon} **#${qRow.position ?? '—'}** [${qRow.tag}] ${qRow.name} — ${qRow.cumulative_points} pts (${qRow.total_kills} kills)`;
    });
    if (quals.length > 20) qualLines.push(`…and ${quals.length - 20} more teams.`);
    mainEmbed.addFields({
      name: `Stage Qualification Outcome (${quals.length} teams)`,
      value: truncate(qualLines.join('\n'), 1024)
    });
  } else if (standings.length) {
    const topLines = standings.slice(0, 15).map((r, i) =>
      `**${i + 1}.** [${r.tag}] ${r.name} — ${r.cumulative_points} pts • ${r.total_kills} kills`
    );
    mainEmbed.addFields({
      name: `Live Standings (${standings.length} eligible locked teams)`,
      value: truncate(topLines.join('\n'), 1024)
    });
  } else {
    mainEmbed.addFields({
      name: 'Confirmed Teams',
      value: lockedTeams.length
        ? truncate(lockedTeams.slice(0, 20).map(t => `[${t.tag}] ${t.name}`).join(' • '), 1024)
        : 'No finalized teams yet.'
    });
  }

  if (viewerDiscordId && !staffView) {
    const myTeam = await getTeamForUser(tournament.id, viewerDiscordId);
    if (myTeam) {
      const myQual = quals.find(x => x.team_id === myTeam.id);
      const myLobbies = lobbies
        .filter(l => l.teams.some(t => t.team_id === myTeam.id))
        .map(l => `M${l.match_number} Lobby ${l.lobby_name} (${formatWhen(l.scheduled_at, settings.timezone)})`);

      const summaryParts = [];
      if (myQual) {
        summaryParts.push(`Outcome: **${myQual.status}** (#${myQual.position ?? '—'}, ${myQual.cumulative_points} pts)`);
      }
      if (myLobbies.length) {
        summaryParts.push(`Lobbies: ${myLobbies.slice(0, 4).join(' | ')}`);
      }
      if (summaryParts.length) {
        mainEmbed.addFields({
          name: `Your Team: [${myTeam.tag}] ${myTeam.name}`,
          value: truncate(summaryParts.join('\n'), 1024)
        });
      }
    }
  }

  const components = [];

  if (stages.length > 1) {
    components.push(
      row(
        new StringSelectMenuBuilder()
          .setCustomId(`brackets:stage_select:${staffView ? 'staff' : 'member'}`)
          .setPlaceholder('Switch round / stage')
          .setMinValues(1)
          .setMaxValues(1)
          .addOptions(
            stages.slice(0, 25).map(s => ({
              label: truncate(`Round ${s.round_number}: ${s.name} (${s.status})`, 100),
              value: s.id,
              default: s.id === selectedStage.id
            }))
          )
      )
    );
  }

  if (staffView) {
    components.push(
      row(
        btn(`brackets:post_public:${selectedStage.id}`, 'Post Brackets to Public Channel', ButtonStyle.Success),
        btn(`brackets:refresh_staff:${selectedStage.id}`, 'Refresh')
      )
    );
  }

  return { embeds: [mainEmbed], components };
}

/**
 * Build public Components v2 Brackets & Lobbies board (no room credentials or drafts).
 */
export async function buildPublicBracketsBoard(guildId, stageId = null) {
  const settings = await getGuildSettings(guildId);
  const tournament = await requireTournament(guildId);
  const stage = stageId
    ? await one('SELECT * FROM stages WHERE id = $1', [stageId])
    : await activeStage(tournament.id);

  if (!stage) {
    return null;
  }

  const [lobbies, quals, standings] = await Promise.all([
    loadStageLobbies(stage.id, false),
    q(
      `SELECT q.*, t.tag, t.name
       FROM qualifications q
       JOIN teams t ON t.id = q.team_id
       WHERE q.stage_id = $1
       ORDER BY q.position ASC NULLS LAST`,
      [stage.id]
    ),
    standingsRows(stage.id, tournament.id, undefined, stage.round_number)
  ]);

  const container = new ContainerBuilder()
    .setAccentColor(0x5865f2)
    .addTextDisplayComponents(
      new TextDisplayBuilder().setContent(
        `# 🏆 ${tournament.name} — ${stage.name} (Round ${stage.round_number})\nStatus: **${stage.status}**`
      )
    );

  if (lobbies.length) {
    container.addSeparatorComponents(s => s.setSpacing(SeparatorSpacingSize.Small));
    const lobbyChunks = chunk(lobbies.slice(0, 12), 4);
    for (const group of lobbyChunks) {
      const text = group.map(m => {
        const roster = m.teams.map(t => `${t.slot}. [${t.tag}]`).join(' • ');
        return `**M${m.match_number} • Lobby ${m.lobby_name}** — ${formatWhen(m.scheduled_at, settings.timezone)}\n-# ${truncate(roster || 'No teams', 400)}`;
      }).join('\n');
      container.addTextDisplayComponents(new TextDisplayBuilder().setContent(truncate(text, 1800)));
    }
  }

  container.addSeparatorComponents(s => s.setSpacing(SeparatorSpacingSize.Small));
  if (quals.length) {
    const lines = quals.slice(0, 25).map(qRow =>
      `${qRow.status === 'QUALIFIED' ? '✅' : '❌'} **#${qRow.position ?? '—'}** [${qRow.tag}] ${qRow.name} — ${qRow.cumulative_points} pts (${qRow.total_kills} kills)`
    );
    container.addTextDisplayComponents(
      new TextDisplayBuilder().setContent(`### Qualification Results\n${truncate(lines.join('\n'), 1800)}`)
    );
  } else {
    const lines = standings.slice(0, 20).map((r, i) =>
      `**${i + 1}.** [${r.tag}] ${r.name} — ${r.cumulative_points} pts • ${r.total_kills} kills`
    );
    container.addTextDisplayComponents(
      new TextDisplayBuilder().setContent(
        `### Current Standings\n${truncate(lines.join('\n') || 'Standings will appear once results are published.', 1800)}`
      )
    );
  }

  return {
    components: [container],
    flags: MessageFlags.IsComponentsV2,
    allowedMentions: { parse: [] }
  };
}

/**
 * Build public Components v2 Schedule announcement for a date or active stage.
 */
export async function buildPublicScheduleBoard(guildId, dayDate = null) {
  const settings = await getGuildSettings(guildId);
  const tournament = await requireTournament(guildId);
  const stage = await activeStage(tournament.id);
  if (!stage) return null;

  const matches = await q(
    `SELECT * FROM matches
     WHERE stage_id = $1
       AND status = 'PUBLISHED'
       AND ($2::date IS NULL OR day_date = $2::date)
     ORDER BY day_date, match_number, lobby_name
     LIMIT 16`,
    [stage.id, dayDate]
  );

  if (!matches.length) return null;

  const matchIds = matches.map(m => m.id);
  const teams = await q(
    `SELECT mt.match_id, mt.slot, t.tag
     FROM match_teams mt
     JOIN teams t ON t.id = mt.team_id
     WHERE mt.match_id = ANY($1::text[])
     ORDER BY mt.match_id, mt.slot`,
    [matchIds]
  );

  const byMatch = new Map();
  for (const rowItem of teams) {
    if (!byMatch.has(rowItem.match_id)) byMatch.set(rowItem.match_id, []);
    byMatch.get(rowItem.match_id).push(`${rowItem.slot}. [${rowItem.tag}]`);
  }

  const lines = matches.map(m => {
    const slots = (byMatch.get(m.id) || []).join(' • ');
    return `**M${m.match_number} • Lobby ${m.lobby_name}** — ${formatWhen(m.scheduled_at, settings.timezone)}\n-# ${truncate(slots || 'Teams TBA', 350)}`;
  });

  const container = new ContainerBuilder()
    .setAccentColor(0x23a55a)
    .addTextDisplayComponents(
      new TextDisplayBuilder().setContent(
        `# 📅 Schedule Published — ${tournament.name}\n**Stage:** ${stage.name}${dayDate ? ` • **Date:** ${dayDate}` : ''}\n-# Open **My Schedule** on the Member Panel for your private Room ID & Password.`
      )
    )
    .addSeparatorComponents(s => s.setSpacing(SeparatorSpacingSize.Small))
    .addTextDisplayComponents(
      new TextDisplayBuilder().setContent(truncate(lines.join('\n'), 1800))
    );

  return {
    components: [container],
    flags: MessageFlags.IsComponentsV2,
    allowedMentions: { parse: [] }
  };
}

/**
 * Build public Components v2 Standings announcement for the active or given stage.
 */
export async function buildPublicStandingsBoard(guildId, stageId = null) {
  const tournament = await requireTournament(guildId);
  const stage = stageId
    ? await one('SELECT * FROM stages WHERE id = $1', [stageId])
    : await activeStage(tournament.id);
  if (!stage) return null;

  const rows = await standingsRows(stage.id, tournament.id, undefined, stage.round_number);
  if (!rows.length) return null;

  const lines = rows.slice(0, 20).map((r, i) =>
    `**${i + 1}.** [${r.tag}] ${r.name} — **${r.cumulative_points} pts** (${r.placement_points} place + ${r.total_kills} kills)`
  );

  const container = new ContainerBuilder()
    .setAccentColor(0xf0b232)
    .addTextDisplayComponents(
      new TextDisplayBuilder().setContent(
        `# 📊 Official Standings — ${tournament.name}\n**Stage:** ${stage.name} (Round ${stage.round_number})`
      )
    )
    .addSeparatorComponents(s => s.setSpacing(SeparatorSpacingSize.Small))
    .addTextDisplayComponents(
      new TextDisplayBuilder().setContent(truncate(lines.join('\n'), 1800))
    );

  return {
    components: [container],
    flags: MessageFlags.IsComponentsV2,
    allowedMentions: { parse: [] }
  };
}

/**
 * Post a public board to the configured public channel (or an explicit channel override).
 */
export async function postPublicBoard(client, guildId, kind, refId = null, overrideChannelId = null) {
  if (!client?.isReady()) return { sent: false, reason: 'Client not ready.' };

  const settings = await getGuildSettings(guildId);
  const targetChannelId = overrideChannelId || settings.publicChannelId;
  if (!targetChannelId) {
    return { sent: false, reason: 'No Public Announcements Channel is configured in Bot Settings.' };
  }

  const channel = await client.channels.fetch(targetChannelId).catch(() => null);
  if (!channel?.isTextBased()) {
    return { sent: false, reason: 'Configured public channel is missing or not text-based.' };
  }

  let payload = null;
  if (kind === 'schedule') payload = await buildPublicScheduleBoard(guildId, refId);
  else if (kind === 'standings') payload = await buildPublicStandingsBoard(guildId, refId);
  else if (kind === 'brackets') payload = await buildPublicBracketsBoard(guildId, refId);

  if (!payload) {
    return { sent: false, reason: 'Nothing published yet to post for that board.' };
  }

  await channel.send(payload);
  return { sent: true, channelId: targetChannelId };
}
