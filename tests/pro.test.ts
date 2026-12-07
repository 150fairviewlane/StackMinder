// Pro features: autopilot (daily auto-sync, weekly auto-PR), plan gating,
// export for everyone, and the extra prices at checkout.
// Real Postgres with row-level security; GitHub and Stripe simulated.

import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import Stripe from 'stripe';
import { createApp } from '../src/app.js';
import { runAutoPush, runAutoSync } from '../src/automation/autopilot.js';
import { saveSecret } from '../src/integrations/secrets.js';
import { fakeGithub } from './helpers/fake-github.js';
import { closeTestDb, createUser, resetDb, testDb } from './helpers/db.js';

process.env.ENCRYPTION_KEY = 'test-encryption-key-0123456789abcdef';
process.env.CRON_SECRET = 'cron-secret-pro-tests';
process.env.APP_URL = 'https://stackminder.example';
process.env.STRIPE_WEBHOOK_SECRET = 'whsec_test_secret';
process.env.STRIPE_PRICE_BUILDER_MONTHLY = 'price_bm';
process.env.STRIPE_PRICE_FOUNDING_YEARLY = 'price_fy';
process.env.STRIPE_PRICE_PRO_MONTHLY = 'price_pro';

const db = testDb();
afterAll(closeTestDb);

const users: Record<string, string> = {};
const as = (name: string) => ({ Authorization: `Bearer ${name}` });
const day = (iso: string) => new Date(iso);

function makeApp(fetchImpl?: typeof fetch, stripe?: Stripe) {
  return createApp({
    db,
    stripe,
    fetchImpl,
    verifyToken: async (t) => (users[t] ? { id: users[t]!, email: `${t}@example.com` } : null),
  });
}

const commits = [
  { sha: 'c1', message: 'Fix login loop when session cookie expired', date: '2026-11-20T10:00:00Z', files: [{ filename: 'src/auth.ts', patch: '+refresh()' }] },
  { sha: 'c2', message: 'Add pricing page', date: '2026-11-21T10:00:00Z' },
];

async function projectFor(user: string, name: string) {
  return (
    await db.query(`insert into projects (user_id, name, github_repo) values ($1, $2, 'dave/recipes') returning id`, [users[user], name])
  ).rows[0].id as string;
}

beforeEach(async () => {
  await resetDb();
  users.pat = await createUser('pat@example.com', 'pro');
  users.bo = await createUser('bo@example.com', 'builder');
  vi.restoreAllMocks();
});

describe('autopilot settings', () => {
  it('needs Pro to turn on auto-sync or auto-PRs', async () => {
    const app = makeApp();
    const bo = await projectFor('bo', 'Bo app');
    const pat = await projectFor('pat', 'Pat app');

    const denied = await request(app).patch(`/api/projects/${bo}`).set(as('bo')).send({ auto_sync: true });
    expect(denied.status).toBe(402);
    expect((await request(app).patch(`/api/projects/${bo}`).set(as('bo')).send({ auto_push_file: 'AGENTS.md' })).status).toBe(402);
    // Turning automation off is always allowed.
    expect((await request(app).patch(`/api/projects/${bo}`).set(as('bo')).send({ auto_sync: false })).status).toBe(200);

    const ok = await request(app).patch(`/api/projects/${pat}`).set(as('pat')).send({ auto_sync: true, auto_push_file: 'replit.md' });
    expect(ok.status).toBe(200);
    expect(ok.body.project).toMatchObject({ auto_sync: true, auto_push_file: 'replit.md' });
    // Only the three agent files are allowed.
    expect((await request(app).patch(`/api/projects/${pat}`).set(as('pat')).send({ auto_push_file: 'package.json' })).status).toBe(400);
  });
});

