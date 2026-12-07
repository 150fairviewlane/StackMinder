// Product analytics: allow-listed events and an admin-only totals report.

import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { productReport, trackEvent, pruneEvents } from '../src/analytics/product.js';
import { DEMO_USER_ID } from '../src/api/auth.js';
import { closeTestDb, createUser, resetDb, testDb } from './helpers/db.js';

const db = testDb();
afterAll(closeTestDb);
process.env.ADMIN_EMAILS = 'Boss@Example.com, other@example.com';

describe('product analytics', () => {
  const users: Record<string, string> = {};
  const app = createApp({ db, verifyToken: async (t) => (users[t] ? { id: users[t]!, email: `${t}@example.com` } : null) });
  const as = (x: string) => ({ Authorization: `Bearer ${x}` });

  beforeEach(async () => {
    await resetDb();
    await db.query('truncate public.product_events');
    users.boss = await createUser('boss@example.com');
    users.ann = await createUser('ann@example.com');
    users.bo = await createUser('bo@example.com');
  });

  it('stores only allow-listed events and values, no text', async () => {
    await request(app).post('/api/events').set(as('ann')).send({ name: 'tool_picked', props: { tool: 'Lovable' } }).expect(204);
    await request(app).post('/api/events').set(as('ann')).send({ name: 'tool_picked', props: { tool: 'my secret app <script>' } }).expect(204);
    expect((await request(app).post('/api/events').set(as('ann')).send({ name: 'page_text', props: { text: 'hi' } })).status).toBe(400);
    expect(await trackEvent(db, null, 'nope')).toBe(false);
    await trackEvent(db, DEMO_USER_ID, 'demo_opened');
    const rows = (await db.query('select user_id, name, value from product_events order by id')).rows;
    expect(rows).toEqual([
      { user_id: users.ann, name: 'tool_picked', value: 'lovable' },
      { user_id: users.ann, name: 'tool_picked', value: 'other' },
      { user_id: null, name: 'demo_opened', value: null },
    ]);
    await db.query(`update product_events set created_at = now() - interval '200 days' where name = 'demo_opened'`);
    expect(await pruneEvents(db)).toBe(1);
  });

  it('report: setup funnel, sources, saves; admins only', async () => {
    // Ann gets all the way to a save; Bo makes a project and stops.
    const pa = (await request(app).post('/api/projects').set(as('ann')).send({ name: 'Shop' }).expect(200)).body.project;
    await request(app).post('/api/projects').set(as('bo')).send({ name: 'Blog' }).expect(200);
    const key = (await request(app).post('/api/keys').set(as('ann')).send({ label: 'Replit' })).body;
    await db.query('update api_keys set last_used_at = now() where id = $1', [key.id]);
    await db.query(`insert into check_events (user_id, project_id, tool, mcp_tool, moment, result_count) values ($1, $2, 'replit', 'get_project_context', 'task_start', 0), ($1, $2, 'replit', 'find_similar_error', 'error', 2)`, [users.ann, pa.id]);
    await request(app).post('/api/lessons').set(as('ann')).send({ title: 'CORS fix', fix: 'Allow the origin' });
    await db.query(`insert into import_runs (user_id, project_id, source, status) values ($1, $2, 'netlify', 'done'), ($1, $2, 'tally', 'failed')`, [users.ann, pa.id]);
    await request(app).post('/api/events').set(as('bo')).send({ name: 'onboarding_hidden' }).expect(204);

    expect((await request(app).get('/api/admin/analytics').set(as('ann'))).status).toBe(404);
    const r = (await request(app).get('/api/admin/analytics?days=30').set(as('boss')).expect(200)).body;
    expect(r.signups).toBe(3);
    expect(r.funnel.map((f: any) => [f.step, f.people, f.stuck_here])).toEqual([
      ['signed_up', 3, 1], ['project', 2, 1], ['connected', 1, 0], ['checked', 1, 0], ['lesson', 1, 0], ['save', 1, 0],
    ]);
    expect(r.tools).toEqual([{ tool: 'replit', people: 1, checks: 2 }]);
    expect(r.sources.imports).toEqual(expect.arrayContaining([{ source: 'tally', people: 1, runs: 1, failed: 1 }]));
    expect(r.weekly).toHaveLength(8);
    expect(r.weekly.at(-1)).toMatchObject({ memory_saves: 1, active_people: 1 });
    expect(r.events).toEqual([{ name: 'onboarding_hidden', value: null, times: 1, people: 1 }]);
    expect(JSON.stringify(r)).not.toMatch(/example\.com|Shop|Blog|CORS/);

    const me = (await request(app).get('/api/me').set(as('boss'))).body;
    expect(me.is_admin).toBe(true);
    expect((await request(app).get('/api/me').set(as('ann'))).body.is_admin).toBe(false);
    expect((await productReport(db, { days: 9999 })).days).toBe(365);
  });

  it('the look-only demo can send events but nothing else', async () => {
    const demoApp = createApp({ db, demoMode: 'public', verifyToken: async () => null });
    await request(demoApp).post('/api/events').set(as('demo')).send({ name: 'demo_signup_clicked' }).expect(204);
    expect((await request(demoApp).post('/api/lessons').set(as('demo')).send({ title: 'x', fix: 'y' })).status).toBe(403);
    expect((await request(demoApp).get('/api/admin/analytics').set(as('demo'))).status).toBe(404);
    expect((await db.query(`select user_id from product_events`)).rows).toEqual([{ user_id: null }]);
  });
});
