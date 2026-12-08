import path from 'node:path';
import { HealthInputError, runHealthCheck } from './healthcheck/check.js';
import { cardPng, cardSvg, getShareCard } from './growth/savesCard.js';
import { shareCardPage } from './growth/sharePage.js';
import { galleryPage, notFoundPage, getPublicPlaybook, listPublicPlaybooks, playbookPage, sitemapXml } from './growth/publicPlaybooks.js';
import { badgeCount, badgeSvg } from './growth/badge.js';
import { readChatState } from './chat/connections.js';
import { finishSlackInstall, handleSlackEvent, verifySlack } from './chat/slack.js';
import { finishDiscordInstall, handleDiscordInteraction, verifyDiscord } from './chat/discord.js';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import express, { type Express } from 'express';
import { config } from './config.js';
import type { Db } from './db.js';
import { mountMcp } from './mcp/http.js';
import { mountExtension } from './extension/routes.js';
import { requireUser, supabaseVerifier, type TokenVerifier } from './api/auth.js';
import { apiErrorHandler, apiRouter } from './api/routes.js';
import { mountCron } from './jobs.js';
import { finishLovableOAuth, verifyOAuthState } from './integrations/lovable.js';
import type { Client } from '@modelcontextprotocol/client';
import type Stripe from 'stripe';
import { handleStripeEvent, stripeClient } from './billing/stripe.js';
import { LIMITS, RateLimiter, limitBy } from './security/rateLimit.js';
import { securityHeaders } from './security/headers.js';
import { demoGuard, readOnlyDemoGuard } from './api/demoGuard.js';
import { mountUnsubscribe } from './alerts/unsubscribe.js';
import crypto from 'node:crypto';
import { mountOAuth } from './auth/oauthRoutes.js';
import { handleInboundEmail, parseInbound, verifySvix } from './importers/inbox.js';
import { HOOK_SERVICES, handleProjectHook, isHookToken, type HookService } from './importers/hooks.js';
import type { MetadataFetcher } from './auth/oauth.js';