describe('auto-sync', () => {
  it('imports new GitHub history once a day for Pro projects only', async () => {
    const gh = fakeGithub({ repo: 'dave/recipes', commits, files: {} });
    const pat = await projectFor('pat', 'Pat app');
    const bo = await projectFor('bo', 'Bo app');
    await db.query(`update projects set auto_sync = true where id in ($1, $2)`, [pat, bo]);
    await saveSecret(db, users.pat!, 'github', 'test-token');
    await saveSecret(db, users.bo!, 'github', 'test-token');

    const first = await runAutoSync(db, day('2026-12-01T03:00:00Z'), { fetchImpl: gh.fetchImpl });
    const mine = first.find((r) => r.projectId === pat)!;
    expect(mine.errors).toEqual([]);
    expect(mine.github).toBe(1);
    // The builder's project stays as it was (they may have downgraded).
    expect(first.find((r) => r.projectId === bo)).toMatchObject({ skipped: 'plan' });
    const lessons = await db.query(`select title from lessons where project_id = $1`, [pat]);
    expect(lessons.rows.map((r) => r.title).join()).toMatch(/login loop/i);
    expect((await db.query(`select count(*)::int as n from lessons where project_id = $1`, [bo])).rows[0].n).toBe(0);

    // Not due again a few hours later.
    expect(await runAutoSync(db, day('2026-12-01T09:00:00Z'), { fetchImpl: gh.fetchImpl })).toEqual([]);
    // Next day it runs again but adds nothing new.
    const next = await runAutoSync(db, day('2026-12-02T03:00:00Z'), { fetchImpl: gh.fetchImpl });
    expect(next.find((r) => r.projectId === pat)).toMatchObject({ github: 0, errors: [] });
  });

  it('reports a bad token as an error instead of failing the whole run', async () => {
    const gh = fakeGithub({ repo: 'dave/recipes', commits, files: {} });
    const pat = await projectFor('pat', 'Pat app');
    await db.query(`update projects set auto_sync = true where id = $1`, [pat]);
    await saveSecret(db, users.pat!, 'github', 'wrong-token');
    const r = await runAutoSync(db, day('2026-12-01T03:00:00Z'), { fetchImpl: gh.fetchImpl });
    expect(r[0]!.errors[0]).toMatch(/^GitHub:/);
  });
});

describe('auto-PR', () => {
  it('opens a weekly lessons PR and skips when nothing changed', async () => {
    const gh = fakeGithub({ repo: 'dave/recipes', commits: [], files: { 'replit.md': '# Recipes\n' } });
    const pat = await projectFor('pat', 'Pat app');
    await db.query(`update projects set auto_push_file = 'replit.md' where id = $1`, [pat]);
    await db.query(`insert into lessons (user_id, project_id, title, fix, fix_worked_count) values ($1, $2, 'RLS blocks insert', 'Add an insert policy', 2)`, [users.pat, pat]);

    // No GitHub token yet.
    expect(await runAutoPush(db, day('2026-12-01T03:00:00Z'), { fetchImpl: gh.fetchImpl })).toEqual([{ projectId: pat, skipped: 'no_github' }]);
    await saveSecret(db, users.pat!, 'github', 'test-token');
    await db.query(`update projects set last_auto_push_at = null where id = $1`, [pat]);

    const first = await runAutoPush(db, day('2026-12-01T03:00:00Z'), { fetchImpl: gh.fetchImpl });
    expect(first).toEqual([{ projectId: pat, prUrl: 'https://github.com/dave/recipes/pull/1' }]);
    const branch = Object.keys(gh.branches).find((b) => b.startsWith('stackminder/lessons-'))!;
    expect(gh.branches[branch]!['replit.md']).toContain('RLS blocks insert');
    expect((await db.query(`select status from push_requests where project_id = $1`, [pat])).rows).toEqual([{ status: 'open' }]);

    // Not due again the next day.
    expect(await runAutoPush(db, day('2026-12-02T03:00:00Z'), { fetchImpl: gh.fetchImpl })).toEqual([]);

    // A week later, after the PR was merged, the same lessons mean no new PR.
    gh.branches.main!['replit.md'] = gh.branches[branch]!['replit.md']!;
    const later = await runAutoPush(db, day('2026-12-08T03:00:00Z'), { fetchImpl: gh.fetchImpl });
    expect(later).toEqual([{ projectId: pat, unchanged: true }]);
    expect(gh.pulls).toHaveLength(1);
  });

  it('skips empty projects and people without Pro', async () => {
    const gh = fakeGithub({ repo: 'dave/recipes', commits: [], files: {} });
    const pat = await projectFor('pat', 'Empty');
    const bo = await projectFor('bo', 'Bo app');
    await db.query(`update projects set auto_push_file = 'AGENTS.md' where id in ($1, $2)`, [pat, bo]);
    await db.query(`insert into lessons (user_id, project_id, title, fix) values ($1, $2, 'x', 'y')`, [users.bo, bo]);
    const r = await runAutoPush(db, day('2026-12-01T03:00:00Z'), { fetchImpl: gh.fetchImpl });
    expect(r).toEqual(expect.arrayContaining([{ projectId: pat, skipped: 'empty' }, { projectId: bo, skipped: 'plan' }]));
    expect(gh.pulls).toHaveLength(0);
  });

  it('runs from the scheduler endpoint', async () => {
    const app = makeApp();
    expect((await request(app).post('/internal/cron?task=autopilot')).status).toBe(401);
    const r = await request(app).post('/internal/cron?task=autopilot').set('Authorization', 'Bearer cron-secret-pro-tests');
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ synced: [], pushed: [] });
  });
});

