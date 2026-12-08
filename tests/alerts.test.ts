import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { findAlerts, refreshAlerts, openAlerts } from '../src/alerts/engine.js';
import { buildDigest, fmtHours, resendSender, sendTestDigest, sendWeeklyDigests, weekStart } from '../src/alerts/digest.js';
import { runAlertsForAll } from '../src/jobs.js';
import { withUser } from '../src/db.js';
import { closeTestDb, createUser, resetDb, testDb } from './helpers/db.js';

const db = testDb();
let u: string;
const NOW = new Date('2026-12-07T15:00:00Z'); // a Monday
const daysAgo = (n: number) => new Date(NOW.getTime() - n * 86_400_000);

async function project(name: string) {
  return (await db.query(`insert into projects (user_id, name) values ($1, $2) returning id`, [u, name])).rows[0].id as string;
}
async function lesson(projectId: string | null, fields: Record<string, unknown>) {
  const cols = ['user_id', 'project_id', ...Object.keys(fields)];
  const vals = [u, projectId, ...Object.values(fields)];
  return (
    await db.query(`insert into lessons (${cols.join(',')}) values (${cols.map((_, i) => `$${i + 1}`).join(',')}) returning id`, vals)
  ).rows[0].id as string;
}

beforeEach(async () => {
  await resetDb();
  u = await createUser('dave@example.com', 'builder');
});
afterAll(closeTestDb);

describe('alerts engine', () => {
  it('flags recurring errors, failing fixes, sibling fixes and outdated notes', async () => {
    const portal = await project('Client Portal');
    const sermon = await project('Sermon App');
    await lesson(portal, { title: 'Webhook timeout', fix: 'Raise timeout', times_seen: 4, last_seen_at: daysAgo(2), tags: ['stripe'] });
    await lesson(portal, { title: 'Image upload fails', fix: 'Use signed URL', fix_failed_count: 3, fix_worked_count: 1, tags: ['storage'] });
    await lesson(sermon, { title: 'Emails land in spam', fix: 'Add SPF and DKIM records for the sending domain', occurred_at: daysAgo(3), fix_worked_count: 2, tags: ['email', 'resend'] });
    await lesson(portal, { title: 'Contact form', fix: 'Send with Resend', tags: ['resend'] });
    await lesson(portal, { title: 'Old Vite tip', fix: 'Use port 3000', last_seen_at: daysAgo(200), occurred_at: daysAgo(200) });

    const alerts = await withUser(db, u, (tx) => findAlerts(tx, NOW));
    const kinds = alerts.map((a) => `${a.kind}:${a.title}`);
    expect(kinds).toContain('recurring_error:Recurring error: Webhook timeout');
    expect(kinds).toContain('failing_fix:Fix not holding: Image upload fails');
    expect(kinds).toContain('sibling_fix:Fix not yet applied: Emails land in spam');
    expect(kinds).toContain('outdated_note:Possibly outdated: Old Vite tip');
    const sib = alerts.find((a) => a.kind === 'sibling_fix')!;
    expect(sib.body).toMatch(/You fixed this in Sermon App\. Client Portal uses the same setup \(resend\)/);
  });

  it('does not suggest a sibling fix the other project already has', async () => {
    const a = await project('A');
    const b = await project('B');
    await lesson(a, { title: 'Stripe webhook signature fails', fix: 'raw body', occurred_at: daysAgo(1), tags: ['stripe'] });
    await lesson(b, { title: 'Stripe webhook signature fails', fix: 'raw body', occurred_at: daysAgo(1), tags: ['stripe'] });
    const alerts = await withUser(db, u, (tx) => findAlerts(tx, NOW));
    expect(alerts.filter((x) => x.kind === 'sibling_fix')).toHaveLength(0);
  });

  it('warns when a tool rarely checks memory', async () => {
    await db.query(`insert into api_keys (user_id, label, key_prefix, key_hash) values ($1, 'Lovable', 'dfx_', 'x')`, [u]);
    for (const h of [100, 70, 40]) {
      await db.query(`insert into check_events (user_id, tool, mcp_tool, created_at) values ($1, 'lovable', 'save_lesson', $2)`, [u, new Date(NOW.getTime() - h * 3600_000)]);
    }
    const alerts = await withUser(db, u, (tx) => findAlerts(tx, NOW));
    expect(alerts.find((a) => a.kind === 'low_check_rate')?.title).toBe('Lovable rarely checks memory');
  });

  it('stores each alert once, ranks by cost, and keeps dismissed alerts dismissed', async () => {
    const p = await project('P');
    await lesson(p, { title: 'Recurring', fix: 'f', times_seen: 5, last_seen_at: daysAgo(1) });
    await lesson(p, { title: 'Failing', fix: 'f', fix_failed_count: 2 });
    expect(await withUser(db, u, (tx) => refreshAlerts(tx, u, NOW))).toBe(2);
    expect(await withUser(db, u, (tx) => refreshAlerts(tx, u, NOW))).toBe(0);
    const open = await withUser(db, u, (tx) => openAlerts(tx));
    expect(open.map((a) => a.kind)).toEqual(['failing_fix', 'recurring_error']);

    const app = createApp({ db, verifyToken: async () => ({ id: u, email: 'dave@example.com' }) });
    const auth = { Authorization: 'Bearer t' };
    const list = await request(app).get('/api/alerts').set(auth);
    expect(list.body.alerts).toHaveLength(2);
    await request(app).post(`/api/alerts/${list.body.alerts[0].id}/dismiss`).set(auth);
    await withUser(db, u, (tx) => refreshAlerts(tx, u, NOW));
    expect((await request(app).get('/api/alerts').set(auth)).body.alerts).toHaveLength(1);
  });

  it('runs for every user from the scheduled job endpoint', async () => {
    const p = await project('P');
    await lesson(p, { title: 'Recurring', fix: 'f', times_seen: 5, last_seen_at: new Date() });
    process.env.CRON_SECRET = 'cron-secret-123';
    const app = createApp({ db });
    expect((await request(app).post('/internal/cron?task=alerts')).status).toBe(401);
    const r = await request(app).post('/internal/cron?task=alerts').set('Authorization', 'Bearer cron-secret-123');
    expect(r.body).toEqual({ users: 1, added: 1, chat_sent: 0, embedded: 0, demo_reset: false, events_pruned: 0 });
    expect(await runAlertsForAll(db)).toEqual({ users: 1, added: 0, chat_sent: 0 });
  });
});

