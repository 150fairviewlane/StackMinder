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

export interface AppDeps {
  db: Db;
  /** Checks a dashboard sign-in token. Defaults to asking Supabase. */
  verifyToken?: TokenVerifier;
  /** Lets anyone open the dashboard as the demo user. Never turn on in production. */
  demoMode?: boolean;
  /** Used for GitHub, Lovable and Sentry calls (tests pass a fake). */
  fetchImpl?: typeof fetch;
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
    apiRouter({ db: deps.db, fetchImpl: deps.fetchImpl }),
    apiErrorHandler,
  );

  // Dashboard (static files) and the Supabase browser library, served locally.
  app.get('/vendor/supabase.js', (_req, res) => {
    res.sendFile(require.resolve('@supabase/supabase-js/dist/umd/supabase.js'));
  });
  app.use(express.static(PUBLIC_DIR, { extensions: ['html'], maxAge: '5m' }));
  app.get(/^\/(?!api|mcp|vendor|internal).*/, (_req, res) => res.sendFile(path.join(PUBLIC_DIR, 'index.html')));

  return app;
}
