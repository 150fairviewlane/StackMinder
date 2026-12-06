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
import { LIMITS, RateLimiter, limitBy } from './security/rateLimit.js';
import { securityHeaders } from './security/headers.js';
import { demoGuard } from './api/demoGuard.js';
import { mountUnsubscribe } from './alerts/unsubscribe.js';
import { mountOAuth } from './auth/oauthRoutes.js';
import type { MetadataFetcher } from './auth/oauth.js';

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
  /** Playbook drafter (tests pass a fake). */
  drafter?: import('./playbook/draft.js').Drafter;
  /** Stripe client (tests pass one; null turns payments off). */
  stripe?: Stripe | null;
  /** Rate limiter (tests pass one with their own clock). */
  limiter?: RateLimiter;
  /** Fetches OAuth client metadata documents (tests pass a fake). */
  metadataFetcher?: MetadataFetcher;
}

const here = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.resolve(here, '..', 'public');
const require = createRequire(import.meta.url);

export function createApp(deps: AppDeps): Express {
  const app = express();
  app.disable('x-powered-by');
  // Replit puts one proxy in front of the app; trust only that one, so
  // visitors cannot fake their IP address with X-Forwarded-For.
  app.set('trust proxy', config.trustProxy);
  const limiter = deps.limiter ?? new RateLimiter();
  const ip = (req: express.Request) => req.ip ?? 'unknown';

  app.use(securityHeaders());

  app.get('/health', (_req, res) => {
    res.json({ ok: true, service: 'dejafixed' });
  });

  // One-tap sign-in for AI tools (OAuth 2.1 for the MCP endpoint).
  mountOAuth(app, { db: deps.db, limiter, fetcher: deps.metadataFetcher, publicDir: PUBLIC_DIR });

  // MCP endpoint for AI tools.
  app.use('/mcp', limitBy(limiter, 'mcp-ip', LIMITS.mcpPerIp, ip), express.json({ limit: '1mb' }));
  mountMcp(app, deps.db, limiter);

  // Scheduled jobs (alerts, weekly digest) for an external scheduler.
  app.use('/internal', limitBy(limiter, 'public-ip', LIMITS.publicPerIp, ip), express.json({ limit: '10kb' }));
  mountCron(app, deps.db);

  // Stripe webhook: needs the raw body to verify Stripe's signature.
  app.post('/webhooks/stripe', limitBy(limiter, 'webhook-ip', { max: 300 }, ip), express.raw({ type: '*/*', limit: '1mb' }), async (req, res) => {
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

  // Weekly digest unsubscribe links.
  app.use('/unsubscribe', limitBy(limiter, 'public-ip', LIMITS.publicPerIp, ip));
  mountUnsubscribe(app, deps.db);

  // Lovable sends the browser back here after the user approves DejaFixed.
  app.get('/oauth/lovable/callback', limitBy(limiter, 'public-ip', LIMITS.publicPerIp, ip), async (req, res) => {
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
    limitBy(limiter, 'api-ip', LIMITS.apiPerIp, ip),
    express.json({ limit: '1mb' }),
    requireUser(deps.verifyToken ?? supabaseVerifier(), { demoMode: deps.demoMode }),
    limitBy(limiter, 'api-user', LIMITS.apiPerUser, (req) => req.user?.id),
    limitBy(limiter, 'heavy-user', LIMITS.heavyPerUser, (req) =>
      req.method === 'POST' && (/^\/projects\/[^/]+\/(import|push)/.test(req.path) || /^\/teams\/[^/]+\/invites$/.test(req.path)) ? req.user?.id : undefined),
    demoGuard,
    apiRouter({ db: deps.db, fetchImpl: deps.fetchImpl, lovableClient: deps.lovableClient, stripe: deps.stripe, drafter: deps.drafter, metadataFetcher: deps.metadataFetcher }),
    apiErrorHandler,
  );

  // Dashboard (static files) and the Supabase browser library, served locally.
  app.get('/vendor/supabase.js', (_req, res) => {
    res.sendFile(require.resolve('@supabase/supabase-js/dist/umd/supabase.js'));
  });
  // Fonts are served from this app, so visitors' browsers never contact Google.
  const FONTS: Record<string, string> = {
    'inter-400.woff2': '@fontsource/inter/files/inter-latin-400-normal.woff2',
    'inter-500.woff2': '@fontsource/inter/files/inter-latin-500-normal.woff2',
    'inter-600.woff2': '@fontsource/inter/files/inter-latin-600-normal.woff2',
    'space-grotesk-500.woff2': '@fontsource/space-grotesk/files/space-grotesk-latin-500-normal.woff2',
    'space-grotesk-600.woff2': '@fontsource/space-grotesk/files/space-grotesk-latin-600-normal.woff2',
    'space-grotesk-700.woff2': '@fontsource/space-grotesk/files/space-grotesk-latin-700-normal.woff2',
  };
  app.get('/vendor/fonts/:file', (req, res) => {
    const f = FONTS[String(req.params.file)];
    if (!f) return void res.status(404).end();
    res.set('Cache-Control', 'public, max-age=31536000, immutable');
    res.sendFile(require.resolve(f));
  });
  app.use(express.static(PUBLIC_DIR, { extensions: ['html'], maxAge: '5m' }));
  app.get(/^\/(?!api|mcp|vendor|internal|oauth|webhooks|unsubscribe|\.well-known).*/, (_req, res) => res.sendFile(path.join(PUBLIC_DIR, 'index.html')));

  return app;
}
