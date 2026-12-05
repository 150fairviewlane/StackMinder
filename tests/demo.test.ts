import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { closeTestDb, createUser, resetDb, testDb } from './helpers/db.js';
import { seedDemo, ensureDemoAccount } from '../src/demo/seed.js';
import { createApp } from '../src/app.js';
import { DEMO_USER_ID } from '../src/api/auth.js';
import { withUser } from '../src/db.js';
import { findSimilar } from '../src/core/memory.js';

describe('demo data', () => {
  beforeEach(resetDb);
  afterAll(closeTestDb);

  it('creates a full demo account and can be run again without duplicates', async () => {
    const first = await seedDemo(testDb());
    expect(first.projects).toBe(3);
    expect(first.lessons).toBe(13);
    expect(first.alerts).toBeGreaterThanOrEqual(4);
    const second = await seedDemo(testDb());
    expect(second).toEqual(first);
    const n = await testDb().query('select count(*)::int as n from lessons where user_id = $1', [DEMO_USER_ID]);
    expect(n.rows[0].n).toBe(13);
  });

  it('never touches other users', async () => {
    const other = await createUser('real@example.com');
    await testDb().query(`insert into projects (user_id, name) values ($1, 'Mine')`, [other]);
    await seedDemo(testDb());
    await seedDemo(testDb());
    const r = await testDb().query('select count(*)::int as n from projects where user_id = $1', [other]);
    expect(r.rows[0].n).toBe(1);
  });

  it('shows every alert kind and a green, amber and red tool on the Overview', async () => {
    await seedDemo(testDb());
    const app = createApp({ db: testDb(), demoMode: true });
    const alerts = await request(app).get('/api/alerts').set('Authorization', 'Bearer demo').expect(200);
    const kinds = new Set((alerts.body.alerts ?? alerts.body).map((a: { kind: string }) => a.kind));
    for (const k of ['recurring_error', 'failing_fix', 'sibling_fix', 'outdated_note', 'low_check_rate']) expect(kinds).toContain(k);

    const rates = await request(app).get('/api/check-rate').set('Authorization', 'Bearer demo').expect(200);
    const health = Object.fromEntries((rates.body.tools ?? rates.body).map((t: { tool: string; health: string }) => [t.tool, t.health]));
    expect(health).toMatchObject({ replit: 'healthy', claude: 'needs_attention', lovable: 'poor' });
  });

  it('demo memories are searchable like real ones', async () => {
    await seedDemo(testDb());
    const hits = await withUser(testDb(), DEMO_USER_ID, (tx) =>
      findSimilar(tx, 'new row violates row-level security policy for table "invoices"'),
    );
    expect(hits[0]?.title).toMatch(/row-level security/i);
  });

  it('ensureDemoAccount only seeds once', async () => {
    expect(await ensureDemoAccount(testDb())).toBe(true);
    expect(await ensureDemoAccount(testDb())).toBe(false);
  });
});