export interface AppDeps {
  db: Db;
  /** Checks a dashboard sign-in token. Defaults to asking Supabase. */
  verifyToken?: TokenVerifier;
  /**
   * Lets anyone open the dashboard as the demo user. true / 'editable' =
   * changes allowed (local testing only); 'public' = look-only, safe on the
   * live site.
   */
  demoMode?: boolean | 'editable' | 'public';
  /** Used for GitHub, Lovable and Sentry calls (tests pass a fake). */
  fetchImpl?: typeof fetch;
  /** Opens an MCP client to Lovable for a user (tests pass a fake). */
  lovableClient?: (userId: string) => Promise<Client>;
  /** Playbook drafter (tests pass a fake). */
  drafter?: import('./playbook/draft.js').Drafter;
  /** Stripe client (tests pass one; null turns payments off). */
  stripe?: Stripe | null;
  /** DNS TXT lookups for the free health check (tests pass a fake). */
  resolveTxt?: (name: string) => Promise<string[][]>;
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
    res.json({ ok: true, service: 'stackminder' });
  });

  // One-tap sign-in for AI tools (OAuth 2.1 for the MCP endpoint).
  mountOAuth(app, { db: deps.db, limiter, fetcher: deps.metadataFetcher, publicDir: PUBLIC_DIR });

  // MCP endpoint for AI tools.
  app.use('/mcp', limitBy(limiter, 'mcp-ip', LIMITS.mcpPerIp, ip), express.json({ limit: '1mb' }));
  mountMcp(app, deps.db, limiter);

  // Chrome extension (Lovable, Bolt and Replit previews).
  mountExtension(app, deps.db, limiter);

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

  // Alert inbox: failure emails forwarded to a project's address arrive here
  // from the inbound email provider. The secret in the path proves it is
  // the provider; Resend's Svix signature is checked too when configured.
  app.post('/webhooks/inbound-email/:secret', limitBy(limiter, 'webhook-ip', { max: 300 }, ip), express.raw({ type: '*/*', limit: '2mb' }), async (req, res) => {
    const expected = process.env.INBOUND_WEBHOOK_SECRET?.trim();
    const given = String(req.params.secret ?? '');
    if (!expected || given.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(given), Buffer.from(expected))) {
      res.status(404).end();
      return;
    }
    const raw = Buffer.isBuffer(req.body) ? req.body.toString('utf8') : '';
    const signing = process.env.RESEND_INBOUND_SIGNING_SECRET?.trim();
    if (signing && !verifySvix(signing, req.headers, raw)) {
      res.status(401).json({ error: 'Bad signature' });
      return;
    }
    try {
      let body: unknown;
      try {
        body = JSON.parse(raw);
      } catch {
        body = Object.fromEntries(new URLSearchParams(raw));
      }
      const email = await parseInbound(body, { fetchImpl: deps.fetchImpl });
      if (!email) return void res.status(200).json({ accepted: false, reason: 'unrecognized payload' });
      const out = await handleInboundEmail(deps.db, email);
      // Always 200 for unknown addresses, so the provider does not retry forever.
      res.status(200).json({ accepted: out.accepted, linked: out.result?.linked.length ?? 0, library: out.result?.library.length ?? 0, saved: out.result?.lessonsCreated ?? 0 });
    } catch (err) {
      console.error('[inbox] failed', err);
      res.status(500).json({ error: 'Could not process the email' });
    }
  });

  // Push sources: uptime monitors and user bug reports (Better Stack,
  // UptimeRobot, Crisp, Intercom, Tally). The project's secret token in the
  // address says which project it is for.
  app.post(
    '/webhooks/project/:token/:service',
    limitBy(limiter, 'webhook-ip', { max: 300 }, ip),
    limitBy(limiter, 'project-hook', { max: 60 }, (req) => String(req.params.token ?? '')),
    express.raw({ type: '*/*', limit: '256kb' }),
    async (req, res) => {
      const token = String(req.params.token ?? '');
      const service = String(req.params.service ?? '') as HookService;
      if (!isHookToken(token) || !HOOK_SERVICES.includes(service)) return void res.status(404).json({ error: 'Not found' });
      const raw = Buffer.isBuffer(req.body) ? req.body.toString('utf8') : '';
      let body: any = {};
      try {
        body = raw ? JSON.parse(raw) : {};
      } catch {
        body = Object.fromEntries(new URLSearchParams(raw));
      }
      // UptimeRobot can also send its values in the query string.
      if (service === 'uptimerobot' && body && typeof body === 'object') body = { ...req.query, ...body };
      try {
        const out = await handleProjectHook(deps.db, token, service, body);
        if (out.status === 'unknown_project') return void res.status(404).json({ error: 'Not found' });
        if (out.status === 'ignored') return void res.status(200).json({ accepted: false, reason: out.reason });
        res.status(200).json({ accepted: true, linked: out.result.linked.length, library: out.result.library.length, saved: out.result.lessonsCreated });
      } catch (err) {
        console.error('[hooks] failed', service, err);
        res.status(500).json({ error: 'Could not process the webhook' });
      }
    },
  );

  // Slack Events API: "fixed it" messages in threads.
  app.post('/webhooks/slack/events', limitBy(limiter, 'webhook-ip', { max: 600 }, ip), express.raw({ type: '*/*', limit: '1mb' }), async (req, res) => {
    const secret = process.env.SLACK_SIGNING_SECRET?.trim();
    const raw = Buffer.isBuffer(req.body) ? req.body.toString('utf8') : '';
    if (!secret || !verifySlack(secret, req.headers, raw)) return void res.status(401).json({ error: 'Bad signature' });
    let body: any;
    try {
      body = JSON.parse(raw);
    } catch {
      return void res.status(400).json({ error: 'Bad JSON' });
    }
    const out = handleSlackEvent(deps.db, body, deps.fetchImpl);
    res.json(out.reply);
    // Slack retries if we take more than 3 seconds, so the slow part runs after replying.
    if (out.later && !req.headers['x-slack-retry-num']) out.later().catch((err) => console.warn('[slack] could not save a fix:', err.message));
  });

  // Discord interactions: the "Save fix to StackMinder" message command.
  app.post('/webhooks/discord/interactions', limitBy(limiter, 'webhook-ip', { max: 600 }, ip), express.raw({ type: '*/*', limit: '1mb' }), async (req, res) => {
    const key = process.env.DISCORD_PUBLIC_KEY?.trim();
    const raw = Buffer.isBuffer(req.body) ? req.body.toString('utf8') : '';
    if (!key || !verifyDiscord(key, req.headers, raw)) return void res.status(401).send('invalid request signature');
    try {
      res.json(await handleDiscordInteraction(deps.db, JSON.parse(raw)));
    } catch (err) {
      console.warn('[discord] interaction failed:', (err as Error).message);
      res.json({ type: 4, data: { content: 'Something went wrong saving that fix. Try again in a minute.', flags: 64 } });
    }
  });

  // Slack and Discord send the browser back here after "Add to Slack/Discord".
  for (const provider of ['slack', 'discord'] as const) {
    app.get(`/oauth/${provider}/callback`, limitBy(limiter, 'public-ip', LIMITS.publicPerIp, ip), async (req, res) => {
      const code = typeof req.query.code === 'string' ? req.query.code : '';
      const state = typeof req.query.state === 'string' ? req.query.state : '';
      try {
        const who = code && state ? readChatState(state, provider) : null;
        if (!who) throw new Error('This link is invalid or expired.');
        if (provider === 'slack') await finishSlackInstall(deps.db, who.userId, who.projectId, code, deps.fetchImpl);
        else await finishDiscordInstall(deps.db, who.userId, who.projectId, code, deps.fetchImpl);
        res.redirect(`/#/integrations?${provider}=connected`);
      } catch (err) {
        console.warn(`[${provider}] connect failed:`, (err as Error).message);
        res.redirect(`/#/integrations?${provider}=failed`);
      }
    });
  }

  // Free Stack Health Check (no sign-up). Tight limits: it calls GitHub,
  // DNS and Supabase for anonymous visitors.
  app.post(
    '/public/health-check',
    limitBy(limiter, 'health-ip', { max: 5, windowMs: 3_600_000 }, ip),
    limitBy(limiter, 'health-all', { max: 300, windowMs: 3_600_000 }, () => 'all'),
    express.json({ limit: '20kb' }),
    async (req, res) => {
      try {
        const b = (req.body ?? {}) as Record<string, unknown>;
        const str = (v: unknown) => (typeof v === 'string' ? v.slice(0, 500) : null);
        const report = await runHealthCheck(
          { repo: str(b.repo), domain: str(b.domain), supabaseUrl: str(b.supabase_url), supabaseKey: str(b.supabase_key) },
          { fetchImpl: deps.fetchImpl, resolveTxt: deps.resolveTxt, githubToken: process.env.HEALTHCHECK_GITHUB_TOKEN || null },
        );
        res.set('Cache-Control', 'no-store').json(report);
      } catch (err) {
        if (err instanceof HealthInputError) return void res.status(400).json({ error: err.message });
        console.warn('[health-check] failed:', (err as Error).message);
        res.status(500).json({ error: 'The check could not finish. Please try again.' });
      }
    },
  );

  // Shareable Saves cards: public page (with preview image tags) and the image.
  app.get(/^\/s\/([A-Za-z0-9_-]{8,20})\.png$/, limitBy(limiter, 'card-ip', { max: 120 }, ip), async (req, res) => {
    const card = await getShareCard(deps.db, (req.params as unknown as string[])[0]);
    if (!card) return void res.status(404).end();
    const size = req.query.size === 'square' ? 'square' : 'wide';
    const link = card.referral_code ? `${config.appUrl.replace(/^https?:\/\//, '')}/?ref=${card.referral_code}` : config.appUrl;
    res.set('Cache-Control', 'public, max-age=86400').type('png').send(cardPng(cardSvg(card.stats, { size, name: card.display_name, link })));
  });
  app.get(/^\/s\/([A-Za-z0-9_-]{8,20})$/, limitBy(limiter, 'card-ip', { max: 120 }, ip), async (req, res) => {
    const code = (req.params as unknown as string[])[0];
    const card = await getShareCard(deps.db, code);
    if (!card) return void res.status(404).send('Not found');
    await deps.db.query(`update share_cards set views = views + 1 where code = $1`, [code]).catch(() => {});
    res.set('Cache-Control', 'public, max-age=300').type('html').send(shareCardPage(card, config.appUrl));
  });

  // Public playbooks (search-engine friendly pages), sitemap and robots.txt.
  app.get('/p', limitBy(limiter, 'public-ip', LIMITS.publicPerIp, ip), async (_req, res, next) => {
    try {
      res.set('Cache-Control', 'public, max-age=300').type('html').send(galleryPage(await listPublicPlaybooks(deps.db), config.appUrl));
    } catch (err) {
      next(err);
    }
  });
  app.get(/^\/p\/((?:starter-)?[a-z0-9][a-z0-9-]{2,70})$/, limitBy(limiter, 'public-ip', LIMITS.publicPerIp, ip), async (req, res, next) => {
    try {
      const slug = (req.params as unknown as string[])[0];
      const pb = await getPublicPlaybook(deps.db, slug);
      if (!pb) return void res.status(404).type('html').send(notFoundPage(config.appUrl));
      if (!pb.official) await deps.db.query(`update public_playbooks set views = views + 1 where slug = $1`, [slug]).catch(() => {});
      res.set('Cache-Control', 'public, max-age=300').type('html').send(playbookPage(pb, config.appUrl));
    } catch (err) {
      next(err);
    }
  });
  app.get('/sitemap.xml', limitBy(limiter, 'public-ip', LIMITS.publicPerIp, ip), async (_req, res, next) => {
    try {
      res.set('Cache-Control', 'public, max-age=3600').type('application/xml').send(await sitemapXml(deps.db, config.appUrl));
    } catch (err) {
      next(err);
    }
  });
  app.get('/robots.txt', (_req, res) => {
    res.type('text/plain').send(`User-agent: *\nAllow: /$\nAllow: /p\nAllow: /check\nAllow: /s/\nAllow: /privacy\nAllow: /terms\nDisallow: /api/\nDisallow: /mcp\nDisallow: /oauth/\nDisallow: /internal/\nSitemap: ${config.appUrl}/sitemap.xml\n`);
  });

  // "Fixed by StackMinder" badge image (no number unless the person turned it on).
  app.get(/^\/badge(?:\/([a-z0-9]{6,16}))?\.svg$/, limitBy(limiter, 'card-ip', { max: 300 }, ip), async (req, res) => {
    const code = (req.params as unknown as string[])[0];
    const count = code ? await badgeCount(deps.db, code).catch(() => null) : null;
    res.set('Cache-Control', 'public, max-age=3600').type('image/svg+xml').send(badgeSvg(count, req.query.style === 'dark' ? 'dark' : 'light'));
  });

  // Weekly digest unsubscribe links.
  app.use('/unsubscribe', limitBy(limiter, 'public-ip', LIMITS.publicPerIp, ip));
  mountUnsubscribe(app, deps.db);

  // Lovable sends the browser back here after the user approves StackMinder.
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
      demoReadOnly: deps.demoMode === 'public',
      appUrl: config.appUrl,
    });
  });

  // Signed-in JSON API for the dashboard.
  app.use(
    '/api',
    limitBy(limiter, 'api-ip', LIMITS.apiPerIp, ip),
    express.json({ limit: '1mb' }),
    requireUser(deps.verifyToken ?? supabaseVerifier(), { demoMode: Boolean(deps.demoMode) }),
    limitBy(limiter, 'api-user', LIMITS.apiPerUser, (req) => req.user?.id),
    limitBy(limiter, 'heavy-user', LIMITS.heavyPerUser, (req) =>
      req.method === 'POST' && (/^\/projects\/[^/]+\/(import|push)/.test(req.path) || /^\/teams\/[^/]+\/invites$/.test(req.path) || req.path === '/digest/test') ? req.user?.id : undefined),
    deps.demoMode === 'public' ? readOnlyDemoGuard : demoGuard,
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
  app.get(/^\/(?!api|mcp|vendor|internal|oauth|webhooks|unsubscribe|public\/|s\/|p\/|badge|\.well-known).*/, (_req, res) => res.sendFile(path.join(PUBLIC_DIR, 'index.html')));

  return app;
}
