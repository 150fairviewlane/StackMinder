// Team workspaces: invites, roles, shared projects and Team billing.
// Real Postgres with row-level security; Stripe signatures for real, Stripe API simulated.

import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import Stripe from 'stripe';
import { createApp } from '../src/app.js';
import { withUser } from '../src/db.js';
import { findSimilar } from '../src/core/memory.js';
import { inviteEmail } from '../src/teams/email.js';
import { closeTestDb, createUser, resetDb, testDb } from './helpers/db.js';

process.env.STRIPE_WEBHOOK_SECRET = 'whsec_test_secret';
process.env.STRIPE_PRICE_TEAM_MONTHLY = 'price_team';
process.env.APP_URL = 'https://stackminder.example';

const db = testDb();
const stripe = new Stripe('sk_test_fake_key_for_tests');
const users: Record<string, string> = {};
let app: ReturnType<typeof createApp>;
const as = (name: string) => ({ Authorization: `Bearer ${name}` });

beforeEach(async () => {
  await resetDb();
  users.olivia = await createUser('olivia@example.com', 'builder');
  users.max = await createUser('max@example.com');
  users.eve = await createUser('eve@example.com', 'builder');
  app = createApp({
    db,
    stripe,
    verifyToken: async (t) => (users[t] ? { id: users[t]!, email: `${t}@example.com` } : null),
  });
  vi.restoreAllMocks();
});
afterAll(closeTestDb);

async function teamWithMax(seats = 3) {
  const team = (await request(app).post('/api/teams').set(as('olivia')).send({ name: 'Studio' }).expect(200)).body.team;
  await db.query(`update teams set plan = 'team', seats = $2, subscription_status = 'active' where id = $1`, [team.id, seats]);
  const inv = (await request(app).post(`/api/teams/${team.id}/invites`).set(as('olivia')).send({ email: 'Max@Example.com' }).expect(200)).body;
  const token = new URL(inv.url.replace('#/', '')).searchParams.get('token')!;
  await request(app).post('/api/teams/join').set(as('max')).send({ token }).expect(200);
  return { team, token };
}

async function project(user: string, name: string) {
  return (await request(app).post('/api/projects').set(as(user)).send({ name }).expect(200)).body.project;
}
async function addLesson(user: string, projectId: string | null, title: string, fix = 'Do the thing.') {
  return (await request(app).post('/api/lessons').set(as(user)).send({ title, fix, project_id: projectId }).expect(200)).body.lesson;
}
const lessonTitles = async (user: string) =>
  ((await request(app).get('/api/lessons').set(as(user)).expect(200)).body.lessons as { title: string }[]).map((l) => l.title).sort();

