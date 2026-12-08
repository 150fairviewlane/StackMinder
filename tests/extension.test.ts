// Chrome extension: the server endpoints (/ext/*, /api/extension) and the
// extension's own logic (extension/lib/core.js), which has no browser APIs.

import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { withUser } from '../src/db.js';
import { saveLesson } from '../src/core/memory.js';
import { trimFix, fixPrompt } from '../src/extension/browser.js';
import { closeTestDb, createUser, resetDb, testDb } from './helpers/db.js';
import '../extension/lib/core.js';

const core = (globalThis as any).StackMinderCore;
const db = testDb();
afterAll(closeTestDb);

const users: Record<string, string> = {};
const verifyToken = async (t: string) => (users[t] ? { id: users[t]!, email: `${t}@example.com` } : null);
const as = (x: string) => ({ Authorization: `Bearer ${x}` });

const RLS = 'new row violates row-level security policy for table "todos"';

async function connected() {
  users.dana = await createUser('dana@example.com');
  const app = createApp({ db, verifyToken });
  const { key } = (await request(app).post('/api/extension/connect').set(as('dana')).expect(200)).body;
  return { app, key, userId: users.dana };
}

describe('extension endpoints', () => {
  beforeEach(resetDb);

  it('connects with one tap, without using up a tool slot, and only works on /ext', async () => {
    const { app, key } = await connected();
    expect(key).toMatch(/^smk_/);
    // Free plan: 2 tools. The extension key does not count.
    await request(app).post('/api/keys').set(as('dana')).send({ label: 'Replit' }).expect(200);
    await request(app).post('/api/keys').set(as('dana')).send({ label: 'Claude' }).expect(200);
    const keys = (await request(app).get('/api/keys').set(as('dana')).expect(200)).body.keys;
    expect(keys.map((k: any) => k.label)).toEqual(['Replit', 'Claude']);
    expect((await request(app).get('/api/me').set(as('dana')).expect(200)).body.usage.tools).toBe(2);

    expect((await request(app).get('/ext/me').set(as(key)).expect(200)).body.email).toBe('dana@example.com');
    // Not an MCP key.
    await request(app).post('/mcp').set(as(key)).set('Accept', 'application/json, text/event-stream').send({ jsonrpc: '2.0', id: 1, method: 'tools/list' }).expect(401);
    // Connecting again replaces the old key.
    const second = (await request(app).post('/api/extension/connect').set(as('dana')).expect(200)).body.key;
    await request(app).get('/ext/me').set(as(key)).expect(401);
    await request(app).get('/ext/me').set(as(second)).expect(200);
    // Disconnect.
    await request(app).delete('/api/extension').set(as('dana')).expect(200);
    await request(app).get('/ext/me').set(as(second)).expect(401);
  });

  it('refuses dashboard tokens and AI tool keys', async () => {
    const { app } = await connected();
    await request(app).post('/ext/lookup').set(as('dana')).send({ error: RLS }).expect(401);
    const tool = (await request(app).post('/api/keys').set(as('dana')).send({ label: 'Replit' }).expect(200)).body.key;
    await request(app).post('/ext/lookup').set(as(tool)).send({ error: RLS }).expect(401);
  });

  it('finds a fix from another project and counts it as a repeat bug stopped', async () => {
    const { app, key, userId } = await connected();
    await withUser(db, userId, (tx) =>
      saveLesson(tx, userId, { title: 'Todos insert blocked by RLS', errorMessage: RLS, fix: 'Added an insert policy: auth.uid() = user_id.', tool: 'replit' }),
    );
    const r = (await request(app).post('/ext/lookup').set(as(key)).send({ platform: 'lovable', project_name: 'Recipe box', error: `${RLS}\n    at insertTodo (src/lib/db.ts:12)` }).expect(200)).body;
    expect(r.matches[0]).toMatchObject({ title: 'Todos insert blocked by RLS', from: 'memory', strong: true });
    expect(r.headline).toMatch(/You fixed this before/);
    expect(r.fix_prompt).toContain('Added an insert policy');
    const stats = (await request(app).get('/api/stats').set(as('dana')).expect(200)).body;
    expect(stats.repeat_bugs_stopped).toBe(1);
  });

  it('falls back to the library, and an unknown error is not counted', async () => {
    const { app, key } = await connected();
    const lib = (await request(app).post('/ext/lookup').set(as(key)).send({ platform: 'bolt', error: RLS }).expect(200)).body;
    expect(lib.matches[0].from).toBe('library');
    expect(lib.matches[0].id).toMatch(/^lib:/);
    const none = (await request(app).post('/ext/lookup').set(as(key)).send({ platform: 'bolt', error: 'Zorblax frobnicator overheated in widget 42' }).expect(200)).body;
    expect(none.matches).toEqual([]);
    expect(none.fix_prompt).toBeNull();
    expect((await request(app).get('/api/stats').set(as('dana')).expect(200)).body.repeat_bugs_stopped).toBe(0);
  });

  it('saves a fix into a project named after the editor, without secrets, and merges repeats', async () => {
    const { app, key } = await connected();
    const body = {
      platform: 'lovable',
      project_name: 'Recipe box',
      error: RLS,
      prompt: 'Saving a todo fails, fix it. My key is sk_live_abc123def456ghi7',
      fix: 'Thought for 4 seconds\nI added a row-level security policy so signed-in users can insert their own todos.\nEdited\nRestore',
      automatic: true,
    };
    const first = (await request(app).post('/ext/fixes').set(as(key)).send(body).expect(200)).body;
    expect(first.created).toBe(true);
    expect(first.lesson.project_name).toBe('Recipe box');
    const again = (await request(app).post('/ext/fixes').set(as(key)).send(body).expect(200)).body;
    expect(again.created).toBe(false);
    const lessons = (await request(app).get('/api/lessons').set(as('dana')).expect(200)).body.lessons;
    expect(lessons).toHaveLength(1);
    expect(lessons[0]).toMatchObject({ source: 'browser', tool: 'lovable' });
    expect(lessons[0].fix).toBe('I added a row-level security policy so signed-in users can insert their own todos.');
    expect(JSON.stringify(lessons[0])).not.toContain('sk_live_abc123');
    expect((await request(app).get('/api/extension').set(as('dana')).expect(200)).body).toMatchObject({ connected: true, fixes_saved: 1 });
  });

  it('a library fix that worked joins your memory; a remembered fix gets a "worked"', async () => {
    const { app, key, userId } = await connected();
    const lib = (await request(app).post('/ext/lookup').set(as(key)).send({ platform: 'replit', error: RLS }).expect(200)).body.matches[0];
    await request(app).post('/ext/outcome').set(as(key)).send({ fix_id: lib.id, worked: true, platform: 'replit' }).expect(200);
    const lessons = (await request(app).get('/api/lessons').set(as('dana')).expect(200)).body.lessons;
    expect(lessons).toHaveLength(1);
    expect(lessons[0].source).toBe('library');
    await request(app).post('/ext/outcome').set(as(key)).send({ fix_id: lessons[0].id, worked: true, platform: 'replit' }).expect(200);
    const held = await db.query('select count(*)::int as n from fix_outcomes where user_id = $1 and worked', [userId]);
    expect(held.rows[0].n).toBe(1);
  });

  it('rejects bad input', async () => {
    const { app, key } = await connected();
    await request(app).post('/ext/fixes').set(as(key)).send({ error: RLS }).expect(400);
    await request(app).post('/ext/lookup').set(as(key)).send({ error: 'x' }).expect(400);
  });

  it('keeps the useful part of a chatty AI reply', () => {
    expect(trimFix('Thought for 3 seconds\nChanged the policy.\nCopy\nUndo')).toBe('Changed the policy.');
    expect(trimFix('Thought for 2 seconds. I fixed the card.\nEdited src/Card.tsx')).toBe('I fixed the card.\nEdited src/Card.tsx');
    expect(trimFix('x'.repeat(2000))).toHaveLength(1503);
    expect(fixPrompt({ title: 'T', fix: 'Do this', project_name: 'Shop', from: 'memory' }, 'Boom\nat x')).toContain('I fixed this before in Shop');
  });
});

