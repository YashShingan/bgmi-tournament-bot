import { config } from './config.js';
import { pool, one, tx, audit } from './db.js';

const SETTING_COLUMNS = new Map([
  ['staffRoleId', 'staff_role_id'],
  ['verifiedRoleId', 'verified_role_id'],
  ['qualifiedRoleId', 'qualified_role_id'],
  ['eliminatedRoleId', 'eliminated_role_id'],
  ['bracketViewerRoleId', 'bracket_viewer_role_id'],
  ['staffChannelId', 'staff_channel_id'],
  ['publicChannelId', 'public_channel_id'],
  ['autoAnnounce', 'auto_announce'],
  ['timezone', 'timezone'],
  ['teamSize', 'team_size'],
  ['maxSubs', 'max_subs'],
  ['teamsPerMatch', 'teams_per_match'],
  ['matchesPerDay', 'matches_per_day'],
  ['nicknamePolicy', 'nickname_policy'],
  ['placementPoints', 'placement_points'],
  ['killPointsPerKill', 'kill_points_per_kill'],
  ['mapRotation', 'map_rotation'],
  ['streamUrl', 'stream_url'],
  ['autoThreads', 'auto_threads'],
  ['requireTwoPersonApproval', 'require_two_person_approval'],
  ['panelMemberChannelId', 'panel_member_channel_id'],
  ['panelMemberMessageId', 'panel_member_message_id'],
  ['panelStaffChannelId', 'panel_staff_channel_id'],
  ['panelStaffMessageId', 'panel_staff_message_id']
]);

function rowToSettings(row) {
  const s = row || {};
  const placement = Array.isArray(s.placement_points) && s.placement_points.length
    ? s.placement_points.map(n => Number(n))
    : config.placementPoints;

  return {
    guildId: s.guild_id || config.guildId,
    staffRoleId: s.staff_role_id ?? config.staffRoleId,
    verifiedRoleId: s.verified_role_id ?? config.verifiedRoleId,
    qualifiedRoleId: s.qualified_role_id ?? config.qualifiedRoleId,
    eliminatedRoleId: s.eliminated_role_id ?? config.eliminatedRoleId,
    bracketViewerRoleId: s.bracket_viewer_role_id ?? config.bracketViewerRoleId,
    staffChannelId: s.staff_channel_id ?? config.staffChannelId,
    publicChannelId: s.public_channel_id ?? '',
    autoAnnounce: s.auto_announce ?? true,
    timezone: s.timezone || config.timezone,
    teamSize: s.team_size ?? config.teamSize,
    maxSubs: s.max_subs ?? config.maxSubs,
    teamsPerMatch: s.teams_per_match ?? config.teamsPerMatch,
    matchesPerDay: s.matches_per_day ?? config.matchesPerDay,
    nicknamePolicy: s.nickname_policy || config.nicknamePolicy,
    placementPoints: placement,
    killPointsPerKill: s.kill_points_per_kill ?? config.killPointsPerKill,
    mapRotation: s.map_rotation || 'Erangel,Miramar,Sanhok,Erangel',
    streamUrl: s.stream_url || '',
    autoThreads: s.auto_threads ?? false,
    requireTwoPersonApproval: s.require_two_person_approval ?? false,
    panelMemberChannelId: s.panel_member_channel_id || '',
    panelMemberMessageId: s.panel_member_message_id || '',
    panelStaffChannelId: s.panel_staff_channel_id || '',
    panelStaffMessageId: s.panel_staff_message_id || ''
  };
}

/**
 * Load effective guild settings, merging DB overrides over .env defaults.
 */
export async function getGuildSettings(guildId, clientOrPool = pool) {
  if (!guildId) return rowToSettings(null);
  const row = await one(
    'SELECT * FROM guild_settings WHERE guild_id = $1',
    [guildId]
  ).catch(async err => {
    if (clientOrPool !== pool) {
      const res = await clientOrPool.query(
        'SELECT * FROM guild_settings WHERE guild_id = $1',
        [guildId]
      );
      return res.rows[0] || null;
    }
    throw err;
  });
  return rowToSettings(row);
}

/**
 * Persist partial guild settings overrides and optionally write an audit entry.
 */
export async function upsertGuildSettings(guildId, patch, actorId = null, recordAudit = true) {
  return tx(async c => {
    const beforeRes = await c.query(
      'SELECT * FROM guild_settings WHERE guild_id = $1 FOR UPDATE',
      [guildId]
    );
    const before = beforeRes.rows[0] || null;

    await c.query(
      `INSERT INTO guild_settings (guild_id, updated_by)
       VALUES ($1, $2)
       ON CONFLICT (guild_id) DO NOTHING`,
      [guildId, actorId]
    );

    const assignments = ['updated_by = $2', 'updated_at = now()'];
    const params = [guildId, actorId];
    const auditAfter = {};

    for (const [key, value] of Object.entries(patch)) {
      const col = SETTING_COLUMNS.get(key);
      if (!col) continue;
      params.push(key === 'placementPoints' && value !== null ? JSON.stringify(value) : value);
      const cast = key === 'placementPoints' ? '::jsonb' : '';
      assignments.push(`${col} = $${params.length}${cast}`);
      auditAfter[key] = value;
    }

    const updatedRes = await c.query(
      `UPDATE guild_settings
       SET ${assignments.join(', ')}
       WHERE guild_id = $1
       RETURNING *`,
      params
    );

    if (recordAudit && actorId) {
      await audit(
        {
          guildId,
          actorId,
          action: 'GUILD_SETTINGS_UPDATED',
          entityType: 'guild_settings',
          entityId: guildId,
          before: before ? { updatedAt: before.updated_at } : null,
          after: auditAfter
        },
        c
      );
    }

    return rowToSettings(updatedRes.rows[0]);
  });
}
