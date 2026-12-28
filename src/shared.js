import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ContainerBuilder,
  EmbedBuilder,
  MediaGalleryBuilder,
  MediaGalleryItemBuilder,
  MessageFlags,
  ModalBuilder,
  PermissionFlagsBits,
  PermissionsBitField,
  SectionBuilder,
  SeparatorBuilder,
  SeparatorSpacingSize,
  TextDisplayBuilder,
  TextInputBuilder,
  TextInputStyle
} from 'discord.js';
import { createHmac, randomInt } from 'node:crypto';
import { DateTime } from 'luxon';

import { config } from './config.js';
import { pool, one, q } from './db.js';
import { getGuildSettings } from './settings.js';

export function userError(message) {
  const error = new Error(message);
  error.userMessage = message;
  return error;
}

export function truncate(value, max = 1000) {
  const valueText = String(value ?? '');
  return valueText.length > max ? `${valueText.slice(0, max - 1)}…` : valueText;
}

export function chunk(array, size) {
  const result = [];
  for (let i = 0; i < array.length; i += size) {
    result.push(array.slice(i, i + size));
  }
  return result;
}

export function intField(value, name, min, max) {
  const n = Number.parseInt(String(value ?? '').trim(), 10);
  if (!Number.isFinite(n) || n < min || n > max) {
    throw userError(`${name} must be an integer between ${min} and ${max}.`);
  }
  return n;
}

export function parseDateTime(dateText, timeText, timezone = config.timezone) {
  const date = String(dateText || '').trim();
  const time = String(timeText || '').trim();

  const dt = DateTime.fromISO(`${date}T${time}`, { zone: timezone });
  if (!dt.isValid) {
    throw userError('Use date YYYY-MM-DD and 24-hour time HH:mm, for example 2026-12-05 and 19:00.');
  }

  return dt;
}

export function formatWhen(value, timezone = config.timezone) {
  const dt = DateTime.fromJSDate(new Date(value), { zone: 'utc' })
    .setZone(timezone);

  return dt.toFormat('dd LLL yyyy, HH:mm ZZZZ');
}

export function formatNames(tag, ign, policy) {
  const cleanIgn = String(ign || '').trim();
  const base = policy === 'IGN' ? cleanIgn : `[${tag}] ${cleanIgn}`;

  const discordNickname = base.slice(0, 32);
  const expectedMatchName = policy === 'IGN' ? cleanIgn : discordNickname;

  return { discordNickname, expectedMatchName };
}

export function seededOrder(teams, seed) {
  return [...teams]
    .map(team => ({
      team,
      key: createHmac('sha256', seed).update(team.id).digest('hex')
    }))
    .sort((a, b) => a.key.localeCompare(b.key))
    .map(x => x.team);
}

export function memberRoleIds(member) {
  if (!member) return [];
  if (Array.isArray(member.roles)) return member.roles;
  if (member.roles?.cache) return [...member.roles.cache.keys()];
  return [];
}

export function hasManageGuild(member) {
  if (!member?.permissions) return false;
  if (typeof member.permissions.has === 'function') {
    return member.permissions.has(PermissionFlagsBits.ManageGuild);
  }
  try {
    const perms = new PermissionsBitField(BigInt(member.permissions));
    return perms.has(PermissionFlagsBits.ManageGuild);
  } catch {
    return false;
  }
}

export function isAdmin(interaction) {
  if (interaction.memberPermissions?.has?.(PermissionFlagsBits.ManageGuild)) return true;
  return hasManageGuild(interaction.member);
}

export function isStaffWithSettings(interaction, settings) {
  if (isAdmin(interaction)) return true;
  const roles = memberRoleIds(interaction.member);
  const staffRoleId = settings?.staffRoleId || config.staffRoleId;
  return Boolean(staffRoleId && roles.includes(staffRoleId));
}

export async function isStaff(interaction) {
  if (isAdmin(interaction)) return true;
  const settings = await getGuildSettings(interaction.guildId);
  return isStaffWithSettings(interaction, settings);
}

export async function requireStaff(interaction) {
  if (!await isStaff(interaction)) {
    await replyEphemeral(interaction, { content: '❌ Staff only (Mod role or Manage Server).' });
    return false;
  }
  return true;
}

export async function requireAdmin(interaction) {
  if (!isAdmin(interaction)) {
    await replyEphemeral(interaction, {
      content: '❌ Admin only — requires the Discord **Manage Server** permission.'
    });
    return false;
  }
  return true;
}

export function generateJoinCode(length = 6) {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let out = '';
  for (let i = 0; i < length; i += 1) {
    out += alphabet[randomInt(alphabet.length)];
  }
  return out;
}

export const section = (markdownText, button) =>
  new SectionBuilder()
    .addTextDisplayComponents(
      new TextDisplayBuilder().setContent(truncate(markdownText, 1200))
    )
    .setButtonAccessory(button);

