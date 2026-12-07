// Stripe Checkout for the Free, Builder ($10/mo or $99/yr) and Founding
// ($5/mo for life) plans. Built from Stripe's docs; tested with Stripe's own
// signature helpers and simulated API calls. NEEDS LIVE CHECK in test mode.

import Stripe from 'stripe';
import { config } from '../config.js';
import { withService, type Db } from '../db.js';
import { welcomeTrialEnd } from '../growth/referrals.js';

export type PriceKey = 'builder_monthly' | 'builder_yearly' | 'founding_monthly' | 'founding_yearly' | 'pro_monthly' | 'team_monthly';
export const PRICE_KEYS: PriceKey[] = ['builder_monthly', 'builder_yearly', 'founding_monthly', 'founding_yearly', 'pro_monthly', 'team_monthly'];
/** Prices a person can buy for themselves (Team is bought for a team). */
export const PERSONAL_PRICE_KEYS = ['builder_monthly', 'builder_yearly', 'founding_monthly', 'founding_yearly', 'pro_monthly'] as const;

export const PRICE_PLAN: Record<PriceKey, 'builder' | 'founding' | 'pro' | 'team'> = {
  builder_monthly: 'builder',
  builder_yearly: 'builder',
  founding_monthly: 'founding',
  founding_yearly: 'founding',
  pro_monthly: 'pro',
  team_monthly: 'team',
};

/** What each price is, for the setup script. Lookup keys make it re-runnable. */
export const PRICE_CATALOG: Record<PriceKey, { product: string; amount: number; interval: 'month' | 'year'; nickname: string }> = {
  builder_monthly: { product: 'StackMinder Builder', amount: 1000, interval: 'month', nickname: 'Builder monthly' },
  builder_yearly: { product: 'StackMinder Builder', amount: 9900, interval: 'year', nickname: 'Builder yearly' },
  founding_monthly: { product: 'StackMinder Founding Member', amount: 500, interval: 'month', nickname: 'Founding member monthly (locked for life)' },
  founding_yearly: { product: 'StackMinder Founding Member', amount: 4900, interval: 'year', nickname: 'Founding member yearly (locked for life)' },
  pro_monthly: { product: 'StackMinder Pro', amount: 2900, interval: 'month', nickname: 'Pro monthly' },
  team_monthly: { product: 'StackMinder Team', amount: 1500, interval: 'month', nickname: 'Team, per seat per month' },
};

let client: Stripe | null = null;
export function stripeClient(): Stripe | null {
  if (!config.stripeSecretKey) return null;
  client ??= new Stripe(config.stripeSecretKey);
  return client;
}

export function priceId(key: PriceKey): string | undefined {
  return config.stripePrice(key);
}

export function planForPrice(id: string | undefined | null): 'builder' | 'founding' | 'pro' | 'team' | null {
  if (!id) return null;
  for (const k of PRICE_KEYS) if (priceId(k) === id) return PRICE_PLAN[k];
  return null;
}

/** Founding spots: FOUNDING_SPOTS caps how many founding members there can be (unset = no cap). */
export async function foundingOpen(db: Db): Promise<boolean> {
  if (process.env.FOUNDING_OPEN === 'false') return false;
  const cap = Number(process.env.FOUNDING_SPOTS ?? 0);
  if (!cap) return true;
  const n = (await db.query(`select count(*)::int as n from subscriptions where plan = 'founding' and status in ('active','trialing','past_due')`)).rows[0].n;
  return n < cap;
}

