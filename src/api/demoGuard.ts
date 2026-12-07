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
