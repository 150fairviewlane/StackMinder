import { createPool, type Db } from '../../src/db.js';

export const TEST_DATABASE_URL =
  process.env.TEST_DATABASE_URL ?? 'postgresql://postgres@localhost:5432/stackminder_test';

let pool: Db | undefined;

export function testDb(): Db {
  pool ??= createPool(TEST_DATABASE_URL);
  return pool;
}

export async function closeTestDb() {
  await pool?.end();
  pool = undefined;
}

/** Remove all users (and, through cascades, all their data). */
export async function resetDb() {
  const db = testDb();
  await db.query('truncate auth.users cascade');
  await db.query('truncate public.stripe_events');
}

/** Create a Supabase-style user. Returns the user id. */
export async function createUser(email: string, plan = 'free'): Promise<string> {
  const db = testDb();
  const r = await db.query(`insert into auth.users (email) values ($1) returning id`, [email]);
  const id = r.rows[0].id as string;
  if (plan !== 'free') await db.query(`update public.profiles set plan = $2 where id = $1`, [id, plan]);
  return id;
}