export async function createCheckout(opts: {
  stripe: Stripe;
  db: Db;
  userId: string;
  email: string | null;
  price: PriceKey;
}): Promise<string> {
  const id = priceId(opts.price);
  if (!id) throw new Error(`STRIPE_PRICE_${opts.price.toUpperCase()} is not set`);
  const existing = (await opts.db.query(`select stripe_customer_id from subscriptions where user_id = $1`, [opts.userId])).rows[0];
  // Invited friends: a paid plan bought during the welcome month starts when it ends.
  const trialEnd = await welcomeTrialEnd(opts.db, opts.userId);
  const session = await opts.stripe.checkout.sessions.create({
    mode: 'subscription',
    line_items: [{ price: id, quantity: 1 }],
    client_reference_id: opts.userId,
    ...(existing?.stripe_customer_id
      ? { customer: existing.stripe_customer_id }
      : opts.email
        ? { customer_email: opts.email }
        : {}),
    metadata: { user_id: opts.userId, price_key: opts.price },
    subscription_data: { metadata: { user_id: opts.userId, price_key: opts.price }, ...(trialEnd ? { trial_end: trialEnd } : {}) },
    allow_promotion_codes: true,
    success_url: `${config.appUrl}/#/account?checkout=success`,
    cancel_url: `${config.appUrl}/#/account?checkout=cancel`,
  });
  if (!session.url) throw new Error('Stripe did not return a checkout address');
  return session.url;
}

/** Checkout for a team: Team price per seat, quantity = seats. */
export async function createTeamCheckout(opts: { stripe: Stripe; db: Db; userId: string; email: string | null; teamId: string; seats: number }): Promise<string> {
  const id = priceId('team_monthly');
  if (!id) throw new Error('STRIPE_PRICE_TEAM_MONTHLY is not set');
  const team = (await opts.db.query(`select stripe_customer_id from teams where id = $1`, [opts.teamId])).rows[0];
  const session = await opts.stripe.checkout.sessions.create({
    mode: 'subscription',
    line_items: [{ price: id, quantity: Math.max(2, Math.min(200, Math.floor(opts.seats))) }],
    client_reference_id: opts.userId,
    ...(team?.stripe_customer_id ? { customer: team.stripe_customer_id } : opts.email ? { customer_email: opts.email } : {}),
    metadata: { user_id: opts.userId, team_id: opts.teamId, price_key: 'team_monthly' },
    subscription_data: { metadata: { user_id: opts.userId, team_id: opts.teamId, price_key: 'team_monthly' } },
    allow_promotion_codes: true,
    success_url: `${config.appUrl}/#/team?checkout=success`,
    cancel_url: `${config.appUrl}/#/team?checkout=cancel`,
  });
  if (!session.url) throw new Error('Stripe did not return a checkout address');
  return session.url;
}

/** Billing portal for a team (change seats, card, cancel). */
export async function createTeamPortal(opts: { stripe: Stripe; db: Db; teamId: string }): Promise<string> {
  const row = (await opts.db.query(`select stripe_customer_id from teams where id = $1`, [opts.teamId])).rows[0];
  if (!row?.stripe_customer_id) throw new Error('No billing account for this team yet.');
  const s = await opts.stripe.billingPortal.sessions.create({ customer: row.stripe_customer_id, return_url: `${config.appUrl}/#/team` });
  return s.url;
}

export async function createPortal(opts: { stripe: Stripe; db: Db; userId: string }): Promise<string> {
  const row = (await opts.db.query(`select stripe_customer_id from subscriptions where user_id = $1`, [opts.userId])).rows[0];
  if (!row?.stripe_customer_id) throw new Error('No billing account yet.');
  const s = await opts.stripe.billingPortal.sessions.create({ customer: row.stripe_customer_id, return_url: `${config.appUrl}/#/account` });
  return s.url;
}

const ACTIVE = new Set(['active', 'trialing', 'past_due']);

/** Team subscriptions: one subscription per team, quantity = seats. */
async function applyTeamSubscription(db: Db, sub: Stripe.Subscription, teamId: string) {
  const item = sub.items?.data?.[0];
  const customer = typeof sub.customer === 'string' ? sub.customer : sub.customer?.id;
  const active = ACTIVE.has(sub.status);
  const seats = Math.max(1, item?.quantity ?? 1);
  const periodEnd = item?.current_period_end ? new Date(item.current_period_end * 1000) : null;
  await withService(db, (tx) =>
    tx.query(
      `update teams set plan = $2, seats = $3, stripe_customer_id = $4, stripe_subscription_id = $5,
              subscription_status = $6, current_period_end = $7
        where id = $1`,
      [teamId, active ? 'team' : 'none', active ? seats : 1, customer, sub.id, sub.status, periodEnd],
    ),
  );
}

