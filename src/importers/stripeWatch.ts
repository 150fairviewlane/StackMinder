// Stripe source (the user's OWN Stripe account, not StackMinder's billing):
// webhook deliveries that failed, webhook endpoints Stripe switched off, and
// payment failures caused by the integration (not by a customer's card).
// Uses a restricted key (rk_...) with read access to Events and Webhook
// endpoints. Customer details are never stored: payment failures keep only
// the error code and message, and text is redacted before saving.
//
// Built from Stripe's API docs:
//   GET /v1/events?delivery_success=false&created[gte]=...&limit=100
//   GET /v1/webhook_endpoints?limit=100   (status: enabled | disabled)
//   GET /v1/events?type=payment_intent.payment_failed&created[gte]=...
//     data.object.last_payment_error { type, code, message }
// NEEDS LIVE CHECK with a test-mode restricted key.

import { config } from '../config.js';
import type { ProdError } from './production.js';

export const stripeApiBase = () => (process.env.STRIPE_API_URL || 'https://api.stripe.com').replace(/\/$/, '');

async function call(f: typeof fetch, key: string, path: string): Promise<any> {
  const res = await f(`${stripeApiBase()}${path}`, { headers: { Authorization: `Bearer ${key}` } });
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new Error(`Stripe returned ${res.status}: ${body?.error?.message ?? 'request failed'}`.slice(0, 250));
  }
  return res.json();
}

/** Integration problems, not customers' cards being declined. */
const INTEGRATION_ERRORS = new Set(['invalid_request_error', 'api_error', 'idempotency_error', 'authentication_error']);

export async function fetchStripeErrors(opts: { key: string; fetchImpl?: typeof fetch; now?: Date }): Promise<ProdError[]> {
  const f = opts.fetchImpl ?? fetch;
  const now = opts.now ?? new Date();
  const since = Math.floor(now.getTime() / 1000) - Math.min(config.importWindowDays, 30) * 86_400;
  const out: ProdError[] = [];

  // 1. Webhook events Stripe could not deliver, grouped by event type.
  const failed = await call(f, opts.key, `/v1/events?delivery_success=false&limit=100&created%5Bgte%5D=${since}`);
  const byType = new Map<string, { n: number; last: number; mode: string }>();
  for (const e of (failed?.data ?? []) as { type: string; created: number; livemode?: boolean }[]) {
    const cur = byType.get(e.type) ?? { n: 0, last: 0, mode: e.livemode ? 'live' : 'test' };
    cur.n++;
    cur.last = Math.max(cur.last, e.created);
    byType.set(e.type, cur);
  }
  for (const [type, v] of byType) {
    out.push({
      ref: `stripe:webhook:${type}`,
      title: `Stripe webhook not delivered: ${type}`,
      errorText: `Stripe webhook delivery failed for ${type} events (endpoint did not return 2xx)`,
      body: `Stripe could not deliver ${v.n} ${type} event${v.n === 1 ? '' : 's'} (${v.mode} mode) to your webhook endpoint. Usual causes: wrong URL, signature check failing, or the handler erroring or timing out.`,
      occurredAt: new Date(v.last * 1000).toISOString(),
      count: v.n,
      url: 'https://dashboard.stripe.com/workbench/webhooks',
    });
  }

  // 2. Endpoints Stripe disabled after failing for days.
  const endpoints = await call(f, opts.key, `/v1/webhook_endpoints?limit=100`);
  for (const ep of (endpoints?.data ?? []) as { id: string; url: string; status: string; livemode?: boolean }[]) {
    if (ep.status !== 'disabled') continue;
    let host = ep.url;
    try {
      const u = new URL(ep.url);
      host = u.host + u.pathname;
    } catch {
      /* keep */
    }
    out.push({
      ref: `stripe:endpoint-disabled:${ep.id}`,
      title: `Stripe switched off a webhook endpoint: ${host.slice(0, 120)}`,
      errorText: `Stripe webhook endpoint disabled after repeated delivery failures: ${host}`,
      body: `Stripe disabled the ${ep.livemode ? 'live' : 'test'} webhook endpoint ${host}. No events reach your app until it is fixed and turned back on in the Stripe dashboard.`,
      occurredAt: now.toISOString(),
      url: 'https://dashboard.stripe.com/workbench/webhooks',
    });
  }

  // 3. Payment failures caused by the code, grouped by error code.
  const pays = await call(f, opts.key, `/v1/events?type=payment_intent.payment_failed&limit=100&created%5Bgte%5D=${since}`);
  const byCode = new Map<string, { n: number; last: number; message: string; type: string }>();
  for (const e of (pays?.data ?? []) as { created: number; data?: { object?: { last_payment_error?: { type?: string; code?: string; message?: string } } } }[]) {
    const err = e.data?.object?.last_payment_error;
    if (!err?.type || !INTEGRATION_ERRORS.has(err.type)) continue;
    const code = err.code ?? err.type;
    const cur = byCode.get(code) ?? { n: 0, last: 0, message: err.message ?? '', type: err.type };
    cur.n++;
    cur.last = Math.max(cur.last, e.created);
    byCode.set(code, cur);
  }
  for (const [code, v] of byCode) {
    out.push({
      ref: `stripe:payment-error:${code}`,
      title: `Stripe payment failed because of the integration: ${code}`,
      errorText: `${v.type} ${code}: ${v.message}`.slice(0, 1000),
      body: `${v.n} payment${v.n === 1 ? '' : 's'} failed with ${code} (${v.type}). This comes from how the app calls Stripe, not from customers' cards.`,
      occurredAt: new Date(v.last * 1000).toISOString(),
      count: v.n,
      url: 'https://dashboard.stripe.com/events',
    });
  }
  return out;
}
