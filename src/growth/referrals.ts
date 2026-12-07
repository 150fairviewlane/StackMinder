// Referrals: "Get a free month for every friend who joins."
//
// - Everyone has a referral code; links look like APP_URL/?ref=CODE.
// - A new account (less than 14 days old) can claim one code, not its own.
// - The reward is given when the friend becomes active: they connected an AI
//   tool and StackMinder answered at least one memory check. Signing up alone
//   earns nothing, so fake accounts are pointless.
// - Reward: one month free. With a Stripe subscription, a credit worth one
//   month of their plan goes on their Stripe balance (Stripe uses it on the
//   next invoice). Without one, they get 30 days of Builder (stacking).
// - At most 12 rewarded friends per person per year.
// - The friend gets a welcome month too: 30 days of Builder from the moment
//   they accept the invite. If they subscribe during it, Stripe Checkout
//   starts the paid plan with a trial that ends when the welcome month does,
//   so the first month of a paid plan is free as well (never both).

import crypto from 'node:crypto';
import type Stripe from 'stripe';
import { config } from '../config.js';
import type { Db } from '../db.js';
import { PRICE_CATALOG, type PriceKey } from '../billing/stripe.js';

export const MAX_REWARDS_PER_YEAR = 12;
const CLAIM_WINDOW_DAYS = 14;
export const WELCOME_DAYS = 30;
const ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789';

function newCode(): string {
  const b = crypto.randomBytes(8);
  return Array.from(b, (x) => ALPHABET[x % ALPHABET.length]).join('');
}

export async function ensureReferralCode(db: Db, userId: string): Promise<string> {
  const cur = (await db.query(`select referral_code from profiles where id = $1`, [userId])).rows[0];
  if (cur?.referral_code) return cur.referral_code;
  for (let i = 0; i < 5; i++) {
    const code = newCode();
    try {
      const r = await db.query(`update profiles set referral_code = $2 where id = $1 and referral_code is null returning referral_code`, [userId, code]);
      if (r.rows[0]) return r.rows[0].referral_code;
      return (await db.query(`select referral_code from profiles where id = $1`, [userId])).rows[0].referral_code;
    } catch (err) {
      if ((err as { code?: string }).code !== '23505') throw err; // unique clash: try another
    }
  }
  throw new Error('Could not create a referral code.');
}

export const referralLink = (code: string) => `${config.appUrl}/?ref=${encodeURIComponent(code)}`;

export async function claimReferral(db: Db, userId: string, code: string): Promise<{ ok: boolean; reason?: string; welcome_until?: string | null }> {
  const c = String(code ?? '').trim().toLowerCase();
  if (!/^[a-z0-9]{6,16}$/.test(c)) return { ok: false, reason: 'That invite code is not valid.' };
  const me = (await db.query(`select created_at, referral_code from profiles where id = $1`, [userId])).rows[0];
  if (!me) return { ok: false, reason: 'Account not found.' };
  if (me.referral_code === c) return { ok: false, reason: 'You cannot use your own invite link.' };
  if (Date.now() - new Date(me.created_at).getTime() > CLAIM_WINDOW_DAYS * 86_400_000) return { ok: false, reason: 'Invite links only work for new accounts.' };
  const ref = (await db.query(`select id from profiles where referral_code = $1`, [c])).rows[0];
  if (!ref) return { ok: false, reason: 'That invite code is not valid.' };
  if (ref.id === userId) return { ok: false, reason: 'You cannot use your own invite link.' };
  const r = await db.query(`insert into referrals (referrer_id, referred_id) values ($1, $2) on conflict (referred_id) do nothing`, [ref.id, userId]);
  if (!r.rowCount) return { ok: false, reason: 'This account already used an invite.' };
  const welcomeUntil = await giveWelcomeMonth(db, userId);
  return { ok: true, welcome_until: welcomeUntil };
}

/** The invited friend's own free month: 30 days of Builder, unless they already pay. */
async function giveWelcomeMonth(db: Db, userId: string): Promise<string | null> {
  const sub = (await db.query(`select status from subscriptions where user_id = $1`, [userId])).rows[0];
  if (sub && ['active', 'trialing', 'past_due'].includes(sub.status)) return null;
  const g = await db.query(
    `insert into plan_grants (user_id, plan, starts_at, expires_at, reason)
     select $1, 'builder', now(), now() + make_interval(days => $2), 'invited'
      where not exists (select 1 from plan_grants where user_id = $1 and reason = 'invited')
     returning expires_at`,
    [userId, WELCOME_DAYS],
  );
  return g.rows[0]?.expires_at ? new Date(g.rows[0].expires_at).toISOString() : null;
}

/**
 * If an invited friend subscribes while their welcome month is running, the
 * paid plan starts when it ends (a Stripe trial), so that month stays free.
 * Only for people who have never had a subscription. Stripe needs the trial
 * to end at least 48 hours from now.
 */
