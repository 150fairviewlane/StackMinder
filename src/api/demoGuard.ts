// In DEMO_MODE anyone can open the demo account, so it must not hold real
// secrets or spend real money. These actions are refused for the demo user.

import type { NextFunction, Request, Response } from 'express';

const BLOCKED: [method: string, path: RegExp][] = [
  ['POST', /^\/keys/],
  ['DELETE', /^\/keys/],
  ['PUT', /^\/integrations\//],
  ['DELETE', /^\/integrations\//],
  ['POST', /^\/integrations\//],
  ['POST', /^\/billing\//],
  ['POST', /^\/projects\/[^/]+\/(import|push)/],
  ['POST', /^\/playbook\/draft/],
  ['PATCH', /^\/me$/],
  ['DELETE', /^\/me$/],
  ['POST', /^\/oauth\//],
  ['POST', /^\/library\//],
  ['PUT', /^\/chat\//],
  ['POST', /^\/share-cards/],
  ['POST', /^\/referrals/],
  ['POST', /^\/community/],
  ['POST', /^\/public-playbooks/],
  ['PATCH', /^\/public-playbooks/],
  ['DELETE', /^\/public-playbooks/],
  ['POST', /^\/badge/],
  ['POST', /^\/chat\//],
  ['PATCH', /^\/chat\//],
  ['DELETE', /^\/chat\//],
  ['POST', /^\/teams/],
  ['PATCH', /^\/teams/],
  ['DELETE', /^\/teams/],
];

export function demoGuard(req: Request, res: Response, next: NextFunction) {
  if (req.user?.demo && BLOCKED.some(([m, p]) => m === req.method && p.test(req.path))) {
    res.status(403).json({ error: 'Not available in the demo. Sign up to use this.' });
    return;
  }
  next();
}

/**
 * DEMO_MODE=public: the demo is open to anyone on the live site, so it is
 * look-only. Every change is refused (the dashboard says "Sign up free to
 * save your own"), and the account is reset every night anyway.
 */
export function readOnlyDemoGuard(req: Request, res: Response, next: NextFunction) {
  // Anonymous product events (no person attached) are the one thing the demo may send.
  if (req.user?.demo && req.method !== 'GET' && req.method !== 'HEAD' && !(req.method === 'POST' && req.path === '/events')) {
    res.status(403).json({ error: 'This is a look-only demo. Sign up free to save your own fixes and rules.', demo: true });
    return;
  }
  next();
}

export type DemoMode = false | 'editable' | 'public';

/** DEMO_MODE env: "public" = look-only demo for the live site; "true" = editable (local testing only). */
export function demoModeFromEnv(v: string | undefined): DemoMode {
  const s = (v ?? '').trim().toLowerCase();
  if (s === 'public') return 'public';
  if (s === 'true') return 'editable';
  return false;
}
