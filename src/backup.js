import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { pool, q } from './db.js';

const TABLES = [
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

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const backupsDir = path.join(__dirname, '..', 'backups');

await fs.mkdir(backupsDir, { recursive: true });

const snapshot = {
  exportedAt: new Date().toISOString(),
  tables: {}
};

for (const table of TABLES) {
  snapshot.tables[table] = await q(`SELECT * FROM ${table}`);
}

const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const outFile = path.join(backupsDir, `backup-${stamp}.json`);
await fs.writeFile(outFile, JSON.stringify(snapshot, null, 2), 'utf8');

console.log(`Backup written to ${outFile} (${TABLES.length} tables).`);
await pool.end();
