import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { pool, tx } from './db.js';

export const RESTORE_TABLES = [
  'guild_settings',
  'tournaments',
  'players',
  'teams',
  'team_members',
  'team_invites',
  'roster_snapshots',
  'stages',
  'matches',
  'match_teams',
  'results',
  'qualifications',
  'team_adjustments',
  'pending_registrations',
  'audit_log',
  'outbox_jobs',
  'match_reminders'
];

const SERIAL_ID_TABLES = new Set([
  'roster_snapshots',
  'qualifications',
  'audit_log',
  'outbox_jobs'
]);

const JSONB_COLUMNS = new Map([
  ['guild_settings', new Set(['placement_points'])],
  ['stages', new Set(['qualification_rule'])],
  ['pending_registrations', new Set(['raw_payload', 'validation_errors'])],
  ['audit_log', new Set(['before_json', 'after_json'])],
  ['outbox_jobs', new Set(['payload'])]
]);

export function sanitizeIdentifier(name) {
  if (typeof name !== 'string' || !/^[a-z_][a-z0-9_]*$/i.test(name)) {
    throw new Error(`Unsafe SQL identifier: ${String(name)}`);
  }
  return `"${name}"`;
}

export function serializeRestoreValue(table, column, value) {
  if (value === null || value === undefined) return null;
  const jsonCols = JSONB_COLUMNS.get(table);
  if (jsonCols?.has(column)) {
    return typeof value === 'string' ? value : JSON.stringify(value);
  }
  return value;
}

export function buildInsertQuery(table, columns) {
  if (!RESTORE_TABLES.includes(table)) {
    throw new Error(`Unsupported restore table: ${table}`);
  }
  if (!Array.isArray(columns) || !columns.length) {
    throw new Error(`No columns provided for table ${table}`);
  }
  const safeTable = sanitizeIdentifier(table);
  const safeCols = columns.map(sanitizeIdentifier);
  const placeholders = columns.map((_, idx) => `$${idx + 1}`);
  return `INSERT INTO ${safeTable} (${safeCols.join(', ')}) VALUES (${placeholders.join(', ')})`;
}

export function parseRestoreArgs(argv) {
  const args = argv.slice(2);
  let filePath = null;
  let confirmed = false;

  for (const arg of args) {
    if (arg === '--yes' || arg === '-y' || arg === '--confirm') {
      confirmed = true;
    } else if (!arg.startsWith('-') && !filePath) {
      filePath = arg;
    }
  }

  return { filePath, confirmed };
}

export async function restoreSnapshot(snapshot, dbTx = tx) {
  if (!snapshot || typeof snapshot !== 'object' || !snapshot.tables || typeof snapshot.tables !== 'object') {
    throw new Error('Invalid backup JSON: expected top-level { tables: { ... } } object.');
  }

  const counts = {};

  await dbTx(async c => {
    const truncateList = [...RESTORE_TABLES].reverse().map(sanitizeIdentifier).join(', ');
    await c.query(`TRUNCATE TABLE ${truncateList} RESTART IDENTITY CASCADE`);

    for (const table of RESTORE_TABLES) {
      const rows = Array.isArray(snapshot.tables[table]) ? snapshot.tables[table] : [];
      counts[table] = rows.length;
      if (!rows.length) continue;

      const columns = Object.keys(rows[0]);
      const sql = buildInsertQuery(table, columns);

      for (const row of rows) {
        const values = columns.map(col => serializeRestoreValue(table, col, row[col]));
        await c.query(sql, values);
      }

      if (SERIAL_ID_TABLES.has(table)) {
        const safeTable = sanitizeIdentifier(table);
        await c.query(
          `SELECT setval(pg_get_serial_sequence('${table}', 'id'), COALESCE((SELECT MAX(id) FROM ${safeTable}), 1), (SELECT COUNT(*) > 0 FROM ${safeTable}))`
        );
      }
    }
  });

  return counts;
}

async function main() {
  const { filePath, confirmed } = parseRestoreArgs(process.argv);

  if (!filePath || !confirmed) {
    console.error('Usage: npm run restore -- <path-to-backup.json> --yes');
    console.error('Example: npm run restore -- backups/backup-2026-12-12T00-00-00-000Z.json --yes');
    process.exitCode = 1;
    await pool.end();
    return;
  }

  const resolved = path.resolve(filePath);
  const raw = await fs.readFile(resolved, 'utf8');
  const snapshot = JSON.parse(raw);
  const counts = await restoreSnapshot(snapshot);

  const totalRows = Object.values(counts).reduce((sum, n) => sum + n, 0);
  console.log(`Restored ${totalRows} rows across ${RESTORE_TABLES.length} tables from ${resolved}.`);
  for (const table of RESTORE_TABLES) {
    if (counts[table] > 0) {
      console.log(`  - ${table}: ${counts[table]}`);
    }
  }
  await pool.end();
}

const entryPath = process.argv[1] ? path.resolve(process.argv[1]) : '';
if (entryPath && entryPath === path.resolve(fileURLToPath(import.meta.url))) {
  await main();
}