describe('team workspaces', () => {
  it('needs the Team plan before inviting anyone', async () => {
    const team = (await request(app).post('/api/teams').set(as('olivia')).send({ name: 'Studio' }).expect(200)).body.team;
    expect(team).toMatchObject({ role: 'owner', plan: 'none', seats: 1 });
    const r = await request(app).post(`/api/teams/${team.id}/invites`).set(as('olivia')).send({ email: 'max@example.com' });
    expect(r.status).toBe(402);
    expect(r.body.error).toMatch(/Team plan/);
  });

  it('invites by email; only that person can accept, once', async () => {
    const team = (await request(app).post('/api/teams').set(as('olivia')).send({ name: 'Studio' })).body.team;
    await db.query(`update teams set plan = 'team', seats = 3, subscription_status = 'active' where id = $1`, [team.id]);
    const inv = (await request(app).post(`/api/teams/${team.id}/invites`).set(as('olivia')).send({ email: 'max@example.com' }).expect(200)).body;
    expect(inv.url).toMatch(/^https:\/\/stackminder\.example\/#\/join\?token=/);
    expect(inv.emailed).toBe(false); // no email provider in tests: the link is shown instead
    const token = inv.url.split('token=')[1];
    expect((await request(app).post('/api/teams/join').set(as('eve')).send({ token })).status).toBe(403);
    expect((await request(app).post('/api/teams/join').set(as('max')).send({ token: 'x'.repeat(32) })).status).toBe(404);
    const joined = await request(app).post('/api/teams/join').set(as('max')).send({ token }).expect(200);
    expect(joined.body.team).toMatchObject({ name: 'Studio', role: 'member' });
    expect((await request(app).post('/api/teams/join').set(as('max')).send({ token })).status).toBe(409);
    const stored = await db.query('select token_hash from team_invites');
    expect(stored.rows[0].token_hash).not.toContain(token); // only a hash is stored
    const list = (await request(app).get('/api/teams').set(as('max')).expect(200)).body.teams[0];
    expect(list.members.map((m: { email: string }) => m.email).sort()).toEqual(['max@example.com', 'olivia@example.com']);
    expect(list.invites).toEqual([]); // members do not see pending invites
  });

  it('expired invites cannot be used', async () => {
    const team = (await request(app).post('/api/teams').set(as('olivia')).send({ name: 'Studio' })).body.team;
    await db.query(`update teams set plan = 'team', seats = 3, subscription_status = 'active' where id = $1`, [team.id]);
    const token = (await request(app).post(`/api/teams/${team.id}/invites`).set(as('olivia')).send({ email: 'max@example.com' })).body.url.split('token=')[1];
    await db.query(`update team_invites set expires_at = now() - interval '1 minute'`);
    expect((await request(app).post('/api/teams/join').set(as('max')).send({ token })).status).toBe(410);
  });

  it('shares only the projects put in the team', async () => {
    const { team } = await teamWithMax();
    const shop = await project('olivia', 'Shop');
    const diary = await project('olivia', 'Diary');
    await addLesson('olivia', shop.id, 'Shop: checkout button dead on iPad');
    await addLesson('olivia', diary.id, 'Diary: private note');
    await addLesson('olivia', null, 'Loose personal lesson');
    expect(await lessonTitles('max')).toEqual([]);

    await request(app).patch(`/api/projects/${shop.id}`).set(as('olivia')).send({ team_id: team.id }).expect(200);
    expect(await lessonTitles('max')).toEqual(['Shop: checkout button dead on iPad']);
    const maxProjects = (await request(app).get('/api/projects').set(as('max'))).body.projects;
    expect(maxProjects).toEqual([expect.objectContaining({ name: 'Shop', team_name: 'Studio', is_owner: false })]);

    // Max's agent finds the shared fix through MCP-style search, Eve's does not.
    const hits = await withUser(db, users.max!, (tx) => findSimilar(tx, 'checkout button dead'));
    expect(hits[0]?.title).toMatch(/checkout button/);
    expect(await withUser(db, users.eve!, (tx) => findSimilar(tx, 'checkout button dead'))).toHaveLength(0);

    // Max adds to the shared project; Olivia sees it.
    await addLesson('max', shop.id, 'Shop: Stripe test card declined');
    expect(await lessonTitles('olivia')).toContain('Shop: Stripe test card declined');
    expect(await lessonTitles('eve')).toEqual([]);
  });

  it('members can improve shared lessons but only authors and admins delete', async () => {
    const { team } = await teamWithMax();
    const shop = await project('olivia', 'Shop');
    await request(app).patch(`/api/projects/${shop.id}`).set(as('olivia')).send({ team_id: team.id }).expect(200);
    const ol = await addLesson('olivia', shop.id, 'Olivia lesson');
    const ml = await addLesson('max', shop.id, 'Max lesson');

    await request(app).patch(`/api/lessons/${ol.id}`).set(as('max')).send({ fix: 'Better fix by Max' }).expect(200);
    expect((await request(app).delete(`/api/lessons/${ol.id}`).set(as('max'))).status).toBe(404);
    await request(app).delete(`/api/lessons/${ml.id}`).set(as('olivia')).expect(200); // owner can tidy up

    // Nobody can take over a row by changing its owner.
    await expect(withUser(db, users.max!, (tx) => tx.query('update lessons set user_id = $1 where id = $2', [users.max, ol.id]))).rejects.toThrow(/user_id cannot be changed/);
  });

  it('members cannot manage the team or move projects they do not own', async () => {
    const { team } = await teamWithMax();
    const shop = await project('olivia', 'Shop');
    await request(app).patch(`/api/projects/${shop.id}`).set(as('olivia')).send({ team_id: team.id }).expect(200);
    expect((await request(app).patch(`/api/teams/${team.id}`).set(as('max')).send({ name: 'Mine now' })).status).toBe(403);
    expect((await request(app).post(`/api/teams/${team.id}/invites`).set(as('max')).send({ email: 'x@example.com' })).status).toBe(403);
    expect((await request(app).patch(`/api/projects/${shop.id}`).set(as('max')).send({ team_id: null })).status).toBe(404);
    expect((await request(app).delete(`/api/projects/${shop.id}`).set(as('max'))).status).toBe(404);
    // Eve cannot put her project into a team she is not in.
    const evep = await project('eve', 'Eve app');
    expect((await request(app).patch(`/api/projects/${evep.id}`).set(as('eve')).send({ team_id: team.id })).status).toBe(403);
    // The owner promotes Max; now he can invite.
    await request(app).patch(`/api/teams/${team.id}/members/${users.max}`).set(as('olivia')).send({ role: 'admin' }).expect(200);
    await request(app).post(`/api/teams/${team.id}/invites`).set(as('max')).send({ email: 'eve@example.com' }).expect(200);
  });

  it('counts seats: members plus open invites', async () => {
    const { team } = await teamWithMax(3);
    await request(app).post(`/api/teams/${team.id}/invites`).set(as('olivia')).send({ email: 'eve@example.com' }).expect(200);
    const full = await request(app).post(`/api/teams/${team.id}/invites`).set(as('olivia')).send({ email: 'four@example.com' });
    expect(full.status).toBe(402);
    expect(full.body.error).toMatch(/All 3 seats/);
  });

  it('a member on the Free plan gets Team limits while the team pays', async () => {
    await teamWithMax();
    const me = (await request(app).get('/api/me').set(as('max')).expect(200)).body;
    expect(me.plan).toBe('team');
    await project('max', 'One');
    await project('max', 'Two');
    await project('max', 'Three');
    await project('max', 'Four'); // Free allows 3 projects
    await db.query(`update teams set plan = 'none', subscription_status = 'canceled'`);
    expect((await request(app).get('/api/me').set(as('max'))).body.plan).toBe('free');
  });

  it('leaving and deleting: shared work stays with the team, projects go back to their creator', async () => {
    const { team } = await teamWithMax();
    const shop = await project('olivia', 'Shop');
    await request(app).patch(`/api/projects/${shop.id}`).set(as('olivia')).send({ team_id: team.id }).expect(200);
    await addLesson('max', shop.id, 'Max lesson');
    expect((await request(app).delete(`/api/teams/${team.id}/members/${users.olivia}`).set(as('olivia'))).status).toBe(409); // owner cannot leave
    await request(app).delete(`/api/teams/${team.id}/members/${users.max}`).set(as('max')).expect(200);
    expect((await request(app).get('/api/projects').set(as('max'))).body.projects).toEqual([]);
    expect(await lessonTitles('olivia')).toContain('Max lesson');

    expect((await request(app).delete(`/api/teams/${team.id}`).set(as('olivia'))).status).toBe(409); // plan still active
    await db.query(`update teams set subscription_status = 'canceled', plan = 'none'`);
    await request(app).delete(`/api/teams/${team.id}`).set(as('olivia')).expect(200);
    const p = (await request(app).get('/api/projects').set(as('olivia'))).body.projects[0];
    expect(p).toMatchObject({ name: 'Shop', team_id: null, is_owner: true });
  });

  it('Team billing: checkout per seat, and seats follow the Stripe subscription', async () => {
    const team = (await request(app).post('/api/teams').set(as('olivia')).send({ name: 'Studio' })).body.team;
    const create = vi.spyOn(stripe.checkout.sessions, 'create').mockResolvedValue({ url: 'https://checkout.stripe.test/s' } as never);
    expect((await request(app).post(`/api/teams/${team.id}/billing/checkout`).set(as('olivia')).send({ seats: 4 })).body.url).toBe('https://checkout.stripe.test/s');
    const args = create.mock.calls[0]![0]!;
    expect(args.line_items).toEqual([{ price: 'price_team', quantity: 4 }]);
    expect(args.subscription_data?.metadata).toMatchObject({ team_id: team.id });

    const sub = (status: string, quantity: number) => ({
      id: 'sub_team', object: 'subscription', customer: 'cus_team', status,
      metadata: { team_id: team.id, user_id: users.olivia, price_key: 'team_monthly' },
      items: { data: [{ price: { id: 'price_team' }, quantity, current_period_end: 1767225600 }] },
    });
    const send = (type: string, obj: object, id: string) => {
      const payload = JSON.stringify({ id, object: 'event', type, data: { object: obj } });
      const header = stripe.webhooks.generateTestHeaderString({ payload, secret: 'whsec_test_secret' });
      return request(app).post('/webhooks/stripe').set('Stripe-Signature', header).set('Content-Type', 'application/json').send(payload);
    };
    await send('customer.subscription.created', sub('active', 4), 'evt_t1').expect(200);
    let t = (await db.query('select plan, seats, subscription_status from teams where id = $1', [team.id])).rows[0];
    expect(t).toEqual({ plan: 'team', seats: 4, subscription_status: 'active' });
    // Olivia's personal plan is untouched by the team subscription.
    expect((await db.query('select plan from profiles where id = $1', [users.olivia])).rows[0].plan).toBe('builder');
    await send('customer.subscription.updated', sub('active', 6), 'evt_t2').expect(200);
    expect((await db.query('select seats from teams where id = $1', [team.id])).rows[0].seats).toBe(6);
    await send('customer.subscription.deleted', sub('canceled', 6), 'evt_t3').expect(200);
    t = (await db.query('select plan, seats from teams where id = $1', [team.id])).rows[0];
    expect(t).toEqual({ plan: 'none', seats: 1 });
    // Members cannot start or manage billing.
    expect((await request(app).post(`/api/teams/${team.id}/billing/checkout`).set(as('max')).send({ seats: 4 })).status).toBe(403);
  });

  it('writes a clear invite email', () => {
    const e = inviteEmail('Studio <b>', 'olivia@example.com', 'https://x/#/join?token=abc');
    expect(e.subject).toBe('olivia@example.com invited you to Studio <b> on StackMinder');
    expect(e.html).toContain('Studio &lt;b&gt;');
    expect(e.text).toContain('https://x/#/join?token=abc');
  });
});
