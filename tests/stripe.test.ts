// Stripe tests: real Stripe library for signature checks, simulated API
// responses for Checkout and subscriptions. NEEDS LIVE CHECK in test mode.

import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import Stripe from 'stripe';
import { createApp } from '../src/app.js';
import { closeTestDb, createUser, resetDb, testDb } from './helpers/db.js';

process.env.STRIPE_WEBHOOK_SECRET = 'whsec_test_secret';
process.env.STRIPE_PRICE_BUILDER_MONTHLY = 'price_bm';
process.env.STRIPE_PRICE_BUILDER_YEARLY = 'price_by';
process.env.STRIPE_PRICE_FOUNDING_MONTHLY = 'price_fm';
process.env.APP_URL = 'https://stackminder.example';

const db = testDb();
const stripe = new Stripe('sk_test_fake_key_for_tests');
let u: string;

const sub = (status: string, price: string, extra: Record<string, unknown> = {}) =>
  ({
    id: 'sub_1',
    object: 'subscription',
    customer: 'cus_1',
    status,
    metadata: { user_id: u, price_key: price === 'price_fm' ? 'founding_monthly' : 'builder_monthly' },
    items: { data: [{ price: { id: price }, current_period_end: 1767225600 }] },
    ...extra,
  }) as unknown as Stripe.Subscription;

function signed(event: object) {
  const payload = JSON.stringify(event);
  return { payload, header: stripe.webhooks.generateTestHeaderString({ payload, secret: 'whsec_test_secret' }) };
}

async function sendEvent(app: ReturnType<typeof createApp>, event: object) {
  const { payload, header } = signed(event);
  return request(app).post('/webhooks/stripe').set('Stripe-Signature', header).set('Content-Type', 'application/json').send(payload);
}

beforeEach(async () => {
  await resetDb();
  u = await createUser('dave@example.com');
  vi.restoreAllMocks();
});
afterAll(closeTestDb);

describe('Stripe Checkout', () => {
  it('creates a subscription checkout for the chosen plan', async () => {
    const create = vi.spyOn(stripe.checkout.sessions, 'create').mockResolvedValue({ url: 'https://checkout.stripe.com/c/pay/cs_test_1' } as never);
    const app = createApp({ db, stripe, verifyToken: async () => ({ id: u, email: 'dave@example.com' }) });
    const auth = { Authorization: 'Bearer t' };

    const billing = await request(app).get('/api/billing').set(auth);
    expect(billing.body).toMatchObject({ enabled: true, founding_open: true, prices: ['builder_monthly', 'builder_yearly', 'founding_monthly'] });

    const r = await request(app).post('/api/billing/checkout').set(auth).send({ price: 'founding_monthly' });
    expect(r.body.url).toBe('https://checkout.stripe.com/c/pay/cs_test_1');
    const args = create.mock.calls[0][0]!;
    expect(args).toMatchObject({
      mode: 'subscription',
      line_items: [{ price: 'price_fm', quantity: 1 }],
      client_reference_id: u,
      customer_email: 'dave@example.com',
      success_url: 'https://stackminder.example/#/account?checkout=success',
    });
    expect((await request(app).post('/api/billing/checkout').set(auth).send({ price: 'pro' })).status).toBe(400);
  });

  it('closes founding spots when the cap is reached', async () => {
    process.env.FOUNDING_SPOTS = '1';
    const other = await createUser('first@example.com');
    await db.query(`insert into subscriptions (user_id, plan, status) values ($1, 'founding', 'active')`, [other]);
    const app = createApp({ db, stripe, verifyToken: async () => ({ id: u, email: null }) });
    const r = await request(app).post('/api/billing/checkout').set({ Authorization: 'Bearer t' }).send({ price: 'founding_monthly' });
    expect(r.status).toBe(409);
    delete process.env.FOUNDING_SPOTS;
  });

  it('says payments are off without Stripe keys', async () => {
    const app = createApp({ db, stripe: null, verifyToken: async () => ({ id: u, email: null }) });
    expect((await request(app).get('/api/billing').set({ Authorization: 'Bearer t' })).body.enabled).toBe(false);
    expect((await request(app).post('/api/billing/checkout').set({ Authorization: 'Bearer t' }).send({ price: 'builder_monthly' })).status).toBe(503);
  });
});

describe('Stripe webhook', () => {
  it('rejects unsigned or tampered events', async () => {
    const app = createApp({ db, stripe });
    expect((await request(app).post('/webhooks/stripe').send('{}')).status).toBe(400);
    const { header } = signed({ id: 'evt_x', type: 'ping' });
    const r = await request(app).post('/webhooks/stripe').set('Stripe-Signature', header).set('Content-Type', 'application/json').send('{"id":"evt_x","type":"tampered"}');
    expect(r.status).toBe(400);
  });

  it('upgrades the plan after checkout, handles changes and cancellation, and ignores repeats', async () => {
    const retrieve = vi.spyOn(stripe.subscriptions, 'retrieve').mockResolvedValue(sub('active', 'price_bm') as never);
    const app = createApp({ db, stripe });
    const completed = {
      id: 'evt_1', type: 'checkout.session.completed',
      data: { object: { id: 'cs_1', object: 'checkout.session', client_reference_id: u, subscription: 'sub_1', customer: 'cus_1', metadata: {} } },
    };
    expect((await sendEvent(app, completed)).body.result).toBe('handled');
    expect(retrieve).toHaveBeenCalledWith('sub_1');
    let p = await db.query(`select plan from profiles where id = $1`, [u]);
    expect(p.rows[0].plan).toBe('builder');
    const s = await db.query(`select stripe_customer_id, status, current_period_end from subscriptions where user_id = $1`, [u]);
    expect(s.rows[0]).toMatchObject({ stripe_customer_id: 'cus_1', status: 'active' });

    expect((await sendEvent(app, completed)).body.result).toBe('duplicate');

    // Switch to founding.
    await sendEvent(app, { id: 'evt_2', type: 'customer.subscription.updated', data: { object: sub('active', 'price_fm') } });
    p = await db.query(`select plan from profiles where id = $1`, [u]);
    expect(p.rows[0].plan).toBe('founding');

    // Payment trouble keeps access for now; cancellation drops to free.
    await sendEvent(app, { id: 'evt_3', type: 'customer.subscription.updated', data: { object: sub('past_due', 'price_fm') } });
    expect((await db.query(`select plan from profiles where id = $1`, [u])).rows[0].plan).toBe('founding');
    await sendEvent(app, { id: 'evt_4', type: 'customer.subscription.deleted', data: { object: sub('canceled', 'price_fm', { metadata: {} }) } });
    expect((await db.query(`select plan from profiles where id = $1`, [u])).rows[0].plan).toBe('free');
  });

  it('opens the billing portal for paying customers', async () => {
    await db.query(`insert into subscriptions (user_id, stripe_customer_id, plan, status) values ($1, 'cus_9', 'builder', 'active')`, [u]);
    const portal = vi.spyOn(stripe.billingPortal.sessions, 'create').mockResolvedValue({ url: 'https://billing.stripe.com/p/session/x' } as never);
    const app = createApp({ db, stripe, verifyToken: async () => ({ id: u, email: null }) });
    const r = await request(app).post('/api/billing/portal').set({ Authorization: 'Bearer t' });
    expect(r.body.url).toBe('https://billing.stripe.com/p/session/x');
    expect(portal.mock.calls[0][0]).toMatchObject({ customer: 'cus_9' });
  });
});
