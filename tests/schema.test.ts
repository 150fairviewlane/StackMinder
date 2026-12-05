import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { withService, withUser } from '../src/db.js';
import { closeTestDb, createUser, resetDb, testDb } from './helpers/db.js';

const db = testDb();
let alice: string;
let bob: string;

beforeEach(async () => {
  await resetDb();
  alice = await createUser('alice@example.com');
  bob = await createUser('bob@example.com');
});
afterAll(closeTestDb);

async function aliceProject(name = 'Recipe app') {
  return withUser(db, alice, async (tx) => {
    const r = await tx.query(`insert into projects (user_id, name) values ($1, $2) returning id`, [alice, name]);
    return r.rows[0].id as string;
  });
}

describe('schema and row-level security', () => {
  it('creates a profile automatically on sign-up', async () => {
    const r = await db.query('select email, plan, display_name from profiles where id = $1', [alice]);
    expect(r.rows[0]).toMatchObject({ email: 'alice@example.com', plan: 'free', display_name: 'alice' });
  });

  it('lets a user see only their own projects and lessons', async () => {
    const p = await aliceProject();
    await withUser(db, alice, (tx) =>
      tx.query(`insert into lessons (user_id, project_id, title, fix) values ($1, $2, 'CORS error', 'add origin')`, [alice, p]),
    );
    const bobSees = await withUser(db, bob, async (tx) => ({
      projects: (await tx.query('select * from projects')).rowCount,
      lessons: (await tx.query('select * from lessons')).rowCount,
    }));
    expect(bobSees).toEqual({ projects: 0, lessons: 0 });
    const aliceSees = await withUser(db, alice, async (tx) => (await tx.query('select * from lessons')).rowCount);
    expect(aliceSees).toBe(1);
  });

  it('blocks writing rows on behalf of someone else', async () => {
    await expect(
      withUser(db, bob, (tx) => tx.query(`insert into projects (user_id, name) values ($1, 'sneaky')`, [alice])),
    ).rejects.toThrow(/row-level security/);
  });

  it("blocks attaching a lesson to another user's project", async () => {
    const p = await aliceProject();
    await expect(
      withUser(db, bob, (tx) =>
        tx.query(`insert into lessons (user_id, project_id, title) values ($1, $2, 'x')`, [bob, p]),
      ),
    ).rejects.toThrow(/row-level security/);
  });

  it("cannot change or delete another user's lesson", async () => {
    const p = await aliceProject();
    await withUser(db, alice, (tx) =>
      tx.query(`insert into lessons (user_id, project_id, title) values ($1, $2, 'mine')`, [alice, p]),
    );
    const res = await withUser(db, bob, async (tx) => ({
      upd: (await tx.query(`update lessons set title = 'hacked'`)).rowCount,
      del: (await tx.query(`delete from lessons`)).rowCount,
    }));
    expect(res).toEqual({ upd: 0, del: 0 });
  });

  it('does not let a user upgrade their own plan', async () => {
    await expect(
      withUser(db, alice, (tx) => tx.query(`update profiles set plan = 'pro' where id = $1`, [alice])),
    ).rejects.toThrow(/permission denied/);
    // but they can change their display name
    await withUser(db, alice, (tx) => tx.query(`update profiles set display_name = 'Al' where id = $1`, [alice]));
  });

  it('keeps third-party tokens away from signed-in users', async () => {
    await withService(db, (tx) =>
      tx.query(`insert into integration_secrets (user_id, provider, ciphertext) values ($1, 'github', 'x')`, [alice]),
    );
    await expect(withUser(db, alice, (tx) => tx.query('select * from integration_secrets'))).rejects.toThrow(
      /permission denied/,
    );
  });

  it('gives anonymous visitors nothing', async () => {
    const tx = await db.connect();
    try {
      await tx.query('begin; set local role anon');
      await expect(tx.query('select * from lessons')).rejects.toThrow(/permission denied/);
    } finally {
      await tx.query('rollback');
      tx.release();
    }
  });

  it('updates worked/failed counters from fix outcomes', async () => {
    const p = await aliceProject();
    const lessonId = await withUser(db, alice, async (tx) => {
      const r = await tx.query(`insert into lessons (user_id, project_id, title) values ($1, $2, 'x') returning id`, [alice, p]);
      const id = r.rows[0].id;
      await tx.query(`insert into fix_outcomes (user_id, lesson_id, worked) values ($1, $2, true), ($1, $2, true), ($1, $2, false)`, [alice, id]);
      return id;
    });
    const r = await db.query('select fix_worked_count, fix_failed_count from lessons where id = $1', [lessonId]);
    expect(r.rows[0]).toEqual({ fix_worked_count: 2, fix_failed_count: 1 });
  });

  it('search_lessons finds similar errors and respects privacy', async () => {
    const p = await aliceProject();
    await withUser(db, alice, (tx) =>
      tx.query(
        `insert into lessons (user_id, project_id, title, error_signature, problem, fix) values
         ($1, $2, 'Supabase RLS blocks insert', 'new row violates row-level security policy for table <name>', 'Insert failed after enabling RLS', 'Add an insert policy with check (user_id = auth.uid())'),
         ($1, $2, 'Vite port already in use', 'error: listen eaddrinuse: address already in use <port>', 'Dev server would not start', 'Kill the old process or change the port')`,
        [alice, p],
      ),
    );
    const hits = await withUser(db, alice, async (tx) =>
      (await tx.query(`select title, score from search_lessons($1, $2, $3, 5)`, [
        'new row violates row-level security policy for table "todos"',
        'new row violates row-level security policy for table <name>',
        p,
      ])).rows,
    );
    expect(hits[0].title).toBe('Supabase RLS blocks insert');
    expect(hits[0].score).toBeGreaterThan(0);

    const bobHits = await withUser(db, bob, async (tx) =>
      (await tx.query(`select * from search_lessons('row-level security policy', null, null, 5)`)).rowCount,
    );
    expect(bobHits).toBe(0);
  });
});
