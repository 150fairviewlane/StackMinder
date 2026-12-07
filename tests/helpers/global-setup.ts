// Builds a fresh local test database before the test run:
// the Supabase shim first, then the real schema.
import fs from 'node:fs';
import pg from 'pg';

export const ADMIN_URL = process.env.TEST_ADMIN_URL ?? 'postgresql://postgres@localhost:5432/postgres';
export const TEST_DB = 'stackminder_test';

export default async function setup() {
  const admin = new pg.Client({ connectionString: ADMIN_URL });
  await admin.connect();
  await admin.query(`drop database if exists ${TEST_DB} with (force)`);
  await admin.query(`create database ${TEST_DB}`);
  await admin.end();

  const url = ADMIN_URL.replace(/\/[^/]*$/, `/${TEST_DB}`);
  const db = new pg.Client({ connectionString: url });
  await db.connect();
  await db.query(fs.readFileSync('db/local/supabase-shim.sql', 'utf8'));
  await db.query(fs.readFileSync('db/schema.sql', 'utf8'));
  // Semantic search tables, when this Postgres has pgvector (as Supabase does).
  const vector = (await db.query(`select exists (select 1 from pg_available_extensions where name = 'vector') as ok`)).rows[0].ok;
  if (vector) await db.query(fs.readFileSync('db/vector.sql', 'utf8'));
  const { seedLibrary } = await import('../../src/library/library.js');
  await seedLibrary(db as never);
  await db.end();
  process.env.TEST_DATABASE_URL = url;
}
