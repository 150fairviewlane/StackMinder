import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { closeTestDb, createUser, resetDb, testDb } from './helpers/db.js';
import { fakeEmbedder } from './helpers/fake-embedder.js';
import { embedPendingLessons, setSemantic, vectorTableExists, voyageEmbedder } from '../src/search/semantic.js';
import { withUser } from '../src/db.js';
import { findSimilar, saveLesson, fuseResults } from '../src/core/memory.js';

const db = testDb();
let u: string;

async function lesson(user: string, title: string, fix: string, error?: string) {
  return withUser(db, user, async (tx) => (await saveLesson(tx, user, { title, fix, errorMessage: error ?? null })).lesson);
}

describe('semantic search (pgvector)', () => {
  beforeEach(async () => {
    await resetDb();
    u = await createUser('sem@example.com', 'builder');
  });
  afterEach(() => setSemantic(null));
  afterAll(closeTestDb);

  it('installs the embeddings table when pgvector is available', async () => {
    expect(await vectorTableExists(db)).toBe(true);
  });

  it('finds a lesson by meaning when the words are different', async () => {
    await lesson(u, 'Blank screen after deploy', 'Set the base path in vite.config to "/" and redeploy.');
    await lesson(u, 'Stripe webhook signature fails', 'Use the raw body.');
    const query = 'white page after publishing';

    const before = await withUser(db, u, (tx) => findSimilar(tx, query));
    expect(before).toHaveLength(0); // full-text search alone cannot see it

    const e = fakeEmbedder();
    setSemantic(e);
    expect(await embedPendingLessons(db)).toBe(2);
    const after = await withUser(db, u, (tx) => findSimilar(tx, query));
    expect(after[0]?.title).toBe('Blank screen after deploy');
    expect(after[0]?.matched_by).toBe('meaning');
    expect(after.some((l) => l.title.startsWith('Stripe'))).toBe(false); // unrelated stays out
  });

  it('ranks a lesson found both ways first', async () => {
    await lesson(u, 'Login broken after deploy', 'Add the published URL to Supabase redirect URLs.');
    await lesson(u, 'Sign in fails on live site', 'Same: redirect URLs.');
    setSemantic(fakeEmbedder());
    await embedPendingLessons(db);
    const r = await withUser(db, u, (tx) => findSimilar(tx, 'login broken after deploy'));
    expect(r[0]?.title).toBe('Login broken after deploy');
    expect(r[0]?.matched_by).toBe('both');
    expect(r.map((l) => l.title)).toContain('Sign in fails on live site');
  });

  it('only re-embeds lessons whose text changed', async () => {
    const a = await lesson(u, 'Blank screen after deploy', 'Fix base path.');
    await lesson(u, 'Another one', 'Something.');
    const e = fakeEmbedder();
    setSemantic(e);
    await embedPendingLessons(db);
    expect(e.texts).toBe(2);
    await embedPendingLessons(db);
    expect(e.texts).toBe(2); // nothing new
    await db.query('update lessons set times_seen = times_seen + 1 where id = $1', [a.id]);
    await embedPendingLessons(db);
    expect(e.texts).toBe(2); // counter change only: no new embedding
    await db.query(`update lessons set fix = 'Set base: "/" in vite.config.ts' where id = $1`, [a.id]);
    await embedPendingLessons(db);
    expect(e.texts).toBe(3); // just the edited lesson
  });

  it("never returns another user's lessons", async () => {
    const other = await createUser('other@example.com', 'builder');
    await lesson(other, 'Blank screen after deploy', 'Secret fix of another user.');
    setSemantic(fakeEmbedder());
    await embedPendingLessons(db);
    const r = await withUser(db, u, (tx) => findSimilar(tx, 'white page after publishing'));
    expect(r).toHaveLength(0);
    const seen = await withUser(db, u, (tx) => tx.query('select count(*)::int as n from lesson_embeddings'));
    expect(seen.rows[0].n).toBe(0);
  });

  it('falls back to full-text search if the embedding service fails', async () => {
    await lesson(u, 'Stripe webhook signature fails', 'Use the raw body.', 'StripeSignatureVerificationError: No signatures found');
    setSemantic(fakeEmbedder({ fail: true }));
    const r = await withUser(db, u, (tx) => findSimilar(tx, 'StripeSignatureVerificationError: No signatures found'));
    expect(r[0]?.title).toBe('Stripe webhook signature fails');
  });

  it('fuses rankings: found by both beats found by one', () => {
    const L = (id: string) => ({ id, title: id }) as never;
    const out = fuseResults([L('a'), L('b')], [{ ...(L('b') as object), similarity: 0.9 } as never, { ...(L('c') as object), similarity: 0.8 } as never], 3);
    expect(out.map((l) => l.id)).toEqual(['b', 'a', 'c']);
  });

  it('calls Voyage with the documented request shape', async () => {
    let sent: { url: string; body: Record<string, unknown>; auth: string } | null = null;
    const fake = (async (url: string, init: RequestInit) => {
      sent = { url, body: JSON.parse(String(init.body)), auth: (init.headers as Record<string, string>).Authorization };
      return new Response(JSON.stringify({ data: [{ index: 1, embedding: [2] }, { index: 0, embedding: [1] }] }), { status: 200 });
    }) as unknown as typeof fetch;
    const out = await voyageEmbedder('vk-test', 'voyage-4-lite', fake).embed(['a', 'b'], 'document');
    expect(out).toEqual([[1], [2]]); // put back in input order
    expect(sent!.url).toBe('https://api.voyageai.com/v1/embeddings');
    expect(sent!.auth).toBe('Bearer vk-test');
    expect(sent!.body).toMatchObject({ input: ['a', 'b'], model: 'voyage-4-lite', input_type: 'document', output_dimension: 512 });
  });
});
