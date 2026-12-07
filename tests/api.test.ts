import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { hashKey, resolveApiKey } from '../src/auth/apiKeys.js';
import { createApp } from '../src/app.js';
import { checkRates, healthFor } from '../src/core/checkRate.js';
import { withUser } from '../src/db.js';
import { fakeGithub } from './helpers/fake-github.js';
import { closeTestDb, createUser, resetDb, testDb } from './helpers/db.js';

process.env.ENCRYPTION_KEY = 'test-encryption-key-0123456789abcdef';

const db = testDb();
let alice: string;
let bob: string;
const gh = fakeGithub({
  repo: 'alice/recipes',
  commits: [{ sha: 'f1', message: 'Fix crash when recipe has no image', date: new Date().toISOString(), files: [{ filename: 'src/card.tsx', patch: '+if (!recipe.image) return null;' }] }],
  files: {},
});
const app = createApp({
  db,
  verifyToken: async (t) => (t === 'alice-token' ? { id: alice, email: 'alice@example.com' } : t === 'bob-token' ? { id: bob, email: 'bob@example.com' } : null),
  fetchImpl: gh.fetchImpl,
});
const as = (who: 'alice' | 'bob') => ({ Authorization: `Bearer ${who}-token` });

beforeEach(async () => {
  await resetDb();
  alice = await createUser('alice@example.com');
  bob = await createUser('bob@example.com');
});
afterAll(closeTestDb);