/**
 * Build a clean native Components v2 container response without legacy Embed conversion.
 */
export function cardPayload({
  title,
  subtitle = '',
  accentColor = 0x5865f2,
  blocks = [],
  sections = [],
  rows = [],
  files = [],
  allowedMentions = null
}) {
  const container = new ContainerBuilder().setAccentColor(accentColor);
  const header = [title ? `## ${title}` : '', subtitle].filter(Boolean).join('\n');
  if (header) {
    container.addTextDisplayComponents(new TextDisplayBuilder().setContent(truncate(header, 1600)));
  }

  for (const block of blocks.filter(Boolean)) {
    container
      .addSeparatorComponents(s => s.setSpacing(SeparatorSpacingSize.Small))
      .addTextDisplayComponents(new TextDisplayBuilder().setContent(truncate(block, 2400)));
  }

  if (sections.length) {
    container.addSeparatorComponents(s => s.setSpacing(SeparatorSpacingSize.Small));
    for (const sec of sections) {
      container.addSectionComponents(sec);
    }
  }

  if (rows.length) {
    container.addSeparatorComponents(s => s.setSpacing(SeparatorSpacingSize.Small));
    for (const r of rows.slice(0, 5)) {
      container.addActionRowComponents(r);
    }
  }

  const out = {
    components: [container],
    files,
    flags: MessageFlags.IsComponentsV2
  };
  if (allowedMentions) out.allowedMentions = allowedMentions;
  return out;
}

/**
 * Short native Components v2 confirmation or alert card.
 */
export function noticePayload(title, message, accentColor = 0x23a55a, rows = []) {
  return cardPayload({
    title,
    subtitle: message,
    accentColor,
    rows,
    allowedMentions: { parse: [] }
  });
}

/**
 * Defer in-place when inside an existing ephemeral workspace, or open a new ephemeral reply otherwise.
 */
export async function deferSmart(interaction) {
  if (interaction.message?.flags?.has?.(MessageFlags.Ephemeral)) {
    await deferInPlace(interaction);
  } else {
    await deferEphemeral(interaction);
  }
}

/**
 * Convert any legacy { content, embeds, components } payload into a styled Components v2 Container.
 */
export function toV2Payload(payload = {}) {
  const alreadyV2 = Boolean(payload.flags && (payload.flags & MessageFlags.IsComponentsV2));
  if (alreadyV2) {
    const out = {
      components: payload.components || [],
      files: payload.files ?? [],
      flags: payload.flags
    };
    if (payload.allowedMentions) out.allowedMentions = payload.allowedMentions;
    return out;
  }

  const firstEmbed = payload.embeds?.[0]?.data || payload.embeds?.[0] || null;
  const accentColor = firstEmbed?.color ?? 0x5865f2;
  const container = new ContainerBuilder().setAccentColor(accentColor);

  const textBlocks = [];
  if (payload.content) textBlocks.push(String(payload.content));

  for (const rawEmbed of payload.embeds || []) {
    const e = rawEmbed?.data || rawEmbed;
    if (!e) continue;
    const lines = [];
    if (e.title) lines.push(`## ${e.title}`);
    if (e.description) lines.push(e.description);
    for (const f of e.fields || []) {
      lines.push(`**${f.name}**\n${f.value}`);
    }
    if (e.footer?.text) {
      lines.push(`-# ${e.footer.text}`);
    }
    if (lines.length) textBlocks.push(lines.join('\n\n'));
  }

  const combinedText = textBlocks.join('\n\n').trim() || 'Ready.';
  container.addTextDisplayComponents(
    new TextDisplayBuilder().setContent(truncate(combinedText, 3500))
  );

  for (const rawEmbed of payload.embeds || []) {
    const e = rawEmbed?.data || rawEmbed;
    if (e?.image?.url) {
      container.addMediaGalleryComponents(
        new MediaGalleryBuilder().addItems(
          new MediaGalleryItemBuilder().setURL(e.image.url)
        )
      );
    }
  }

  const actionRows = payload.components || [];
  if (actionRows.length) {
    container.addSeparatorComponents(
      new SeparatorBuilder().setSpacing(SeparatorSpacingSize.Small)
    );
    for (const actionRow of actionRows.slice(0, 5)) {
      container.addActionRowComponents(actionRow);
    }
  }

  const out = {
    components: [container],
    files: payload.files ?? [],
    flags: MessageFlags.IsComponentsV2
  };
  if (payload.allowedMentions) out.allowedMentions = payload.allowedMentions;
  return out;
}

export async function replyEphemeral(interaction, payload) {
  const v2 = toV2Payload(payload);
  if (interaction.replied || interaction.deferred) {
    const { flags: _f, ...editData } = v2;
    return interaction.editReply(editData);
  }
  return interaction.reply({
    ...v2,
    flags: v2.flags | MessageFlags.Ephemeral
  });
}

