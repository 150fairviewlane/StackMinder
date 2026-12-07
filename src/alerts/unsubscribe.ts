// One-click unsubscribe for the weekly digest (RFC 8058 style).
// The link carries the user id and an HMAC signature, so it works without
// signing in but cannot be forged for someone else.

import crypto from 'node:crypto';
import type { Express } from 'express';
import express from 'express';
import { config } from '../config.js';
import { withService, type Db } from '../db.js';

function secret(): string | undefined {
  return config.encryptionKey ?? config.cronSecret;
}

export function unsubscribeSignature(userId: string): string | null {
  const s = secret();
  if (!s) return null;
  return crypto.createHmac('sha256', s).update(`unsubscribe:${userId}`).digest('base64url').slice(0, 32);
}

export function unsubscribeUrl(userId: string): string | null {
  const sig = unsubscribeSignature(userId);
  return sig ? `${config.appUrl}/unsubscribe?u=${encodeURIComponent(userId)}&s=${sig}` : null;
}

function valid(userId: unknown, sig: unknown): userId is string {
  if (typeof userId !== 'string' || typeof sig !== 'string') return false;
  const expected = unsubscribeSignature(userId);
  if (!expected || expected.length !== sig.length) return false;
  return crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(sig));
}

const page = (body: string) =>
  `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>StackMinder</title><link rel="stylesheet" href="/app.css"></head><body><main class="main"><div class="card stack" style="max-width:520px;margin:40px auto">${body}</div></main></body></html>`;

export function mountUnsubscribe(app: Express, db: Db) {
  // Opening the link only shows a button, so email scanners that follow
  // links do not unsubscribe people by accident.
  app.get('/unsubscribe', (req, res) => {
    const { u, s } = req.query;
    if (!valid(u, s)) return void res.status(400).send(page('<h1>Link not valid</h1><p>You can turn the digest off on the Account page.</p>'));
    res.send(
      page(`<h1>Stop the weekly digest?</h1><form method="post" action="/unsubscribe?u=${encodeURIComponent(u)}&amp;s=${encodeURIComponent(String(s))}"><button class="btn primary" type="submit">Yes, stop the emails</button></form>`),
    );
  });
  // Mail apps' one-click button POSTs here directly.
  app.post('/unsubscribe', express.urlencoded({ extended: false, limit: '2kb' }), async (req, res) => {
    const { u, s } = req.query;
    if (!valid(u, s)) return void res.status(400).send(page('<h1>Link not valid</h1>'));
    await withService(db, (tx) => tx.query('update profiles set digest_opt_in = false where id = $1', [u]));
    res.send(page('<h1>Done</h1><p>You will not get the weekly digest any more. You can turn it back on on the Account page.</p>'));
  });
}