describe('dashboard API', () => {
  it('requires sign-in', async () => {
    expect((await request(app).get('/api/me')).status).toBe(401);
    expect((await request(app).get('/api/me').set('Authorization', 'Bearer nope')).status).toBe(401);
    // demo token only works in demo mode
    expect((await request(app).get('/api/me').set('Authorization', 'Bearer demo')).status).toBe(401);
  });

  it('serves public config and the dashboard page', async () => {
    const c = await request(app).get('/api/config');
    expect(c.body).toHaveProperty('demoMode', false);
    const page = await request(app).get('/memories');
    expect(page.status).toBe(200);
    expect(page.text).toMatch(/<title>StackMinder<\/title>/);
    const lib = await request(app).get('/vendor/supabase.js');
    expect(lib.status).toBe(200);
  });

  it('manages projects, lessons and search for the signed-in user only', async () => {
    const p = await request(app).post('/api/projects').set(as('alice')).send({ name: 'Recipes', github_repo: 'https://github.com/alice/recipes' });
    expect(p.status).toBe(200);
    expect(p.body.project.github_repo).toBe('alice/recipes');
    const pid = p.body.project.id;

    const l = await request(app).post('/api/lessons').set(as('alice')).send({
      project_id: pid,
      title: 'Stripe webhook signature fails',
      error_message: 'Webhook signature verification failed. No signatures found matching the expected signature for payload.',
      fix: 'Use express.raw() for the webhook route so the body is not parsed first',
      tags: ['stripe'],
    });
    expect(l.status).toBe(200);
    expect(l.body.created).toBe(true);

    const s = await request(app).get('/api/search').query({ q: 'Error: Webhook signature verification failed' }).set(as('alice'));
    expect(s.body.results[0].title).toBe('Stripe webhook signature fails');

    const list = await request(app).get('/api/lessons').query({ q: 'stripe' }).set(as('alice'));
    expect(list.body.lessons).toHaveLength(1);

    // Bob sees nothing and cannot touch Alice's data.
    expect((await request(app).get('/api/lessons').set(as('bob'))).body.lessons).toHaveLength(0);
    expect((await request(app).patch(`/api/lessons/${l.body.lesson.id}`).set(as('bob')).send({ title: 'x' })).status).toBe(404);
    expect((await request(app).delete(`/api/projects/${pid}`).set(as('bob'))).status).toBe(404);

    const edit = await request(app).patch(`/api/lessons/${l.body.lesson.id}`).set(as('alice')).send({ status: 'outdated' });
    expect(edit.body.lesson.status).toBe('outdated');
    expect((await request(app).delete(`/api/lessons/${l.body.lesson.id}`).set(as('alice'))).status).toBe(200);
  });

  it('explains plan limits with an upgrade hint', async () => {
    // Free includes 3 projects, so the cross-project memory shows from day one.
    for (const name of ['One', 'Two', 'Three']) await request(app).post('/api/projects').set(as('alice')).send({ name }).expect(200);
    const fourth = await request(app).post('/api/projects').set(as('alice')).send({ name: 'Four' });
    expect(fourth.status).toBe(402);
    expect(fourth.body.upgrade).toBe(true);
    expect(fourth.body.error).toMatch(/3 projects/);
  });

  it('validates input', async () => {
    const r = await request(app).post('/api/lessons').set(as('alice')).send({ title: '' });
    expect(r.status).toBe(400);
    expect((await request(app).get('/api/lessons/not-a-uuid').set(as('alice'))).status).toBe(404);
  });

  it('creates tool keys (shown once) and revokes them', async () => {
    const k = await request(app).post('/api/keys').set(as('alice')).send({ label: 'Claude' });
    expect(k.body.key).toMatch(/^smk_/);
    // Keys made before the rename (dfx_) still work.
    const legacy = 'dfx_' + 'a'.repeat(32);
    await db.query(`insert into api_keys (user_id, label, key_prefix, key_hash) values ($1, 'Old', 'dfx_aaaaaa', $2)`, [alice, hashKey(legacy)]);
    expect((await resolveApiKey(db, legacy))?.userId).toBe(alice);
    expect(await resolveApiKey(db, 'xyz_' + 'a'.repeat(32))).toBeNull();
    await db.query(`delete from api_keys where label = 'Old'`);
    expect(k.body.mcp_url_with_key).toContain(k.body.key);
    const keys = await request(app).get('/api/keys').set(as('alice'));
    expect(keys.body.keys[0]).not.toHaveProperty('key_hash');
    expect(keys.body.keys[0].label).toBe('Claude');
    await request(app).post('/api/keys').set(as('alice')).send({ label: 'Replit' });
    const third = await request(app).post('/api/keys').set(as('alice')).send({ label: 'Cursor' });
    expect(third.status).toBe(402); // free plan: 2 tools
    expect((await request(app).delete(`/api/keys/${k.body.id}`).set(as('alice'))).status).toBe(200);
  });

  it('gives copy-ready setup text for each tool', async () => {
    const s = await request(app).get('/api/setup').set(as('alice'));
    expect(s.body.tools.map((t: { id: string }) => t.id)).toEqual(['replit', 'claude', 'chatgpt', 'lovable', 'cursor', 'claude-code', 'codex', 'grok']);
    const codex = s.body.tools.find((t: { id: string }) => t.id === 'codex');
    expect(codex.oauth.join(' ')).toMatch(/codex mcp add stackminder --url http.*\/mcp/);
    expect(codex.connect.join(' ')).toMatch(/bearer_token_env_var = "STACKMINDER_KEY"/);
    // Tools with one-tap sign-in list those steps (no key to copy).
    expect(s.body.tools.filter((t: { oauth?: string[] }) => t.oauth).map((t: { id: string }) => t.id)).toEqual(['replit', 'claude', 'chatgpt', 'lovable', 'cursor', 'claude-code', 'codex']);
    expect(s.body.instructions.standard).toMatch(/get_project_context/);
    expect(s.body.fix_ladder.map((f: { key: string }) => f.key)).toEqual([
      'reconnect', 'reinstall_instruction', 'upgrade_wording', 'push_mode', 'context_pack', 'habit_nudge',
    ]);
  });

  it('stores integration tokens encrypted and runs a GitHub import', async () => {
    const p = (await request(app).post('/api/projects').set(as('alice')).send({ name: 'Recipes', github_repo: 'alice/recipes' })).body.project;
    expect((await request(app).post(`/api/projects/${p.id}/import/github`).set(as('alice'))).status).toBe(400);
    await request(app).put('/api/integrations/github').set(as('alice')).send({ token: 'test-token' });
    const stored = await db.query('select ciphertext from integration_secrets where user_id = $1', [alice]);
    expect(stored.rows[0].ciphertext).not.toContain('test-token');
    expect((await request(app).get('/api/me').set(as('alice'))).body.integrations).toEqual(['github']);

    const run = await request(app).post(`/api/projects/${p.id}/import/github?wait=1`).set(as('alice'));
    expect(run.body.lessonsCreated).toBe(1);
    const runs = await request(app).get('/api/imports').set(as('alice'));
    expect(runs.body.runs[0]).toMatchObject({ source: 'github', status: 'done', project_name: 'Recipes' });
  });
});

