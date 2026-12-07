// HTTP side of one-tap sign-in (see oauth.ts). The approval page itself is
// public/authorize.html; it signs the person in with Supabase like the
// dashboard does, then calls /api/oauth/approve.

import path from 'node:path';
import express, { type Express, type NextFunction, type Request, type Response } from 'express';
import type { Db } from '../db.js';
import { LIMITS, RateLimiter, limitBy } from '../security/rateLimit.js';
import {
  AuthorizePageError,
  authorizationServerMetadata,
  checkAuthorizeRequest,
  deny,
  exchangeToken,
  OAuthError,
  protectedResourceMetadata,
  registerClient,
  revokeToken,
  type AuthorizeParams,
  type MetadataFetcher,
} from './oauth.js';

const PARAMS = ['response_type', 'client_id', 'redirect_uri', 'code_challenge', 'code_challenge_method', 'state', 'scope', 'resource'] as const;

export function pickParams(src: Record<string, unknown>): AuthorizeParams {
  const out: AuthorizeParams = {};
  for (const k of PARAMS) if (typeof src[k] === 'string') out[k] = (src[k] as string).slice(0, 2000);
  return out;
}

/** OAuth discovery and token calls come from other sites' code (tools, browser inspectors). */
function openCors(req: Request, res: Response, next: NextFunction) {
  res.set('Access-Control-Allow-Origin', '*');
  res.set('Access-Control-Allow-Headers', 'Authorization, Content-Type, MCP-Protocol-Version');
  res.set('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  if (req.method === 'OPTIONS') return void res.status(204).end();
  next();
}

function oauthJsonError(res: Response, err: unknown) {
  if (err instanceof OAuthError) {
    if (err.status === 401) res.set('WWW-Authenticate', 'Basic realm="stackminder"');
    res.status(err.status).set('Cache-Control', 'no-store').json(err.toJSON());
    return;
  }
  console.error('[oauth] error', err);
  res.status(500).json({ error: 'server_error', error_description: 'Something went wrong.' });
}

function errorPage(res: Response, message: string) {
  const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
  res
    .status(400)
    .type('html')
    .send(
      `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>StackMinder</title><link rel="stylesheet" href="/app.css"></head><body><main class="main"><div class="signin stack"><h1>Could not connect</h1><p>${esc(message)}</p><p class="small muted">Nothing was shared. You can close this page.</p></div></main></body></html>`,
    );
}

export function mountOAuth(app: Express, deps: { db: Db; limiter: RateLimiter; fetcher?: MetadataFetcher; publicDir: string }) {
  const { db, fetcher } = deps;
  const ip = (req: Request) => req.ip ?? 'unknown';
  const limit = limitBy(deps.limiter, 'oauth-ip', LIMITS.publicPerIp, ip);

  // Discovery. Both the plain and the path-suffixed forms are served (RFC 9728 / 8414).
  const prm = (_req: Request, res: Response) => res.set('Cache-Control', 'public, max-age=3600').json(protectedResourceMetadata());
  const asm = (_req: Request, res: Response) => res.set('Cache-Control', 'public, max-age=3600').json(authorizationServerMetadata());
  app.use('/.well-known', openCors);
  app.get(['/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/mcp'], prm);
  app.get(['/.well-known/oauth-authorization-server', '/.well-known/oauth-authorization-server/mcp', '/.well-known/openid-configuration'], asm);

  const body = [express.urlencoded({ extended: false, limit: '20kb' }), express.json({ limit: '20kb' })];

  app.options(['/oauth/register', '/oauth/token', '/oauth/revoke'], openCors);

  app.post('/oauth/register', openCors, limitBy(deps.limiter, 'oauth-register', { max: 20 }, ip), ...body, async (req, res) => {
    try {
      res.status(201).set('Cache-Control', 'no-store').json(await registerClient(db, req.body ?? {}));
    } catch (err) {
      oauthJsonError(res, err);
    }
  });

  app.post('/oauth/token', openCors, limit, ...body, async (req, res) => {
    try {
      const b = Object.fromEntries(Object.entries(req.body ?? {}).map(([k, v]) => [k, typeof v === 'string' ? v : undefined]));
      res.set('Cache-Control', 'no-store').set('Pragma', 'no-cache').json(await exchangeToken(db, req.headers, b, fetcher));
    } catch (err) {
      oauthJsonError(res, err);
    }
  });

  app.post('/oauth/revoke', openCors, limit, ...body, async (req, res) => {
    await revokeToken(db, typeof req.body?.token === 'string' ? req.body.token : undefined).catch(() => {});
    res.status(200).json({});
  });

  // The approval page. Problems with the tool itself are shown here; other
  // problems are sent back to the tool as OAuth errors.
  app.get('/oauth/authorize', limit, async (req, res) => {
    try {
      await checkAuthorizeRequest(db, pickParams(req.query as Record<string, unknown>), fetcher);
      res.set('Cache-Control', 'no-store').sendFile(path.join(deps.publicDir, 'authorize.html'));
    } catch (err) {
      if (err instanceof AuthorizePageError) return errorPage(res, err.message);
      const redirect = (err as { redirect?: string }).redirect;
      if (redirect) return res.redirect(302, redirect);
      console.error('[oauth] authorize failed', err);
      errorPage(res, 'Something went wrong. Please try again.');
    }
  });

  // "Cancel" on the approval page (no sign-in needed to say no).
  app.post('/oauth/deny', limit, express.json({ limit: '20kb' }), async (req, res) => {
    try {
      res.json({ redirect_to: await deny(db, pickParams(req.body ?? {}), fetcher) });
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });
}