describe('export', () => {
  it('gives anyone, on any plan, their own memory as JSON or Markdown', async () => {
    users.free = await createUser('free@example.com');
    const app = makeApp();
    const p = (await db.query(`insert into projects (user_id, name) values ($1, 'Garden') returning id`, [users.free])).rows[0].id;
    await db.query(`insert into lessons (user_id, project_id, title, fix, error_signature) values ($1, $2, 'Images 404 after deploy', 'Use the public folder', 'GET /img/a.png 404')`, [users.free, p]);
    await db.query(`insert into rules (user_id, project_id, rule) values ($1, $2, 'Keep images in public/')`, [users.free, p]);
    // Someone else's data must not leak.
    await db.query(`insert into lessons (user_id, title, fix) values ($1, 'Pat secret lesson', 'z')`, [users.pat]);

    const json = await request(app).get('/api/export').set(as('free'));
    expect(json.status).toBe(200);
    expect(json.headers['content-disposition']).toMatch(/attachment; filename="stackminder-export-\d{4}-\d{2}-\d{2}\.json"/);
    expect(json.body.projects.map((x: any) => x.name)).toEqual(['Garden']);
    expect(json.body.lessons.map((x: any) => x.title)).toEqual(['Images 404 after deploy']);
    expect(json.body.rules.map((x: any) => x.rule)).toEqual(['Keep images in public/']);

    const md = await request(app).get('/api/export?format=markdown').set(as('free'));
    expect(md.status).toBe(200);
    expect(md.headers['content-type']).toMatch(/text\/markdown/);
    expect(md.text).toContain('## Garden');
    expect(md.text).toContain('### Images 404 after deploy');
    expect(md.text).toContain('- Keep images in public/');
    expect(md.text).not.toContain('Pat secret lesson');

    expect((await request(app).get('/api/export?format=csv').set(as('free'))).status).toBe(400);
  });
});

describe('extra prices', () => {
  it('accepts Pro monthly and Founding yearly at checkout', async () => {
    const stripe = new Stripe('sk_test_fake_key_for_tests');
    const create = vi.spyOn(stripe.checkout.sessions, 'create').mockResolvedValue({ url: 'https://checkout.stripe.com/c/pay/cs_test_2' } as never);
    const app = makeApp(undefined, stripe);
    const pro = await request(app).post('/api/billing/checkout').set(as('bo')).send({ price: 'pro_monthly' });
    expect(pro.status).toBe(200);
    expect(create.mock.calls[0]![0]).toMatchObject({ line_items: [{ price: 'price_pro', quantity: 1 }] });
    const fy = await request(app).post('/api/billing/checkout').set(as('bo')).send({ price: 'founding_yearly' });
    expect(fy.status).toBe(200);
    expect(create.mock.calls[1]![0]).toMatchObject({ line_items: [{ price: 'price_fy', quantity: 1 }] });
    // Team seats are bought from the team page, not here.
    expect((await request(app).post('/api/billing/checkout').set(as('bo')).send({ price: 'team_monthly' })).status).toBe(400);
  });
});