describe('check rate', () => {
  it('scores health from the rate and recency', () => {
    const now = new Date('2026-12-01');
    expect(healthFor(90, new Date('2026-11-30'), now, true)).toBe('healthy');
    expect(healthFor(60, new Date('2026-11-30'), now, true)).toBe('needs_attention');
    expect(healthFor(20, new Date('2026-11-30'), now, true)).toBe('poor');
    expect(healthFor(90, new Date('2026-10-01'), now, true)).toBe('off');
    expect(healthFor(null, null, now, true)).toBe('new');
  });

  it('counts work sessions that checked memory', async () => {
    const now = new Date();
    const at = (hoursAgo: number) => new Date(now.getTime() - hoursAgo * 3600_000);
    await db.query(`insert into api_keys (user_id, label, key_prefix, key_hash) values ($1, 'Replit', 'dfx_', 'h1'), ($1, 'Lovable', 'dfx_', 'h2')`, [alice]);
    // Replit: 3 sessions, 2 checked. Session 3 only saved a lesson.
    const ev = [
      ['replit', 'get_project_context', at(50)],
      ['replit', 'find_similar_error', at(49.5)],
      ['replit', 'find_similar_error', at(30)],
      ['replit', 'save_lesson', at(10)],
    ];
    for (const [tool, mcp, t] of ev) {
      await db.query(`insert into check_events (user_id, tool, mcp_tool, result_count, created_at) values ($1, $2, $3, 1, $4)`, [alice, tool, mcp, t]);
    }
    const rates = await withUser(db, alice, (tx) => checkRates(tx, now));
    const replit = rates.find((r) => r.tool === 'replit')!;
    expect(replit).toMatchObject({ sessions: 3, checkedSessions: 2, rate: 67, checks: 3, saves: 1, health: 'needs_attention' });
    const lovable = rates.find((r) => r.tool === 'lovable')!;
    expect(lovable.health).toBe('new');

    const step = await request(app).post('/api/check-rate/replit/next-step').set(as('alice'));
    expect(step.body.step.key).toBe('reinstall_instruction');
    await request(app).post('/api/check-rate/replit/next-step').set(as('alice'));
    const again = await request(app).get('/api/check-rate').set(as('alice'));
    expect(again.body.tools.find((t: { tool: string }) => t.tool === 'replit')).toMatchObject({ fixStep: 2, instructionLevel: 'strong' });
  });
});

describe('first-run checklist', () => {
  it('ticks off each setup step as it happens', async () => {
    const { createUser, testDb } = await import('./helpers/db.js');
    const { createApp } = await import('../src/app.js');
    const db = testDb();
    const u = await createUser(`onboard-${Date.now()}@example.com`);
    const app = createApp({ db, verifyToken: async () => ({ id: u, email: null }) });
    const auth = { Authorization: 'Bearer t' };
    const state = async () => (await request(app).get('/api/onboarding').set(auth)).body;
    let o = await state();
    expect(o.done).toBe(false);
    expect(o.steps.every((s: { done: boolean }) => !s.done)).toBe(true);

    const key = (await request(app).post('/api/keys').set(auth).send({ label: 'Replit' })).body;
    o = await state();
    expect(o.steps.find((s: { key: string }) => s.key === 'connected')).toMatchObject({ done: false, started: true });

    await db.query('update api_keys set last_used_at = now() where id = $1', [key.id]);
    await db.query(`insert into check_events (user_id, tool, mcp_tool, moment) values ($1, 'replit', 'get_project_context', 'task_start')`, [u]);
    await request(app).post('/api/lessons').set(auth).send({ title: 'First lesson', fix: 'It worked' });
    o = await state();
    expect(o.done).toBe(false); // still needs a project
    await request(app).post('/api/projects').set(auth).send({ name: 'Shop' });
    o = await state();
    expect(o.steps.map((s: { key: string }) => s.key)).toEqual(['project', 'connected', 'instruction', 'lesson', 'playbook', 'watch', 'import']);
    expect(o.done).toBe(true); // the optional import step does not block "done"
    expect(o.steps.find((s: { key: string }) => s.key === 'import').done).toBe(false);
  });
});
