import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import express, { type Express } from 'express';
import { config } from './config.js';
import type { Db } from './db.js';
import { mountMcp } from './mcp/http.js';
import { requireUser, supabaseVerifier, type TokenVerifier } from './api/auth.js';
import { apiErrorHandler, apiRouter } from './api/routes.js';
import { mountCron } from './jobs.js';
import { finishLovableOAuth, verifyOAuthState } from './integrations/lovable.js';
import type { Client } from '@modelcontextprotocol/client';
import type Stripe from 'stripe';
import { handleStripeEvent, stripeClient } from './billing/stripe.js';

export interface AppDeps {
  db: Db;
  /** Checks a dashboard sign-in token. Defaults to asking Supabase. */
  verifyToken?: TokenVerifier;
  /** Lets anyone open the dashboard as the demo user. Never turn on in production. */
  demoMode?: boolean;
  /** Used for GitHub, Lovable and Sentry calls (tests pass a fake). */
  fetchImpl?: typeof fetch;
  /** Opens an MCP client to Lovable for a user (tests pass a fake). */
  lovableClient?: (userId: string) => Promise<Client>;
  /** Stripe client (tests pass one; null turns payments off). */
  stripe?: Stripe | null;
}

const here = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.resolve(here, '..', 'public');
const require = createRequire(import.meta.url);

export function createApp(deps: AppDeps): Express {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', true);

  app.use((_req, res, next) => {
    res.set('X-Content-Type-Options', 'nosniff');
    res.set('Referrer-Policy', 'no-referrer');
    next();
  });

  app.get('/health', (_req, res) => {
    res.json({ ok: true, service: 'dejafixed' });
  });

  // MCP endpoint for AI tools.
  app.use('/mcp', express.json({ limit: '1mb' }));
  mountMcp(app, deps.db);

  // Scheduled jobs (alerts, weekly digest) for an external scheduler.
  app.use('/internal', express.json());
  mountCron(app, deps.db);

  // Stripe webhook: needs the raw body to verify Stripe's signature.
  app.post('/webhooks/stripe', express.raw({ type: '*/*', limit: '1mb' }), async (req, res) => {
    const stripe = deps.stripe !== undefined ? deps.stripe : stripeClient();
    const secret = config.stripeWebhookSecret;
    if (!stripe || !secret) {
      res.status(503).json({ error: 'Stripe is not configured' });
      return;
    }
    let event: Stripe.Event;
    try {
      event = stripe.webhooks.constructEvent(req.body, String(req.headers['stripe-signature'] ?? ''), secret);
    } catch {
      res.status(400).json({ error: 'Invalid signature' });
      return;
    }
    try {
      res.json({ received: true, result: await handleStripeEvent(deps.db, stripe, event) });
    } catch (err) {
      console.error('[stripe] webhook failed', err);
      res.status(500).json({ error: 'Webhook handling failed' });
    }
  });

  // Lovable sends the browser back here after the user approves DejaFixed.
  app.get('/oauth/lovable/callback', async (req, res) => {
    const code = typeof req.query.code === 'string' ? req.query.code : '';
    const state = typeof req.query.state === 'string' ? req.query.state : '';
    const iss = typeof req.query.iss === 'string' ? req.query.iss : undefined;
    try {
      const userId = code && state ? await verifyOAuthState(deps.db, state) : null;
      if (!userId) throw new Error('This sign-in link is invalid or expired.');
      await finishLovableOAuth(deps.db, userId, code, iss, deps.fetchImpl);
      res.redirect('/#/integrations?lovable=connected');
    } catch (err) {
      console.warn('[lovable] oauth callback failed:', (err as Error).message);
      res.redirect('/#/integrations?lovable=failed');
    }
  });

  // Public settings the dashboard needs to show the sign-in form.
  app.get('/api/config', (_req, res) => {
    res.json({
      supabaseUrl: config.supabaseUrl ?? null,
      supabaseAnonKey: config.supabaseAnonKey ?? null,
      demoMode: Boolean(deps.demoMode),
      appUrl: config.appUrl,
    });
  });

  // Signed-in JSON API for the dashboard.
  app.use(
    '/api',
    express.json({ limit: '1mb' }),
    requireUser(deps.verifyToken ?? supabaseVerifier(), { demoMode: deps.demoMode }),
    apiRouter({ db: deps.db, fetchImpl: deps.fetchImpl, lovableClient: deps.lovableClient, stripe: deps.stripe }),
    apiErrorHandler,
  );

  // Dashboard (static files) and the Supabase browser library, served locally.
  app.get('/vendor/supabase.js', (_req, res) => {
    res.sendFile(require.resolve('@supabase/supabase-js/dist/umd/supabase.js'));
  });
  app.use(express.static(PUBLIC_DIR, { extensions: ['html'], maxAge: '5m' }));
  app.get(/^\/(?!api|mcp|vendor|internal|oauth|webhooks).*/, (_req, res) => res.sendFile(path.join(PUBLIC_DIR, 'index.html')));

  return app;
}
