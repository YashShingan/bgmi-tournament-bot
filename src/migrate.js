import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { pool } from './db.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const schemaPath = path.join(__dirname, '..', 'schema.sql');

/**
 * Apply idempotent schema statements (safe on boot and via `npm run migrate`).
 */
export async function applySchemaMigrations(db = pool) {
  const sql = await fs.readFile(schemaPath, 'utf8');
  await db.query(sql);
}

const entryPath = process.argv[1] ? path.resolve(process.argv[1]) : '';
if (entryPath && entryPath === path.resolve(fileURLToPath(import.meta.url))) {
  await applySchemaMigrations();
  console.log('Database migration complete.');
  await pool.end();
}