describe('extension logic (core.js)', () => {
  it('knows editors and previews, and leaves published sites alone', () => {
    expect(core.editorPlatform('https://lovable.dev/projects/123')).toBe('lovable');
    expect(core.editorPlatform('https://bolt.new/~/sb1-abc')).toBe('bolt');
    expect(core.editorPlatform('https://replit.com/@dana/shop')).toBe('replit');
    expect(core.editorPlatform('https://example.com')).toBeNull();
    expect(core.previewPlatform('https://abc.lovableproject.com/')).toBe('lovable');
    expect(core.previewPlatform('https://id-preview--abc.lovable.app/')).toBe('lovable');
    expect(core.previewPlatform('https://my-shop.lovable.app/')).toBeNull();
    expect(core.previewPlatform('https://x--5173--y.local-credentialless.webcontainer-api.io/')).toBe('bolt');
    expect(core.previewPlatform('https://abc-00-xyz.picard.replit.dev/')).toBe('replit');
    expect(core.previewPlatform('https://shop.replit.app/')).toBeNull();
  });

  it('reads the project name from the page title', () => {
    expect(core.projectNameFromTitle('Recipe box - Lovable', 'lovable')).toBe('Recipe box');
    expect(core.projectNameFromTitle('Lovable', 'lovable')).toBeNull();
    expect(core.projectNameFromTitle('shop | Replit', 'replit')).toBe('shop');
  });

  it('filters noise', () => {
    expect(core.isWorthReporting('ResizeObserver loop completed with undelivered notifications.')).toBe(false);
    expect(core.isWorthReporting('Script error.')).toBe(false);
    expect(core.isWorthReporting(RLS)).toBe(true);
    expect(core.looksLikeError('Rendering <App/>')).toBe(false);
    expect(core.looksLikeError('TypeError: x is not a function')).toBe(true);
    expect(core.signature('Error at line 12 "foo"')).toBe(core.signature('Error at line 99 "bar"'));
  });

  it('finds the AI reply in the chat text', () => {
    const before = 'Hi\nEarlier chat';
    const after = 'Hi\nEarlier chat\nFix the insert error\nI added an insert policy for todos. Try saving again.';
    expect(core.replyFrom(core.addedText(before, after), 'Fix the insert error')).toBe('I added an insert policy for todos. Try saving again.');
  });

  it('auto-saves an error that kept coming back and then stopped after the AI changed the code', () => {
    const t = core.createTracker({ quietMs: 1000 });
    t.error(RLS, 0);
    t.error(RLS, 100);
    t.prompt('Fix the insert error', 200);
    t.reply('I added an insert policy for the todos table.', 300);
    t.update(400);
    expect(t.settle(1000)).toEqual([]); // not quiet for long enough yet
    const out = t.settle(1500);
    expect(out).toHaveLength(1);
    expect(out[0].decision).toBe('auto');
    expect(t.fixText()).toBe('I added an insert policy for the todos table.');
    expect(t.settle(5000)).toEqual([]); // only once
  });

  it('asks when a one-off error might just not have happened again', () => {
    const t = core.createTracker({ quietMs: 1000 });
    t.error('TypeError: cart.items is undefined', 0);
    t.prompt('Fix the cart crash', 100);
    t.update(200);
    expect(t.settle(1300)[0].decision).toBe('ask');
    expect(t.fixText()).toMatch(/Asked the AI: "Fix the cart crash"/);
  });

  it('does not save while the error keeps happening, or without a request to the AI', () => {
    const t = core.createTracker({ quietMs: 1000 });
    t.error(RLS, 0);
    t.update(50);
    expect(t.settle(5000)).toEqual([]); // nobody asked for a fix
    t.prompt('fix', 100);
    t.update(200);
    t.error(RLS, 300); // still broken after the change
    expect(t.settle(5000)).toEqual([]);
  });

  it('a cleared build-error overlay is a clear fix', () => {
    const t = core.createTracker({ quietMs: 60000 });
    t.error('[plugin:vite:react-babel] Unexpected token (12:4)', 0, 'overlay');
    t.prompt('fix the build', 100);
    t.overlayCleared(2000);
    expect(t.settle(4000)).toEqual([]);
    expect(t.settle(5100)[0].decision).toBe('auto');
  });
});
