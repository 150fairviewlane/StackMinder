// Security headers for every response, and a strict Content Security Policy
// for the dashboard. The dashboard loads nothing from other sites except the
// Supabase project it signs in with.

import type { NextFunction, Request, Response } from 'express';
import { config } from '../config.js';

export function contentSecurityPolicy(supabaseUrl = config.supabaseUrl): string {
  const supabase = supabaseUrl ? new URL(supabaseUrl).origin : '';
  return [
    "default-src 'self'",
    "script-src 'self'",
    // Inline style attributes are set through the DOM by the dashboard.
    "style-src 'self' 'unsafe-inline'",
    "font-src 'self'",
    "img-src 'self' data:",
    `connect-src 'self'${supabase ? ` ${supabase} ${supabase.replace(/^https:/, 'wss:')}` : ''}`,
    "frame-ancestors 'none'",
    "base-uri 'none'",
    "form-action 'self'",
    "object-src 'none'",
  ].join('; ');
}

export function securityHeaders() {
  const csp = contentSecurityPolicy();
  const https = config.appUrl.startsWith('https://');
  return (_req: Request, res: Response, next: NextFunction) => {
    res.set('X-Content-Type-Options', 'nosniff');
    res.set('Referrer-Policy', 'no-referrer');
    res.set('X-Frame-Options', 'DENY');
    res.set('Cross-Origin-Opener-Policy', 'same-origin');
    res.set('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=()');
    res.set('Content-Security-Policy', csp);
    if (https) res.set('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    next();
  };
}
