// HTTP endpoints for the Chrome extension: /ext/*.
// Signed in with the extension's own key (Authorization: Bearer smk_...).

import express, { type Express, type Request, type Response } from 'express';
import { ZodError } from 'zod';
import { withUser, type Db, type Tx } from '../db.js';
import { resolveApiKey } from '../auth/apiKeys.js';
import { PlanLimitError } from '../plans.js';
import { LIMITS, RateLimiter, limitBy, tooMany } from '../security/rateLimit.js';
import { trackEvent } from '../analytics/product.js';
import { config } from '../config.js';
import { listProjects } from '../core/memory.js';
import { lookupBrowserError, recordOutcome, saveBrowserFix } from './browser.js';

export function mountExtension(app: Express, db: Db, limiter: RateLimiter) {
  const ip = (req: Request) => req.ip ?? 'unknown';
  app.use('/ext', limitBy(limiter, 'ext-ip', { max: 300 }, ip), express.json({ limit: '64kb' }));

  const call =
    (fn: (req: Request, tx: Tx, userId: string) => Promise<unknown>) =>
    async (req: Request, res: Response) => {
      const h = req.headers.authorization;
      const key = h?.toLowerCase().startsWith('bearer ') ? h.slice(7).trim() : '';
      const owner = await resolveApiKey(db, key).catch(() => null);
      if (!owner || owner.kind !== 'extension') {
        const wait = limiter.hit(`ext-auth-fail:${ip(req)}`, LIMITS.mcpAuthFailuresPerIp);
        if (wait) return tooMany(res, wait, 'Too many attempts with an invalid key. Please wait a minute.');
        return void res.status(401).json({ error: 'Not connected. Open StackMinder and tap "Connect this browser".' });
      }
      const wait = limiter.hit(`ext-key:${owner.keyId}`, { max: 60 });
      if (wait) return tooMany(res, wait, 'The extension is sending too many errors. Paused for a minute.');
      try {
        res.json(await withUser(db, owner.userId, (tx) => fn(req, tx, owner.userId)));
      } catch (err) {
        if (err instanceof ZodError) return void res.status(400).json({ error: 'Bad request', details: err.issues.slice(0, 3).map((i) => i.message) });
        if (err instanceof PlanLimitError) return void res.status(402).json({ error: err.message });
        console.error('[ext] failed', err);
        res.status(500).json({ error: 'Something went wrong on StackMinder.' });
      }
    };

  app.get('/ext/me', call(async (_req, tx, userId) => {
    const p = (await tx.query('select email, display_name from profiles where id = $1', [userId])).rows[0] ?? {};
    const projects = (await listProjects(tx)).map((x) => x.name);
    return { email: p.email ?? null, name: p.display_name ?? null, projects, app_url: config.appUrl };
  }));

  app.post('/ext/lookup', call((req, tx, userId) => lookupBrowserError(tx, userId, req.body ?? {})));

  app.post('/ext/fixes', call(async (req, tx, userId) => {
    const out = await saveBrowserFix(tx, userId, req.body ?? {});
    trackEvent(db, userId, req.body?.automatic ? 'extension_auto_saved' : 'extension_saved', { platform: req.body?.platform }).catch(() => {});
    return out;
  }));

  app.post('/ext/outcome', call((req, tx, userId) => recordOutcome(tx, userId, req.body ?? {})));
}