export async function deferEphemeral(interaction) {
  if (!interaction.replied && !interaction.deferred) {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  }
}

export async function deferInPlace(interaction) {
  if (!interaction.replied && !interaction.deferred) {
    if (interaction.isMessageComponent?.() || interaction.isFromMessage?.()) {
      await interaction.deferUpdate();
    } else {
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    }
  }
}

export async function errorReply(interaction, error) {
  console.error(error);
  const message = error.userMessage || 'Something went wrong. Staff should check the bot logs.';
  const errPayload = toV2Payload({
    embeds: [embed('Action Blocked', `❌ ${message}`, 0xf23f43)]
  });

  try {
    if (interaction.deferred || interaction.replied) {
      await interaction.followUp({
        ...errPayload,
        flags: errPayload.flags | MessageFlags.Ephemeral
      });
    } else {
      await interaction.reply({
        ...errPayload,
        flags: errPayload.flags | MessageFlags.Ephemeral
      });
    }
  } catch {
    // Interaction may have expired.
  }
}

export async function notifyStaff(client, guildId, content) {
  if (!client?.isReady()) return;
  const settings = await getGuildSettings(guildId);
  const channelId = settings.staffChannelId;
  if (!channelId) return;

  try {
    const channel = await client.channels.fetch(channelId);
    if (!channel?.isTextBased()) return;

    await channel.send({
      content: truncate(content, 1900),
      allowedMentions: { parse: [] }
    });
  } catch (error) {
    console.error('Could not notify staff:', error);
  }
}

export function lobbyLabelForIndex(index) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
  if (index < alphabet.length) return alphabet[index];
  const first = alphabet[Math.floor(index / alphabet.length) - 1] || 'Z';
  const second = alphabet[index % alphabet.length];
  return `${first}${second}`;
}

export const btn = (customId, label, style = ButtonStyle.Secondary, disabled = false) =>
  new ButtonBuilder()
    .setCustomId(customId)
    .setLabel(label)
    .setStyle(style)
    .setDisabled(disabled);

export const row = (...components) =>
  new ActionRowBuilder().addComponents(...components);

export function text(customId, label, style = TextInputStyle.Short, options = {}) {
  const builder = new TextInputBuilder()
    .setCustomId(customId)
    .setLabel(label)
    .setStyle(style)
    .setRequired(options.required ?? true);

  if (options.maxLength) builder.setMaxLength(options.maxLength);
  if (options.placeholder) builder.setPlaceholder(options.placeholder);
  if (options.value !== undefined && options.value !== null && options.value !== '') {
    builder.setValue(String(options.value));
  }

  return builder;
}

export function makeModal(customId, title, rows) {
  const modal = new ModalBuilder().setCustomId(customId).setTitle(title);
  for (const actionRow of rows) modal.addComponents(actionRow);
  return modal;
}

export function embed(title, description = '', color = 0x5865f2) {
  return new EmbedBuilder()
    .setColor(color)
    .setTitle(truncate(title, 256))
    .setDescription(truncate(description, 4000))
    .setTimestamp();
}

export async function activeTournament(guildId, clientOrPool = pool) {
  const { rows } = await clientOrPool.query(
    `SELECT * FROM tournaments
     WHERE guild_id = $1 AND status = 'ACTIVE'
     ORDER BY created_at DESC
     LIMIT 1`,
    [guildId]
  );
  return rows[0] || null;
}

export async function requireTournament(guildId, clientOrPool = pool) {
  const tournament = await activeTournament(guildId, clientOrPool);
  if (!tournament) {
    throw userError('No active tournament. Ask an Admin to click **Create Tournament** first.');
  }
  return tournament;
}

export async function activeStage(tournamentId, clientOrPool = pool) {
  const { rows } = await clientOrPool.query(
    `SELECT * FROM stages
     WHERE tournament_id = $1 AND status = 'ACTIVE'
     ORDER BY round_number DESC
     LIMIT 1`,
    [tournamentId]
  );
  return rows[0] || null;
}

export async function requireStage(tournamentId, clientOrPool = pool) {
  const stage = await activeStage(tournamentId, clientOrPool);
  if (!stage) throw userError('No active stage found.');
  return stage;
}

export async function getPlayer(guildId, discordUserId, clientOrPool = pool) {
  const { rows } = await clientOrPool.query(
    `SELECT * FROM players
     WHERE guild_id = $1 AND discord_user_id = $2`,
    [guildId, discordUserId]
  );
  return rows[0] || null;
}

export async function getTeamForUser(tournamentId, discordUserId, clientOrPool = pool) {
  const { rows } = await clientOrPool.query(
    `SELECT t.*, tm.role AS member_role
     FROM team_members tm
     JOIN teams t ON t.id = tm.team_id
     WHERE tm.tournament_id = $1 AND tm.discord_user_id = $2`,
    [tournamentId, discordUserId]
  );
  return rows[0] || null;
}

