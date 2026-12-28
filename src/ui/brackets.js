import {
  ActionRowBuilder,
  AttachmentBuilder,
  ButtonBuilder,
  ButtonStyle,
  ContainerBuilder,
  MediaGalleryBuilder,
  MediaGalleryItemBuilder,
  MessageFlags,
  SeparatorSpacingSize,
  StringSelectMenuBuilder,
  TextDisplayBuilder
} from 'discord.js';

import { one, q } from '../db.js';
import { getGuildSettings } from '../settings.js';
import { renderBracketDiagramPng } from './bracket-diagram.js';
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
    `SELECT mt.match_id, mt.slot, mt.check_in_status, t.id AS team_id, t.tag, t.name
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

function formatLobbySummary(lobbies, timezone, includeStaffMeta, page = 0, pageSize = 5) {
  if (!lobbies.length) {
    return includeStaffMeta
      ? 'No matches generated for this stage yet. Click **Plan Lobbies** to build lobbies.'
      : 'No published lobbies for this stage yet.';
  }

  const totalPages = Math.max(1, Math.ceil(lobbies.length / pageSize));
  const safePage = Math.max(0, Math.min(totalPages - 1, page));
  const slice = lobbies.slice(safePage * pageSize, (safePage + 1) * pageSize);

  const lines = [];
  for (const m of slice) {
    const teamTags = m.teams.map(t => `\`${t.slot}.\` [${t.tag}] ${t.name}`);
    const checkedInCount = m.teams.filter(t => t.check_in_status === 'CHECKED_IN').length;
    const credTag = includeStaffMeta
      ? (m.room_id ? ' • 🔑 Room set' : ' • ⚠️ Room unset')
      : '';
    const checkInTag = includeStaffMeta && m.teams.length
      ? ` • ✅ ${checkedInCount}/${m.teams.length} ready`
      : '';
    const statusTag = includeStaffMeta ? ` [${m.status}]` : '';
    const mapTag = m.notes ? ` • ${truncate(m.notes, 30)}` : '';
    lines.push(
      `**M${m.match_number} • Lobby ${m.lobby_name}**${statusTag}${credTag}${checkInTag}${mapTag} — ${formatWhen(m.scheduled_at, timezone)}\n` +
      (teamTags.length ? truncate(teamTags.join(' • '), 300) : '_No teams assigned_')
    );
  }

  if (totalPages > 1) {
    lines.push(`Page **${safePage + 1}/${totalPages}** (${lobbies.length} total lobbies)`);
  }

  return truncate(lines.join('\n\n'), 1024);
}

/**
 * Build interactive stage + lobby brackets overview for staff or players.
 */