describe('weekly digest', () => {
  it('computes the week start (Monday)', () => {
    expect(weekStart(new Date('2026-12-09T10:00:00Z'))).toBe('2026-12-07');
    expect(weekStart(new Date('2026-12-07T00:00:00Z'))).toBe('2026-12-07');
    expect(weekStart(new Date('2026-12-06T23:00:00Z'))).toBe('2026-11-30');
  });

  it('builds a digest with stats, alerts and new lessons, escaping lesson text', async () => {
    const p = await project('Recipes');
    await lesson(p, { title: '<script>alert(1)</script> CORS', fix: 'f', times_seen: 3, last_seen_at: daysAgo(1), created_at: daysAgo(1) });
    await db.query(`insert into check_events (user_id, tool, mcp_tool, result_count, created_at) values ($1, 'replit', 'find_similar_error', 2, $2)`, [u, daysAgo(1)]);
    const d = await withUser(db, u, async (tx) => {
      await refreshAlerts(tx, u, NOW);
      return buildDigest(tx, NOW);
    });
    expect(d.subject).toBe('StackMinder stopped 1 repeat bug this week');
    expect(d.html).toContain('&lt;script&gt;');
    expect(d.html).not.toContain('<script>alert');
    expect(d.html).toContain('Worth a look');
    expect(d.text).toMatch(/Repeat bugs stopped: 1 \(1 answered from memory, 0 live errors matched/);
  });

  it('sends once per week per user and keeps an outbox without an email provider', async () => {
    const p = await project('Recipes');
    await lesson(p, { title: 'A lesson', fix: 'f', created_at: daysAgo(1) });
    const send = vi.fn(async () => 'msg_1');
    expect(await sendWeeklyDigests(db, NOW, send)).toEqual({ week: '2026-12-07', built: 1, sent: 1 });
    expect(await sendWeeklyDigests(db, NOW, send)).toEqual({ week: '2026-12-07', built: 0, sent: 0 });
    expect(send).toHaveBeenCalledTimes(1);
    expect((send.mock.calls[0] as unknown as [{ to: string }])[0].to).toBe('dave@example.com');

    await db.query(`delete from digests`);
    expect(await sendWeeklyDigests(db, NOW, null)).toMatchObject({ built: 1, sent: 0 });
    const r = await db.query(`select sent_at from digests where user_id = $1`, [u]);
    expect(r.rows[0].sent_at).toBeNull();
  });

  it('respects the opt-out', async () => {
    const p = await project('Recipes');
    await lesson(p, { title: 'A lesson', fix: 'f', created_at: daysAgo(1) });
    await db.query(`update profiles set digest_opt_in = false where id = $1`, [u]);
    expect(await sendWeeklyDigests(db, NOW, async () => 'x')).toMatchObject({ built: 0 });
  });

  it('lists each repeat bug it stopped, where, and the time saved', async () => {
    const p = await project('Shop');
    await db.query(
      `insert into check_events (user_id, project_id, tool, mcp_tool, result_count, query, created_at) values
        ($1, $2, 'chrome-extension', 'find_similar_error', 1, 'new row violates row-level security policy for table "orders"', $3),
        ($1, null, 'claude-code', 'find_similar_error', 2, 'StripeSignatureVerificationError: No signatures found', $3),
        ($1, null, 'replit', 'find_similar_error', 1, 'old one', $4)`,
      [u, p, daysAgo(1), daysAgo(9)],
    );
    await lesson(p, { title: 'From the preview', fix: 'f', source: 'browser', created_at: daysAgo(2) });
    await lesson(p, { title: 'Wizard sample', fix: 'f', source: 'sample', created_at: daysAgo(2) });
    const d = await withUser(db, u, (tx) => buildDigest(tx, NOW));
    expect(d.subject).toBe('StackMinder stopped 2 repeat bugs this week');
    expect(d.stats).toMatchObject({ stopped: 2, stopped_total: 3, preview_saves: 1, saved: 1, hours_saved: 1 });
    expect(d.html).toContain('2 repeat bugs stopped');
    expect(d.html).toContain('About 1 hour of debugging saved this week. 3 since you started.');
    expect(d.html).toContain('new row violates row-level security policy for table &quot;orders&quot;');
    expect(d.html).toContain('Chrome extension · Shop');
    expect(d.html).toContain('Claude Code · fixed from memory');
    expect(d.html).not.toContain('old one');
    expect(d.html).toContain('The Chrome extension saved <b>1 new fix</b>');
    expect(d.html).not.toContain('Wizard sample');
    expect(d.text).toContain('About 1 hour of debugging saved.');
    expect(fmtHours(0.5)).toBe('30 minutes');
    expect(fmtHours(2.5)).toBe('2.5 hours');
  });

  it('new accounts with nothing yet get one next step; quiet older accounts get nothing', async () => {
    const send = vi.fn(async () => 'msg_1');
    const r = await sendWeeklyDigests(db, NOW, send);
    expect(r).toMatchObject({ built: 1, sent: 1 });
    const msg = (send.mock.calls[0] as unknown as [{ subject: string; html: string }])[0];
    expect(msg.subject).toBe('StackMinder: one step to your first save');
    expect(msg.html).toContain('Connect the AI tool you build with');
    // Three weeks later, still nothing: no email.
    await db.query(`update profiles set created_at = $2 where id = $1`, [u, daysAgo(30)]);
    await db.query(`delete from digests`);
    expect(await sendWeeklyDigests(db, NOW, send)).toMatchObject({ built: 0, sent: 0 });
  });

  it('sends a test to the person on request, or says why it cannot', async () => {
    const send = vi.fn(async () => 'msg_t');
    expect(await sendTestDigest(db, u, send)).toMatchObject({ sent: true, to: 'dave@example.com' });
    expect((send.mock.calls[0] as unknown as [{ subject: string }])[0].subject).toMatch(/^\[Test\] StackMinder/);
    expect(await sendTestDigest(db, u, null)).toMatchObject({ sent: false, reason: expect.stringMatching(/RESEND_API_KEY/) });
    const app = createApp({ db, verifyToken: async () => ({ id: u, email: 'dave@example.com' }) });
    const preview = (await request(app).get('/api/digest/preview').set('Authorization', 'Bearer t').expect(200)).body;
    expect(preview.subject).toBe('StackMinder: one step to your first save');
  });

  it('calls Resend in the documented shape', async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ id: 're_123' }), { status: 200 }));
    const id = await resendSender('re_key', fetchImpl as unknown as typeof fetch)({ to: 'a@b.c', subject: 's', html: '<p>h</p>', text: 't' });
    expect(id).toBe('re_123');
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://api.resend.com/emails');
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer re_key');
    expect(JSON.parse(String(init.body))).toMatchObject({ to: ['a@b.c'], subject: 's' });
  });
});
