// Account deletion, and the public privacy and terms pages.

import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import type Stripe from 'stripe';
import { createApp } from '../src/app.js';
import { saveSecret } from '../src/integrations/secrets.js';
import { closeTestDb, createUser, resetDb, testDb } from './helpers/db.js';

process.env.ENCRYPTION_KEY = 'test-encryption-key-0123456789abcdef';
const db = testDb();
afterAll(closeTestDb);

const users: Record<string, string> = {};
const canceled: string[] = [];
const fakeStripe = { subscriptions: { cancel: async (id: string) => { canceled.push(id); return { id, status: 'canceled' }; } } } as unknown as Stripe;
const app = createApp({ db, stripe: fakeStripe, verifyToken: async (t) => (users[t] ? { id: users[t]!, email: `${t}@example.com` } : null) });
const as = (u: string) => ({ Authorization: `Bearer ${u}` });

beforeEach(async () => {
  await resetDb();
  canceled.length = 0;
  users.dave = await createUser('dave@example.com', 'builder');
  users.max = await createUser('max@example.com');
});

describe('delete my account', () => {
  it('removes everything the person stored, cancels billing, and leaves other people intact', async () => {
    const d = users.dave;
    const p = (await request(app).post('/api/projects').set(as('dave')).send({ name: 'Shop' }).expect(200)).body.project;
    await request(app).post('/api/lessons').set(as('dave')).send({ project_id: p.id, title: 'A lesson', fix: 'A fix' }).expect(200);
    await request(app).post('/api/rules').set(as('dave')).send({ rule: 'Use Tailwind' }).expect(200);
    await request(app).post('/api/keys').set(as('dave')).send({ label: 'Replit' }).expect(200);
    await saveSecret(db, d, 'github', 'ghp_secret');
    await db.query(`insert into subscriptions (user_id, stripe_customer_id, stripe_subscription_id, plan, status) values ($1, 'cus_1', 'sub_personal', 'builder', 'active')`, [d]);
    // Dave owns a paid team; Max shared his own project into it.
    const team = (await db.query(`insert into teams (name, owner_id, plan, stripe_subscription_id, subscription_status) values ('Studio', $1, 'team', 'sub_team', 'active') returning id`, [d])).rows[0].id;
    await db.query(`insert into team_members (team_id, user_id, role) values ($1, $2, 'owner'), ($1, $3, 'member')`, [team, d, users.max]);
    const maxProject = (await db.query(`insert into projects (user_id, name, team_id) values ($1, 'Max app', $2) returning id`, [users.max, team])).rows[0].id;

    expect((await request(app).delete('/api/me').set(as('dave')).send({ confirm: 'yes' })).status).toBe(400);
    const r = await request(app).delete('/api/me').set(as('dave')).send({ confirm: 'DELETE' });
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ deleted: true, canceled_subscriptions: 2 });
    expect(canceled.sort()).toEqual(['sub_personal', 'sub_team']);

    for (const t of ['profiles', 'projects', 'lessons', 'rules', 'api_keys', 'integration_secrets', 'subscriptions', 'check_events', 'teams', 'team_members']) {
      const col = t === 'profiles' ? 'id' : t === 'teams' ? 'owner_id' : 'user_id';
      expect((await db.query(`select count(*)::int as n from ${t} where ${col} = $1`, [d])).rows[0].n, t).toBe(0);
    }
    expect((await db.query(`select count(*)::int as n from auth.users where id = $1`, [d])).rows[0].n).toBe(0);
    // Max keeps his project, now private again.
    expect((await db.query(`select team_id from projects where id = $1`, [maxProject])).rows[0]).toEqual({ team_id: null });
  });

  it('uses the Supabase admin API when the service key is set', async () => {
    process.env.SUPABASE_SERVICE_ROLE_KEY = 'service-key';
    process.env.SUPABASE_URL = 'https://proj.supabase.co';
    const calls: string[] = [];
    const fetchImpl = (async (url: string, init: RequestInit) => {
      calls.push(`${init.method} ${url} ${(init.headers as Record<string, string>).apikey}`);
      await db.query('delete from auth.users where id = $1', [users.max]);
      return new Response('{}', { status: 200 });
    }) as unknown as typeof fetch;
    try {
      const a = createApp({ db, stripe: null, fetchImpl, verifyToken: async (t) => (users[t] ? { id: users[t]!, email: `${t}@example.com` } : null) });
      await request(a).delete('/api/me').set(as('max')).send({ confirm: 'DELETE' }).expect(200);
      expect(calls).toEqual([`DELETE https://proj.supabase.co/auth/v1/admin/users/${users.max} service-key`]);
    } finally {
      delete process.env.SUPABASE_SERVICE_ROLE_KEY;
      delete process.env.SUPABASE_URL;
    }
  });

  it('is refused for the demo account', async () => {
    const demo = createApp({ db, demoMode: true, verifyToken: async () => null });
    expect((await request(demo).delete('/api/me').set('Authorization', 'Bearer demo').send({ confirm: 'DELETE' })).status).toBe(403);
  });
});

describe('legal pages', () => {
  it('serves the privacy policy and terms without signing in', async () => {
    const privacy = await request(app).get('/privacy').expect(200);
    expect(privacy.text).toMatch(/Privacy/);
    expect(privacy.text).toMatch(/Delete my account/i);
    const terms = await request(app).get('/terms').expect(200);
    expect(terms.text).toMatch(/Terms/);
  });
});