export async function buildBracketsOverview(guildId, viewerDiscordId, options = {}) {
  const { stageId = null, staffView = false, page = 0 } = options;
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

  const lobbyPageSize = 5;
  const rowPageSize = 15;
  const maxPages = Math.max(
    1,
    Math.ceil(lobbies.length / lobbyPageSize),
    Math.ceil(Math.max(quals.length, standings.length) / rowPageSize)
  );
  const safePage = Math.max(0, Math.min(maxPages - 1, page));

  const stageLines = stages.map(s => {
    const marker = s.id === selectedStage.id ? '👉 ' : '• ';
    return `${marker}Round ${s.round_number}: **${s.name}** (${s.status}) — ${s.qualified_count} qualified, ${s.eliminated_count} eliminated`;
  });

  const container = new ContainerBuilder()
    .setAccentColor(staffView ? 0xf0b232 : 0x5865f2)
    .addTextDisplayComponents(
      new TextDisplayBuilder().setContent(
        `## Brackets — ${tournament.name} (${selectedStage.name})\n${truncate(stageLines.join('\n'), 1000)}`
      )
    );

  const files = [];
  try {
    const { buffer } = await renderBracketDiagramPng(guildId, { includeDraft: staffView });
    files.push(new AttachmentBuilder(buffer, { name: 'bracket-diagram.png' }));
    container.addMediaGalleryComponents(
      new MediaGalleryBuilder().addItems(
        new MediaGalleryItemBuilder()
          .setURL('attachment://bracket-diagram.png')
          .setDescription(`${tournament.name} visual stage progression`)
      )
    );
  } catch (error) {
    console.error('Could not render bracket PNG:', error);
  }

  const sectionsText = [`**Lobbies & Teams — ${selectedStage.name}**\n${formatLobbySummary(lobbies, settings.timezone, staffView, safePage, lobbyPageSize)}`];

  if (quals.length) {
    const qualSlice = quals.slice(safePage * rowPageSize, (safePage + 1) * rowPageSize);
    const qualLines = qualSlice.map(qRow => {
      const icon = qRow.status === 'QUALIFIED' ? '✅' : '❌';
      return `${icon} **#${qRow.position ?? '—'}** [${qRow.tag}] ${qRow.name} — ${qRow.cumulative_points} pts (${qRow.total_kills} kills)`;
    });
    sectionsText.push(`**Stage Qualification Outcome (${quals.length} teams)**\n${truncate(qualLines.join('\n') || 'No entries on this page.', 900)}`);
  } else if (standings.length) {
    const startIdx = safePage * rowPageSize;
    const standSlice = standings.slice(startIdx, startIdx + rowPageSize);
    const topLines = standSlice.map((r, i) => {
      const wwcd = r.wwcd ? ` • 🍗${r.wwcd}` : '';
      const adj = r.adjustment_points ? ` • adj ${r.adjustment_points > 0 ? `+${r.adjustment_points}` : r.adjustment_points}` : '';
      return `**${startIdx + i + 1}.** [${r.tag}] ${r.name} — **${r.cumulative_points} pts** (${r.total_kills} kills${wwcd}${adj})`;
    });
    sectionsText.push(`**Live Standings (${standings.length} eligible locked teams)**\n${truncate(topLines.join('\n') || 'No entries on this page.', 900)}`);
  } else {
    sectionsText.push(
      `**Confirmed Teams**\n${lockedTeams.length ? truncate(lockedTeams.slice(0, 20).map(t => `[${t.tag}] ${t.name}`).join(' • '), 800) : 'No finalized teams yet.'}`
    );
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
        sectionsText.push(`**Your Team: [${myTeam.tag}] ${myTeam.name}**\n${truncate(summaryParts.join('\n'), 500)}`);
      }
    }
  }

  container
    .addSeparatorComponents(s => s.setSpacing(SeparatorSpacingSize.Small))
    .addTextDisplayComponents(
      new TextDisplayBuilder().setContent(truncate(sectionsText.join('\n\n'), 2500))
    );

  const actionRows = [];

  if (stages.length > 1) {
    actionRows.push(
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

  if (maxPages > 1) {
    const mode = staffView ? 'staff' : 'member';
    actionRows.push(
      row(
        btn(`brackets:page:${mode}:${selectedStage.id}:${safePage - 1}`, '← Prev Page', ButtonStyle.Secondary, safePage <= 0),
        btn(`brackets:page:${mode}:${selectedStage.id}:${safePage + 1}`, 'Next Page →', ButtonStyle.Secondary, safePage >= maxPages - 1)
      )
    );
  }

  if (staffView) {
    actionRows.push(
      row(
        btn(`brackets:post_public:${selectedStage.id}`, 'Post Public', ButtonStyle.Success),
        btn(`brackets:export_csv:${selectedStage.id}`, 'Export CSV', ButtonStyle.Primary),
        btn(`brackets:refresh_staff:${selectedStage.id}`, 'Refresh'),
        btn('s:finish_tournament', 'Finish Event (Admin)', ButtonStyle.Danger),
        btn('s:home', '← Hub', ButtonStyle.Secondary)
      )
    );
  }

  const publicBase = String(process.env.PUBLIC_URL || '').trim().replace(/\/+$/, '');
  if (/^https?:\/\/\S+$/i.test(publicBase) && actionRows.length < 4) {
    actionRows.push(
      row(
        new ButtonBuilder()
          .setLabel('Open Interactive Diagram')
          .setStyle(ButtonStyle.Link)
          .setURL(`${publicBase}/brackets`)
      )
    );
  }

  if (actionRows.length) {
    container.addSeparatorComponents(s => s.setSpacing(SeparatorSpacingSize.Small));
    for (const r of actionRows.slice(0, 4)) {
      container.addActionRowComponents(r);
    }
  }

  return {
    components: [container],
    files,
    flags: MessageFlags.IsComponentsV2,
    allowedMentions: { parse: [] }
  };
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

  const files = [];
  try {
    const { buffer } = await renderBracketDiagramPng(guildId, { includeDraft: false });
    files.push(new AttachmentBuilder(buffer, { name: 'bracket-diagram.png' }));
    container.addMediaGalleryComponents(
      new MediaGalleryBuilder().addItems(
        new MediaGalleryItemBuilder()
          .setURL('attachment://bracket-diagram.png')
          .setDescription(`${tournament.name} visual stage progression`)
      )
    );
  } catch (error) {
    console.error('Could not render public bracket PNG:', error);
  }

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

  const actionButtons = [];
  const publicBase = String(process.env.PUBLIC_URL || '').trim().replace(/\/+$/, '');
  if (/^https?:\/\/\S+$/i.test(publicBase)) {
    actionButtons.push(
      new ButtonBuilder().setLabel('Interactive Diagram').setStyle(ButtonStyle.Link).setURL(`${publicBase}/brackets`)
    );
  }
  if (settings.streamUrl && /^https?:\/\//i.test(settings.streamUrl)) {
    actionButtons.push(
      new ButtonBuilder().setLabel('Watch Live Stream').setStyle(ButtonStyle.Link).setURL(settings.streamUrl)
    );
  }
  if (actionButtons.length) {
    container.addActionRowComponents(new ActionRowBuilder().addComponents(...actionButtons));
  }

  return {
    components: [container],
    flags: MessageFlags.IsComponentsV2,
    allowedMentions: { parse: [] },
    files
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
    const mapTag = m.notes ? ` (${truncate(m.notes, 32)})` : '';
    return `**M${m.match_number} • Lobby ${m.lobby_name}**${mapTag} — ${formatWhen(m.scheduled_at, settings.timezone)}\n-# ${truncate(slots || 'Teams TBA', 350)}`;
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

  if (settings.streamUrl && /^https?:\/\//i.test(settings.streamUrl)) {
    container.addActionRowComponents(
      new ActionRowBuilder().addComponents(
        new ButtonBuilder().setLabel('Watch Live Stream').setStyle(ButtonStyle.Link).setURL(settings.streamUrl)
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
 * Build public Components v2 Standings announcement for the active or given stage.
 */
export async function buildPublicStandingsBoard(guildId, stageId = null) {
  const settings = await getGuildSettings(guildId);
  const tournament = await requireTournament(guildId);
  const stage = stageId
    ? await one('SELECT * FROM stages WHERE id = $1', [stageId])
    : await activeStage(tournament.id);
  if (!stage) return null;

  const rows = await standingsRows(stage.id, tournament.id, undefined, stage.round_number);
  if (!rows.length) return null;

  const lines = rows.slice(0, 20).map((r, i) => {
    const wwcd = r.wwcd ? ` • 🍗${r.wwcd}` : '';
    const played = r.matches_played ? ` • ${r.matches_played}M` : '';
    return `**${i + 1}.** [${r.tag}] ${r.name} — **${r.cumulative_points} pts** (${r.placement_points} place + ${r.total_kills} kills${wwcd}${played})`;
  });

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

  if (settings.streamUrl && /^https?:\/\//i.test(settings.streamUrl)) {
    container.addActionRowComponents(
      new ActionRowBuilder().addComponents(
        new ButtonBuilder().setLabel('Watch Live Stream').setStyle(ButtonStyle.Link).setURL(settings.streamUrl)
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

function csvCell(value) {
  const s = String(value ?? '');
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/**
 * Build downloadable lobbies & standings CSV attachments for a stage.
 */
export async function buildStageCsvAttachments(guildId, stageId) {
  const settings = await getGuildSettings(guildId);
  const stage = await one('SELECT * FROM stages WHERE id = $1', [stageId]);
  if (!stage) return [];

  const [lobbies, standings] = await Promise.all([
    loadStageLobbies(stage.id, true),
    standingsRows(stage.id, stage.tournament_id, undefined, stage.round_number)
  ]);

  const lobbyRows = ['match_number,lobby,status,scheduled_at,map_notes,slot,team_tag,team_name,check_in_status'];
  for (const m of lobbies) {
    const when = formatWhen(m.scheduled_at, settings.timezone);
    if (!m.teams.length) {
      lobbyRows.push([m.match_number, m.lobby_name, m.status, when, m.notes || '', '', '', '', ''].map(csvCell).join(','));
    } else {
      for (const t of m.teams) {
        lobbyRows.push([
          m.match_number,
          m.lobby_name,
          m.status,
          when,
          m.notes || '',
          t.slot,
          t.tag,
          t.name,
          t.check_in_status || 'PENDING'
        ].map(csvCell).join(','));
      }
    }
  }

  const standingRows = ['rank,team_tag,team_name,matches_played,wwcd,total_points,placement_points,kill_points,adjustment_points,total_kills,best_rank'];
  standings.forEach((r, idx) => {
    standingRows.push([
      idx + 1,
      r.tag,
      r.name,
      r.matches_played || 0,
      r.wwcd || 0,
      r.cumulative_points,
      r.placement_points,
      r.kill_points || 0,
      r.adjustment_points || 0,
      r.total_kills,
      r.best_rank ?? ''
    ].map(csvCell).join(','));
  });

  const slug = stage.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'stage';
  return [
    new AttachmentBuilder(Buffer.from(lobbyRows.join('\n'), 'utf8'), { name: `${slug}-lobbies.csv` }),
    new AttachmentBuilder(Buffer.from(standingRows.join('\n'), 'utf8'), { name: `${slug}-standings.csv` })
  ];
}

/**
 * Build public Components v2 Podium announcement when an Admin finishes a tournament.
 */
export function buildPublicChampionBoard(tournament, finalStage, standings) {
  const medals = ['🥇', '🥈', '🥉'];
  const podium = standings.slice(0, 3).map((r, i) =>
    `${medals[i]} **#${i + 1} [${r.tag}] ${r.name}** — **${r.cumulative_points} pts** (${r.placement_points} place + ${r.total_kills} kills)`
  );
  const rest = standings.slice(3, 12).map((r, i) =>
    `**${i + 4}.** [${r.tag}] ${r.name} — ${r.cumulative_points} pts • ${r.total_kills} kills`
  );

  const container = new ContainerBuilder()
    .setAccentColor(0x23a55a)
    .addTextDisplayComponents(
      new TextDisplayBuilder().setContent(
        `# 🏆 Tournament Complete — ${tournament.name}\n**Final Stage:** ${finalStage ? finalStage.name : 'Finals'}`
      )
    )
    .addSeparatorComponents(s => s.setSpacing(SeparatorSpacingSize.Small))
    .addTextDisplayComponents(
      new TextDisplayBuilder().setContent(
        `### Official Champions\n${podium.join('\n') || '_No standings recorded._'}`
      )
    );

  if (rest.length) {
    container
      .addSeparatorComponents(s => s.setSpacing(SeparatorSpacingSize.Small))
      .addTextDisplayComponents(
        new TextDisplayBuilder().setContent(`### Final Top Placements\n${truncate(rest.join('\n'), 1800)}`)
      );
  }

  return {
    components: [container],
    flags: MessageFlags.IsComponentsV2,
    allowedMentions: { parse: [] }
  };
}
