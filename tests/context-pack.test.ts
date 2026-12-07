import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { withUser } from '../src/db.js';
import { findProject } from '../src/core/memory.js';
import { buildContextPack } from '../src/packs/contextPack.js';
import { closeTestDb, createUser, resetDb, testDb } from './helpers/db.js';

const db = testDb();
let u: string;
let recipes: string;

beforeEach(async () => {
  await resetDb();
  u = await createUser('dave@example.com', 'builder');
  const ins = async (name: string) => (await db.query(`insert into projects (user_id, name, description) values ($1, $2, 'A recipe site') returning id`, [u, name])).rows[0].id;
  recipes = await ins('Recipes');
  const other = await ins('Budget');
  await db.query(`insert into rules (user_id, project_id, rule, reason) values ($1, $2, 'Always use pnpm', 'lockfile'), ($1, null, 'Ask before schema changes', null)`, [u, recipes]);
  await db.query(
    `insert into lessons (user_id, project_id, title, error_signature, fix, tags, fix_worked_count, times_seen) values
       ($1, $2, 'RLS blocks insert', 'new row violates row-level security policy', 'Add insert policy', '{supabase,rls}', 3, 2),
       ($1, $2, 'Blank preview', '', 'Bind Vite to 0.0.0.0', '{vite}', 0, 1),
       ($1, $3, 'Supabase auth redirect to localhost', '', 'Set Site URL in Supabase', '{supabase,auth}', 1, 1),
       ($1, $3, 'Unrelated python thing', '', 'pip install', '{python}', 5, 5),
       ($1, $2, 'No fix yet', 'boom', '', '{}', 0, 9)`,
    [u, recipes, other],
  );
});
afterAll(closeTestDb);

describe('context pack', () => {
  it('lists rules and the best lessons first, plus related lessons from other projects', async () => {
    const md = await withUser(db, u, async (tx) => buildContextPack(tx, (await findProject(tx, recipes))!, { now: new Date('2026-12-05') }));
    expect(md).toMatch(/^# Project playbook and memory: Recipes/);
    expect(md).toContain('_From StackMinder, 2026-12-05.');
    expect(md).toContain('- Always use pnpm (why: lockfile)');
    expect(md).toContain('- Ask before schema changes');
    expect(md.indexOf('RLS blocks insert')).toBeLessThan(md.indexOf('Blank preview'));
    expect(md).toContain('Supabase auth redirect to localhost** _(from Budget)_');
    expect(md).not.toContain('Unrelated python thing');
    expect(md).not.toContain('No fix yet');
    expect(md).toContain('Error looks like: `new row violates row-level security policy`');
  });

  it('stays under the size cap', async () => {
    for (let i = 0; i < 40; i++) {
      await db.query(`insert into lessons (user_id, project_id, title, fix) values ($1, $2, $3, $4)`, [u, recipes, `Lesson ${i}`, 'x'.repeat(500)]);
    }
    const md = await withUser(db, u, async (tx) => buildContextPack(tx, (await findProject(tx, recipes))!, { maxChars: 6000 }));
    expect(md.length).toBeLessThanOrEqual(6000);
    expect(md).toContain('## How to use this');
  });

  it('is available from the dashboard API for the owner only', async () => {
    const other = await createUser('eve@example.com');
    const app = createApp({ db, verifyToken: async (t) => ({ id: t === 'dave' ? u : other, email: null }) });
    const ok = await request(app).get(`/api/projects/${recipes}/context-pack`).set('Authorization', 'Bearer dave');
    expect(ok.body.markdown).toContain('RLS blocks insert');
    const no = await request(app).get(`/api/projects/${recipes}/context-pack`).set('Authorization', 'Bearer eve');
    expect(no.status).toBe(404);
  });
});
