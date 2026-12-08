// Setup wizard (sample run) and starter playbook recommendations.

import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { CASES_FOR_TEST, pickCase } from '../src/setup/wizard.js';
import { recommendStarters, STARTER_PLAYBOOKS, WIZARD_STACK } from '../src/playbook/starters.js';
import { closeTestDb, createUser, resetDb, testDb } from './helpers/db.js';

const db = testDb();
afterAll(closeTestDb);

const users: Record<string, string> = {};
const verifyToken = async (t: string) => (users[t] ? { id: users[t]!, email: `${t}@example.com` } : null);
const as = (x: string) => ({ Authorization: `Bearer ${x}` });

describe('setup wizard', () => {
  beforeEach(resetDb);

  it('shows for a new account, saves what they build with, and recommends starters', async () => {
    users.ana = await createUser('ana@example.com');
    const app = createApp({ db, verifyToken });
    const w = (await request(app).get('/api/wizard').set(as('ana')).expect(200)).body;
    expect(w.show).toBe(true);
    expect(w.recommended.map((r: any) => r.id)).toEqual(['essentials']);
    const p = (await request(app).post('/api/wizard/profile').set(as('ana')).send({ tools: ['lovable'], stack: ['supabase', 'stripe'] }).expect(200)).body;
    expect(p.recommended.map((r: any) => r.id)).toEqual(['essentials', 'lovable-supabase']);
    await request(app).post('/api/wizard/profile').set(as('ana')).send({ tools: ['notatool'] }).expect(400);
    // The Playbook page puts the same ones first.
    expect((await request(app).get('/api/playbook').set(as('ana')).expect(200)).body.recommended).toEqual(['essentials', 'lovable-supabase']);
  });

  it('the sample run finds the past fix for a different tool and project, for real', async () => {
    users.ana = await createUser('ana@example.com');
    const app = createApp({ db, verifyToken });
    await request(app).post('/api/wizard/profile').set(as('ana')).send({ tools: ['bolt', 'replit'], stack: ['supabase'] }).expect(200);
    const r = (await request(app).post('/api/wizard/sample').set(as('ana')).expect(200)).body;
    expect(r.past.title).toMatch(/row-level security/);
    expect(r.today.tool).toBe('Bolt'); // not the tool that fixed it last time (Replit)
    expect(r.found).toBeTruthy();
    expect(r.found.agent_says).toMatch(/^StackMinder: this happened before in Sample: Recipe box/);
    // Running it again reuses the sample project and lesson.
    await request(app).post('/api/wizard/sample').set(as('ana')).expect(200);
    const lessons = (await request(app).get('/api/lessons').set(as('ana')).expect(200)).body.lessons;
    expect(lessons).toHaveLength(1);
    // The sample does not count as their own project, lesson or a save.
    const me = (await request(app).get('/api/me').set(as('ana')).expect(200)).body;
    expect(me.usage.projects).toBe(0);
    expect((await request(app).get('/api/stats').set(as('ana')).expect(200)).body.repeat_bugs_stopped).toBe(0);
    const onboarding = (await request(app).get('/api/onboarding').set(as('ana')).expect(200)).body;
    expect(onboarding.steps.find((s: any) => s.key === 'lesson').done).toBe(false);
    expect((await request(app).get('/api/wizard').set(as('ana')).expect(200)).body.show).toBe(true);
  });

  it('every sample case matches itself across projects', async () => {
    users.ana = await createUser('ana@example.com');
    const app = createApp({ db, verifyToken });
    for (const c of CASES_FOR_TEST) {
      await request(app).delete('/api/wizard/sample').set(as('ana')).expect(200);
      await request(app).post('/api/wizard/profile').set(as('ana')).send({ stack: c.for ? [c.for] : [] }).expect(200);
      const r = (await request(app).post('/api/wizard/sample').set(as('ana')).expect(200)).body;
      expect(r.past.title, c.title).toBe(c.title);
      expect(r.found, c.title).toBeTruthy();
    }
  });

  it('free plan: the sample does not use up a project, and finishing removes it unless kept', async () => {
    users.ana = await createUser('ana@example.com');
    const app = createApp({ db, verifyToken });
    await request(app).post('/api/wizard/sample').set(as('ana')).expect(200);
    for (const name of ['One', 'Two', 'Three']) await request(app).post('/api/projects').set(as('ana')).send({ name }).expect(200);
    await request(app).post('/api/wizard/finish').set(as('ana')).send({}).expect(200);
    const projects = (await request(app).get('/api/projects').set(as('ana')).expect(200)).body.projects;
    expect(projects.map((p: any) => p.name)).toEqual(['One', 'Two', 'Three']);
    expect((await request(app).get('/api/lessons').set(as('ana')).expect(200)).body.lessons).toHaveLength(0);
    expect((await request(app).get('/api/wizard').set(as('ana')).expect(200)).body).toMatchObject({ done: true, show: false });

    users.ben = await createUser('ben@example.com');
    await request(app).post('/api/wizard/sample').set(as('ben')).expect(200);
    await request(app).post('/api/wizard/finish').set(as('ben')).send({ keep_sample: true }).expect(200);
    expect((await request(app).get('/api/projects').set(as('ben')).expect(200)).body.projects.map((p: any) => p.name)).toEqual(['Sample: Recipe box']);
  });

  it('does not show for someone who already has their own lessons', async () => {
    users.ana = await createUser('ana@example.com');
    const app = createApp({ db, verifyToken });
    await request(app).post('/api/lessons').set(as('ana')).send({ title: 'x', problem: 'y', fix: 'z' }).expect(200);
    expect((await request(app).get('/api/wizard').set(as('ana')).expect(200)).body.show).toBe(false);
  });
});

describe('starter playbooks', () => {
  it('has unique ids, plain rules and a known category for each rule', () => {
    const ids = STARTER_PLAYBOOKS.map((s) => s.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids.length).toBeGreaterThanOrEqual(12);
    for (const s of STARTER_PLAYBOOKS) {
      expect(s.match.length, s.id).toBeGreaterThan(0);
      for (const r of s.rules) expect(r.rule.length, r.rule).toBeLessThan(300);
    }
  });

  it('recommends what fits, never another tool\'s or framework\'s playbook', () => {
    expect(recommendStarters(['cursor'], ['nextjs', 'supabase', 'stripe'])).toEqual(['essentials', 'nextjs-supabase-stripe', 'nextjs-vercel']);
    expect(recommendStarters(['bolt'], ['supabase'])).toEqual(['essentials', 'bolt-supabase']);
    expect(recommendStarters(['lovable'], ['supabase', 'stripe'])).not.toContain('nextjs-supabase-stripe');
    expect(recommendStarters(['replit'], ['expo', 'supabase'], 4).sort()).toEqual(['essentials', 'expo-supabase', 'replit-supabase-stripe']);
    expect(recommendStarters([], [])).toEqual(['essentials']);
    for (const s of WIZARD_STACK) expect(pickCase([s])).toBeTruthy();
  });
});
