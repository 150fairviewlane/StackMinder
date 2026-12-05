import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { config } from './config.js';

export type Db = pg.Pool;
export type Tx = pg.PoolClient;

const here = path.dirname(fileURLToPath(import.meta.url));
export const SCHEMA_PATH = path.resolve(here, '..', 'db', 'schema.sql');

// Postgres returns bigint (count(*)) as text; small counts are safe as numbers.
pg.types.setTypeParser(20, (v) => Number(v));

export function createPool(connectionString = config.databaseUrl): Db {
  if (!connectionString) {
    throw new Error('SUPABASE_DB_URL is not set. Add it in Replit Secrets (see README).');
  }
  const local = /@(localhost|127\.0\.0\.1)[:/]/.test(connectionString);
  return new pg.Pool({
    connectionString,
    max: 10,
    // Supabase's pooler uses its own certificate authority. With
    // SUPABASE_DB_CA_CERT set the connection is fully verified; without it the
    // link is still encrypted but the server certificate is not checked.
    ssl: local ? undefined : config.databaseCaCert ? { ca: config.databaseCaCert, rejectUnauthorized: true } : { rejectUnauthorized: false },
  });
}

/**
 * Run work as a signed-in user. Row-level security applies, exactly as it
 * would for that user in Supabase: they can only see and change their rows.
 */
export async function withUser<T>(db: Db, userId: string, fn: (tx: Tx) => Promise<T>): Promise<T> {
  const tx = await db.connect();
  try {
    await tx.query('begin');
    await tx.query('set local role authenticated');
    await tx.query(
      `select set_config('request.jwt.claims', $1, true), set_config('request.jwt.claim.sub', $2, true)`,
      [JSON.stringify({ sub: userId, role: 'authenticated' }), userId],
    );
    const out = await fn(tx);
    await tx.query('commit');
    return out;
  } catch (err) {
    await tx.query('rollback').catch(() => {});
    throw err;
  } finally {
    tx.release();
  }
}

/** Run work with the server's own privileges (bypasses row-level security). */
export async function withService<T>(db: Db, fn: (tx: Tx) => Promise<T>): Promise<T> {
  const tx = await db.connect();
  try {
    await tx.query('begin');
    const out = await fn(tx);
    await tx.query('commit');
    return out;
  } catch (err) {
    await tx.query('rollback').catch(() => {});
    throw err;
  } finally {
    tx.release();
  }
}

/** Apply db/schema.sql. Safe to run repeatedly. */
export async function applySchema(db: Db): Promise<void> {
  const sql = fs.readFileSync(SCHEMA_PATH, 'utf8');
  await db.query(sql);
}

export async function schemaInstalled(db: Db): Promise<boolean> {
  const r = await db.query(`select to_regclass('public.lessons') is not null as ok`);
  return Boolean(r.rows[0]?.ok);
}
