// "Delete my account": removes the person and everything they stored.
//
//  1. Stops billing: cancels their own subscription and the Team
//     subscriptions of teams they own, right away, so nobody is charged again.
//  2. Deletes the sign-in account. Every StackMinder table references
//     auth.users with "on delete cascade", so projects, lessons, rules, keys,
//     stored tokens, alerts and digests go with it. Teams they own are
//     deleted; projects other people shared into those teams go back to
//     their creators (team_id set to null).
//
// With SUPABASE_SERVICE_ROLE_KEY set, the account is deleted through
// Supabase's admin API (the supported way). Without it, the row in
// auth.users is deleted directly over the database connection.

import type Stripe from 'stripe';
import { config } from '../config.js';
import type { Db } from '../db.js';

export interface DeleteResult {
  canceledSubscriptions: number;
  via: 'supabase_admin' | 'database';
}

export async function deleteAccount(opts: { db: Db; userId: string; stripe?: Stripe | null; fetchImpl?: typeof fetch }): Promise<DeleteResult> {
  const { db, userId } = opts;
  const subs: string[] = [
    ...(await db.query(`select stripe_subscription_id as id from subscriptions where user_id = $1 and stripe_subscription_id is not null and status not in ('canceled', 'none')`, [userId])).rows,
    ...(await db.query(`select stripe_subscription_id as id from teams where owner_id = $1 and stripe_subscription_id is not null and coalesce(subscription_status, '') <> 'canceled'`, [userId])).rows,
  ].map((r) => r.id);

  let canceled = 0;
  if (subs.length) {
    if (!opts.stripe) throw new Error('Billing is active but payments are not configured, so the subscription could not be canceled. Please contact support.');
    for (const id of subs) {
      try {
        await opts.stripe.subscriptions.cancel(id);
        canceled++;
      } catch (err) {
        // Already canceled at Stripe is fine; anything else stops the deletion.
        if ((err as { code?: string }).code !== 'resource_missing') throw err;
      }
    }
  }

  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim();
  if (serviceKey && config.supabaseUrl) {
    const f = opts.fetchImpl ?? fetch;
    const res = await f(`${config.supabaseUrl.replace(/\/$/, '')}/auth/v1/admin/users/${encodeURIComponent(userId)}`, {
      method: 'DELETE',
      headers: { apikey: serviceKey, Authorization: `Bearer ${serviceKey}` },
    });
    if (res.ok || res.status === 404) {
      // Make sure nothing is left even if Supabase only soft-deleted.
      await db.query('delete from auth.users where id = $1', [userId]).catch(() => {});
      return { canceledSubscriptions: canceled, via: 'supabase_admin' };
    }
    console.warn('[account] Supabase admin delete failed, deleting directly:', res.status);
  }
  await db.query('delete from auth.users where id = $1', [userId]);
  return { canceledSubscriptions: canceled, via: 'database' };
}
