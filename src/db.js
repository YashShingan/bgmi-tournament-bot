import pg from 'pg';
import { randomBytes, randomUUID } from 'node:crypto';
import { config } from './config.js';

export const pool = new pg.Pool({
  connectionString: config.databaseUrl,
  max: 10
});

export function uuid() {
  return randomUUID();
}

export function shortId(prefix = 'id') {
  return `${prefix}_${randomBytes(6).toString('hex')}`;
}

export async function q(sql, params = []) {
  const result = await pool.query(sql, params);
  return result.rows;
}

export async function one(sql, params = []) {
  const rows = await q(sql, params);
  return rows[0] || null;
}

export async function tx(fn) {
  const client = await pool.connect();

  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

export async function audit(entry, client = pool) {
  const {
    guildId,
    actorId = null,
    action,
    entityType = null,
    entityId = null,
    before = null,
    after = null,
    reason = null
  } = entry;

  await client.query(
    `INSERT INTO audit_log (
       id, guild_id, actor_discord_id, action, entity_type,
       entity_id, before, after, reason
     ) VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8::jsonb,$9)`,
    [
      uuid(),
      guildId,
      actorId,
      action,
      entityType,
      entityId,
      before === null ? null : JSON.stringify(before),
      after === null ? null : JSON.stringify(after),
      reason
    ]
  );
}

export async function enqueue(type, payload, client = pool) {
  await client.query(
    `INSERT INTO outbox_jobs (id, type, payload)
     VALUES ($1, $2, $3::jsonb)`,
    [uuid(), type, JSON.stringify(payload)]
  );
}