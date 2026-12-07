// Background work: daily alerts and the Monday digest.
//
// Two ways to trigger it:
// 1. In-process timer (works when the Replit deployment is always on,
//    e.g. a Reserved VM).
// 2. POST /internal/cron?task=alerts|digest with header
//    "Authorization: Bearer <CRON_SECRET>" from a Replit Scheduled
//    Deployment or any cron service (works with autoscale, which sleeps).

import crypto from 'node:crypto';
import { pruneEvents } from './analytics/product.js';
import type { Express } from 'express';
import { config } from './config.js';
import { withUser, type Db } from './db.js';
import { refreshAlerts } from './alerts/engine.js';
import { sendWeeklyDigests } from './alerts/digest.js';
import { embedPendingLessons } from './search/semantic.js';
import { runAutoPush, runAutoSync } from './automation/autopilot.js';
import { deliverChatAlertsForAll } from './chat/notify.js';
import { syncAllContributions } from './community/community.js';
import { processReferralRewards } from './growth/referrals.js';
import { stripeClient } from './billing/stripe.js';
import { seedDemo } from './demo/seed.js';
import { demoModeFromEnv } from './api/demoGuard.js';

/** The public demo is reset once a day so visitors always see the same tidy account. */
export async function resetPublicDemo(db: Db): Promise<boolean> {
  if (demoModeFromEnv(process.env.DEMO_MODE) !== 'public') return false;
  await seedDemo(db);
  return true;
}

export async function runAlertsForAll(db: Db, now = new Date()) {
  const users = (await db.query(`select id from profiles`)).rows as { id: string }[];
  let added = 0;
  for (const u of users) {
    try {
      added += await withUser(db, u.id, (tx) => refreshAlerts(tx, u.id, now));
    } catch (err) {
      console.warn(`[alerts] failed for one user: ${(err as Error).message}`);
    }
  }
  const chat = await deliverChatAlertsForAll(db).catch((err) => {
    console.warn('[chat] delivery failed:', err.message);
    return { users: 0, sent: 0 };
  });
  // Daily housekeeping for growth features. Failures never stop alerts.
  await processReferralRewards(db, stripeClient()).catch((err) => console.warn('[referrals]', err.message));
  await syncAllContributions(db).catch((err) => console.warn('[community]', err.message));
  return { users: users.length, added, chat_sent: chat.sent };
}

/** Compare secrets in constant time, so timing does not leak them. */
export function sameSecret(given: string, expected: string): boolean {
  const a = crypto.createHash('sha256').update(given).digest();
  const b = crypto.createHash('sha256').update(expected).digest();
  return crypto.timingSafeEqual(a, b);
}

export function mountCron(app: Express, db: Db) {
  app.post('/internal/cron', async (req, res) => {
    const secret = config.cronSecret;
    if (!secret || !sameSecret(req.headers.authorization ?? '', `Bearer ${secret}`)) {
      res.status(401).json({ error: 'unauthorized' });
      return;
    }
    const task = String(req.query.task ?? '');
    try {
      if (task === 'alerts') {
        const demo_reset = await resetPublicDemo(db).catch((err) => (console.warn('[demo]', err.message), false));
        const events_pruned = await pruneEvents(db).catch(() => 0);
        res.json({ ...(await runAlertsForAll(db)), embedded: await embedPendingLessons(db), demo_reset, events_pruned });
      }
      else if (task === 'digest') res.json(await sendWeeklyDigests(db));
      else if (task === 'autopilot') res.json({ synced: await runAutoSync(db), pushed: await runAutoPush(db) });
      else res.status(400).json({ error: 'task must be alerts, digest or autopilot' });
    } catch (err) {
      console.error('[cron]', err);
      res.status(500).json({ error: (err as Error).message });
    }
  });
}

/** Hourly tick: alerts once a day, digest on Mondays from 13:00 UTC (8 or 9 AM Eastern). */
export function startBackgroundJobs(db: Db, opts: { resetDemo?: boolean } = {}) {
  let lastAlertsDay = '';
  const tick = async () => {
    const now = new Date();
    const day = now.toISOString().slice(0, 10);
    try {
      await embedPendingLessons(db);
      if (day !== lastAlertsDay) {
        lastAlertsDay = day;
        await runAutoSync(db, now);
        await runAutoPush(db, now); // each project at most once a week
        await runAlertsForAll(db, now);
        if (opts.resetDemo) await resetPublicDemo(db).catch((err) => console.warn('[demo]', err.message));
      }
      if (now.getUTCDay() === 1 && now.getUTCHours() >= 13) await sendWeeklyDigests(db, now);
    } catch (err) {
      console.warn('[jobs]', (err as Error).message);
    }
  };
  setTimeout(tick, 30_000);
  return setInterval(tick, 60 * 60 * 1000);
}