async function applySubscription(db: Db, sub: Stripe.Subscription, userIdHint?: string | null) {
  const teamId = (sub.metadata?.team_id as string | undefined) ?? (await db.query(`select id from teams where stripe_subscription_id = $1`, [sub.id])).rows[0]?.id;
  if (teamId) return applyTeamSubscription(db, sub, teamId);
  const item = sub.items?.data?.[0];
  const pid = item?.price?.id;
  const customer = typeof sub.customer === 'string' ? sub.customer : sub.customer?.id;
  const metaUser = (sub.metadata?.user_id as string | undefined) ?? userIdHint ?? null;
  const userId =
    metaUser ??
    (await db.query(`select user_id from subscriptions where stripe_customer_id = $1 or stripe_subscription_id = $2`, [customer, sub.id])).rows[0]?.user_id;
  if (!userId) {
    console.warn('[stripe] subscription event for unknown user', sub.id);
    return;
  }
  let paidPlan = planForPrice(pid) ?? (sub.metadata?.price_key ? PRICE_PLAN[sub.metadata.price_key as PriceKey] : null);
  if (paidPlan === 'team') paidPlan = null; // Team is never a personal plan
  const plan = ACTIVE.has(sub.status) && paidPlan ? paidPlan : 'free';
  const periodEnd = item?.current_period_end ? new Date(item.current_period_end * 1000) : null;
  await withService(db, async (tx) => {
    await tx.query(
      `insert into subscriptions (user_id, stripe_customer_id, stripe_subscription_id, plan, price_key, status, current_period_end, updated_at)
       values ($1, $2, $3, $4, $5, $6, $7, now())
       on conflict (user_id) do update set stripe_customer_id = excluded.stripe_customer_id,
         stripe_subscription_id = excluded.stripe_subscription_id, plan = excluded.plan, price_key = excluded.price_key,
         status = excluded.status, current_period_end = excluded.current_period_end, updated_at = now()`,
      [userId, customer, sub.id, plan, sub.metadata?.price_key ?? null, sub.status, periodEnd],
    );
    await tx.query(`update profiles set plan = $2 where id = $1`, [userId, plan]);
  });
}

/**
 * Handle a verified Stripe webhook event. Idempotent: each event id is
 * handled once (Stripe may send the same event more than once).
 */
export async function handleStripeEvent(db: Db, stripe: Stripe, event: Stripe.Event): Promise<'handled' | 'duplicate' | 'ignored'> {
  const fresh = await db.query(`insert into stripe_events (id, type) values ($1, $2) on conflict (id) do nothing`, [event.id, event.type]);
  if (!fresh.rowCount) return 'duplicate';
  try {
    switch (event.type) {
      case 'checkout.session.completed': {
        const s = event.data.object as Stripe.Checkout.Session;
        const userId = s.client_reference_id ?? (s.metadata?.user_id as string | undefined);
        if (!userId || !s.subscription) return 'ignored';
        const subId = typeof s.subscription === 'string' ? s.subscription : s.subscription.id;
        const sub = await stripe.subscriptions.retrieve(subId);
        const teamId = s.metadata?.team_id as string | undefined;
        if (teamId) await applyTeamSubscription(db, sub, teamId);
        else await applySubscription(db, sub, userId);
        return 'handled';
      }
      case 'customer.subscription.created':
      case 'customer.subscription.updated':
      case 'customer.subscription.deleted':
        await applySubscription(db, event.data.object as Stripe.Subscription);
        return 'handled';
      default:
        return 'ignored';
    }
  } catch (err) {
    // Let Stripe retry: forget that we saw it.
    await db.query(`delete from stripe_events where id = $1`, [event.id]);
    throw err;
  }
}
