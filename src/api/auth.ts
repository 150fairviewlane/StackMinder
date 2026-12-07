// Dashboard sign-in. The browser signs in with Supabase Auth (email link or
// code) and sends its access token; the server asks Supabase who it belongs
// to. Results are cached for a minute to keep the dashboard fast.

import crypto from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import { config } from '../config.js';

export interface SignedInUser {
  id: string;
  email: string | null;
  /** The shared demo account (DEMO_MODE). */
  demo?: boolean;
}

export type TokenVerifier = (token: string) => Promise<SignedInUser | null>;

export const DEMO_USER_ID = '00000000-0000-4000-8000-00000000d3e0';

const cache = new Map<string, { user: SignedInUser | null; until: number }>();

export function supabaseVerifier(fetchImpl: typeof fetch = fetch): TokenVerifier {
  return async (token) => {
    const url = config.supabaseUrl;
    const anon = config.supabaseAnonKey;
    if (!url || !anon) throw new Error('SUPABASE_URL and SUPABASE_ANON_KEY must be set');
    const key = crypto.createHash('sha256').update(token).digest('hex');
    const hit = cache.get(key);
    if (hit && hit.until > Date.now()) return hit.user;
    const res = await fetchImpl(`${url.replace(/\/$/, '')}/auth/v1/user`, {
      headers: { apikey: anon, Authorization: `Bearer ${token}` },
    });
    const user = res.ok ? ((await res.json()) as { id: string; email?: string }) : null;
    const out = user?.id ? { id: user.id, email: user.email ?? null } : null;
    cache.set(key, { user: out, until: Date.now() + 60_000 });
    if (cache.size > 5000) cache.clear();
    return out;
  };
}

declare module 'express-serve-static-core' {
  interface Request {
    user?: SignedInUser;
  }
}

export function requireUser(verify: TokenVerifier, opts: { demoMode?: boolean } = {}) {
  return async (req: Request, res: Response, next: NextFunction) => {
    const h = req.headers.authorization;
    const token = h?.toLowerCase().startsWith('bearer ') ? h.slice(7).trim() : '';
    if (!token) {
      res.status(401).json({ error: 'Please sign in.' });
      return;
    }
    if (opts.demoMode && token === 'demo') {
      req.user = { id: DEMO_USER_ID, email: 'demo@stackminder.app', demo: true };
      next();
      return;
    }
    try {
      const user = await verify(token);
      if (!user) {
        res.status(401).json({ error: 'Your sign-in has expired. Please sign in again.' });
        return;
      }
      req.user = user;
      next();
    } catch (err) {
      next(err);
    }
  };
}