export async function standingsRows(stageId, tournamentId, clientOrPool = pool, roundNumber = 1) {
  const { rows } = await clientOrPool.query(
    `WITH adj AS (
       SELECT team_id, COALESCE(SUM(points), 0)::int AS adjustment_points
       FROM team_adjustments
       WHERE stage_id = $1
       GROUP BY team_id
     )
     SELECT
       t.id,
       t.tag,
       t.name,
       COUNT(r.match_id)::int AS matches_played,
       COUNT(*) FILTER (WHERE r.rank = 1)::int AS wwcd,
       COALESCE(adj.adjustment_points, 0)::int AS adjustment_points,
       (COALESCE(SUM(r.total_points), 0) + COALESCE(adj.adjustment_points, 0))::int AS cumulative_points,
       COALESCE(SUM(r.placement_points), 0)::int AS placement_points,
       COALESCE(SUM(r.kill_points), 0)::int AS kill_points,
       COALESCE(SUM(r.kills), 0)::int AS total_kills,
       MIN(r.rank) AS best_rank
     FROM teams t
     LEFT JOIN adj ON adj.team_id = t.id
     LEFT JOIN match_teams mt ON mt.team_id = t.id
     LEFT JOIN matches m
       ON m.id = mt.match_id
      AND m.stage_id = $1
      AND m.status = 'PUBLISHED'
     LEFT JOIN results r
       ON r.match_id = m.id
      AND r.team_id = t.id
      AND r.status = 'PUBLISHED'
     WHERE t.tournament_id = $2
       AND t.roster_locked = TRUE
       AND (
         $3::int = 1
         OR EXISTS (
           SELECT 1
           FROM qualifications q_in
           WHERE q_in.next_stage_id = $1
             AND q_in.team_id = t.id
             AND q_in.status = 'QUALIFIED'
         )
       )
     GROUP BY t.id, t.tag, t.name, adj.adjustment_points
     ORDER BY
       cumulative_points DESC,
       wwcd DESC,
       placement_points DESC,
       total_kills DESC,
       best_rank ASC NULLS LAST,
       t.tag ASC`,
    [stageId, tournamentId, roundNumber]
  );
  return rows;
}

export function parseResultCsv(raw, teamByTag, settings = config) {
  const lines = String(raw || '')
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(Boolean);

  if (!lines.length) {
    throw userError('Provide at least one TAG,rank,kills row.');
  }

  const seenTags = new Set();
  const seenRanks = new Set();
  const maxRank = teamByTag.size;
  const placementTable = settings.placementPoints || config.placementPoints;
  const killMultiplier = Number.isFinite(settings.killPointsPerKill)
    ? settings.killPointsPerKill
    : config.killPointsPerKill;

  const rows = lines.map((line, index) => {
    const parts = line.split(',').map(x => String(x ?? '').trim());
    if (parts.length !== 3) {
      throw userError(`Line ${index + 1}: expected format TAG,rank,kills.`);
    }

    const [tagRaw, rankRaw, killsRaw] = parts;
    const tag = tagRaw.toUpperCase();

    if (!teamByTag.has(tag)) {
      throw userError(`Line ${index + 1}: unknown team tag "${tagRaw}".`);
    }
    if (seenTags.has(tag)) {
      throw userError(`Line ${index + 1}: duplicate team tag "${tag}".`);
    }

    if (!/^\d+$/.test(rankRaw) || !/^\d+$/.test(killsRaw)) {
      throw userError(`Line ${index + 1}: rank and kills must be integers.`);
    }

    const rank = Number.parseInt(rankRaw, 10);
    const kills = Number.parseInt(killsRaw, 10);

    if (!Number.isFinite(rank) || rank < 1 || rank > maxRank) {
      throw userError(`Line ${index + 1}: rank must be between 1 and ${maxRank}.`);
    }
    if (!Number.isFinite(kills) || kills < 0) {
      throw userError(`Line ${index + 1}: kills must be zero or a positive integer.`);
    }
    if (seenRanks.has(rank)) {
      throw userError(`Line ${index + 1}: duplicate rank ${rank}.`);
    }

    seenTags.add(tag);
    seenRanks.add(rank);

    const placementPoints = placementTable[rank - 1] ?? 0;
    const killPoints = kills * killMultiplier;

    return {
      teamId: teamByTag.get(tag),
      tag,
      rank,
      kills,
      placementPoints,
      killPoints,
      totalPoints: placementPoints + killPoints
    };
  });

  if (rows.length !== teamByTag.size) {
    throw userError(
      `Expected ${teamByTag.size} result rows, one for every team in the match, but received ${rows.length}.`
    );
  }

  return rows;
}