export async function welcomeTrialEnd(db: Db, userId: string): Promise<number | null> {
  const had = (await db.query(`select 1 from subscriptions where user_id = $1`, [userId])).rows[0];
  if (had) return null;
  const g = (await db.query(`select max(expires_at) as until from plan_grants where user_id = $1 and reason = 'invited' and expires_at > now()`, [userId])).rows[0];
  if (!g?.until) return null;
  const end = Math.floor(new Date(g.until).getTime() / 1000);
  return end - Date.now() / 1000 >= 49 * 3600 ? end : null;
}

/** A friend counts once they have used StackMinder for real. */
const ACTIVE_SQL = `exists (select 1 from api_keys k where k.user_id = r.referred_id and k.last_used_at is not null)
  and exists (select 1 from check_events e where e.user_id = r.referred_id)`;

/** One month's price for a subscription, in cents (yearly plans: a twelfth). */
export function monthValue(priceKey: string | null | undefined): number {
  const p = PRICE_CATALOG[(priceKey ?? '') as PriceKey];
  if (!p) return PRICE_CATALOG.builder_monthly.amount;
  return p.interval === 'year' ? Math.round(p.amount / 12) : p.amount;
}

async function giveMonth(db: Db, stripe: Stripe | null, referrerId: string): Promise<'stripe_credit' | 'plan_grant'> {
  const sub = (await db.query(`select stripe_customer_id, price_key, status from subscriptions where user_id = $1`, [referrerId])).rows[0];
  if (stripe && sub?.stripe_customer_id && ['active', 'trialing', 'past_due'].includes(sub.status)) {
    await stripe.customers.createBalanceTransaction(sub.stripe_customer_id, {
      amount: -monthValue(sub.price_key),
      currency: 'usd',
      description: 'StackMinder: one free month for inviting a friend',
    });
    return 'stripe_credit';
  }
  // No subscription: 30 days of Builder, starting after any time already earned.
  await db.query(
    `insert into plan_grants (user_id, plan, starts_at, expires_at, reason)
     select $1, 'builder', s, s + interval '30 days', 'referral'
       from (select greatest(now(), coalesce((select max(expires_at) from plan_grants where user_id = $1), now())) as s) x`,
    [referrerId],
  );
  return 'plan_grant';
}

/** Reward everyone whose friends became active. Safe to run often. */
export async function processReferralRewards(db: Db, stripe: Stripe | null, onlyReferrer?: string): Promise<{ rewarded: number; capped: number }> {
  const due = (
    await db.query(
      `select r.id, r.referrer_id from referrals r
        where r.status = 'pending' and ${ACTIVE_SQL} ${onlyReferrer ? 'and r.referrer_id = $1' : ''}
        order by r.created_at limit 200`,
      onlyReferrer ? [onlyReferrer] : [],
    )
  ).rows as { id: string; referrer_id: string }[];
  let rewarded = 0;
  let capped = 0;
  for (const r of due) {
    // Claim the row first so two runs can't reward twice.
    const lock = await db.query(`update referrals set status = 'rewarded', rewarded_at = now() where id = $1 and status = 'pending' returning id`, [r.id]);
    if (!lock.rowCount) continue;
    const count = (
      await db.query(`select count(*)::int as n from referrals where referrer_id = $1 and status = 'rewarded' and reward is not null and rewarded_at > now() - interval '365 days'`, [r.referrer_id])
    ).rows[0].n;
    if (count >= MAX_REWARDS_PER_YEAR) {
      await db.query(`update referrals set status = 'capped' where id = $1`, [r.id]);
      capped++;
      continue;
    }
    try {
      const reward = await giveMonth(db, stripe, r.referrer_id);
      await db.query(`update referrals set reward = $2 where id = $1`, [r.id, reward]);
      rewarded++;
    } catch (err) {
      // Put it back so the next run tries again.
      await db.query(`update referrals set status = 'pending', rewarded_at = null where id = $1`, [r.id]);
      console.warn('[referrals] reward failed:', (err as Error).message);
    }
  }
  return { rewarded, capped };
}

export async function referralSummary(db: Db, userId: string) {
  const code = await ensureReferralCode(db, userId);
  const s = (
    await db.query(
      `select count(*)::int as joined,
              count(*) filter (where status = 'rewarded' and reward is not null)::int as rewarded,
              count(*) filter (where status = 'pending')::int as pending
         from referrals where referrer_id = $1`,
      [userId],
    )
  ).rows[0];
  const grant = (await db.query(`select max(expires_at) as until from plan_grants where user_id = $1 and expires_at > now()`, [userId])).rows[0];
  return {
    code,
    link: referralLink(code),
    joined: s.joined,
    rewarded: s.rewarded,
    pending: s.pending,
    months_earned: s.rewarded,
    free_until: grant?.until ?? null,
    max_per_year: MAX_REWARDS_PER_YEAR,
  };
}
