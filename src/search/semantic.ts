// Semantic ("meaning") search, optional. When VOYAGE_API_KEY is set and the
// database has pgvector, each lesson gets an embedding, and searches combine
// full-text matches with lessons that mean the same thing in other words
// ("blank page after deploy" finds "white screen on the published site").
//
// Without a key, or if the embedding service fails, search falls back to
// full-text search alone. Nothing else depends on this module.

import crypto from 'node:crypto';
import { config } from '../config.js';
import { withService, type Db, type Tx } from '../db.js';

export const EMBEDDING_DIMENSIONS = 512;

export interface Embedder {
  model: string;
  /** Returns one vector of EMBEDDING_DIMENSIONS numbers per text. */
  embed(texts: string[], kind: 'query' | 'document'): Promise<number[][]>;
}

/** Voyage AI (Anthropic's recommended embeddings provider). Needs live check. */
export function voyageEmbedder(apiKey: string, model = config.embeddingModel, fetchImpl: typeof fetch = fetch): Embedder {
  return {
    model,
    async embed(texts, kind) {
      const res = await fetchImpl('https://api.voyageai.com/v1/embeddings', {
        method: 'POST',
        headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ input: texts, model, input_type: kind, output_dimension: EMBEDDING_DIMENSIONS }),
        signal: AbortSignal.timeout(kind === 'query' ? 4000 : 30_000),
      });
      const body = (await res.json().catch(() => ({}))) as { data?: { embedding: number[]; index: number }[]; detail?: string };
      if (!res.ok || !body.data) throw new Error(`Voyage embeddings error ${res.status}: ${body.detail ?? 'no data'}`);
      return body.data.sort((a, b) => a.index - b.index).map((d) => d.embedding);
    },
  };
}

// --- State: which embedder to use, and whether the database supports it ---

let current: { embedder: Embedder; ready: boolean } | null = null;

export function setSemantic(embedder: Embedder | null, ready = true) {
  current = embedder ? { embedder, ready } : null;
  queryCache.clear();
}

export function semanticEnabled(): boolean {
  return Boolean(current?.ready);
}

export async function vectorTableExists(db: Db | Tx): Promise<boolean> {
  return (await db.query(`select to_regclass('public.lesson_embeddings') is not null as ok`)).rows[0].ok;
}

/** At startup: turn semantic search on if there is a key and pgvector. */
export async function initSemantic(db: Db): Promise<boolean> {
  if (!config.voyageApiKey) return false;
  const ready = await vectorTableExists(db);
  setSemantic(voyageEmbedder(config.voyageApiKey), ready);
  if (!ready) console.warn('VOYAGE_API_KEY is set but the database has no pgvector table; using full-text search only.');
  return ready;
}

// --- Query embeddings (cached: agents often repeat the same error) ---

const queryCache = new Map<string, number[]>();

export async function embedQuery(text: string): Promise<number[] | null> {
  if (!current?.ready) return null;
  const key = text.trim().toLowerCase().slice(0, 2000);
  const hit = queryCache.get(key);
  if (hit) return hit;
  try {
    const [v] = await current.embedder.embed([key], 'query');
    if (!v || v.length !== EMBEDDING_DIMENSIONS) return null;
    if (queryCache.size > 2000) queryCache.clear();
    queryCache.set(key, v);
    return v;
  } catch (err) {
    console.warn('[semantic] query embedding failed, using full-text only:', (err as Error).message);
    return null;
  }
}

export const toVectorLiteral = (v: number[]) => `[${v.map((x) => (Number.isFinite(x) ? x : 0)).join(',')}]`;

// --- Lesson embeddings (background) ---

export function lessonText(l: { title: string; problem?: string | null; error_signature?: string | null; fix?: string | null; tags?: string[] | null }) {
  return [l.title, l.problem, l.error_signature, l.fix ? `Fix: ${l.fix}` : '', l.tags?.length ? `Tags: ${l.tags.join(', ')}` : '']
    .filter(Boolean)
    .join('\n')
    .slice(0, 4000);
}

const hash = (s: string) => crypto.createHash('sha256').update(s).digest('hex').slice(0, 32);

/**
 * Embed lessons that are new or changed since they were last embedded.
 * Runs with service rights across all users, in batches. Returns how many
 * lessons were embedded.
 */
export async function embedPendingLessons(db: Db, opts: { embedder?: Embedder; batch?: number; max?: number } = {}): Promise<number> {
  const embedder = opts.embedder ?? (current?.ready ? current.embedder : undefined);
  if (!embedder) return 0;
  const batch = opts.batch ?? 64;
  const max = opts.max ?? 2000;
  let done = 0;
  while (done < max) {
    const rows = (
      await db.query(
        `select l.id, l.user_id, l.title, l.problem, l.error_signature, l.fix, l.tags, e.content_hash, e.model
           from lessons l left join lesson_embeddings e on e.lesson_id = l.id
          where l.status <> 'archived'
            and (e.lesson_id is null or e.model <> $1 or e.created_at < l.updated_at)
          order by l.updated_at desc
          limit $2`,
        [embedder.model, batch],
      )
    ).rows;
    if (!rows.length) break;
    const texts = rows.map(lessonText);
    // Skip lessons whose text did not actually change (e.g. only a counter moved).
    const todo = rows.map((r, i) => ({ r, text: texts[i]!, h: hash(texts[i]!) })).filter((x) => x.r.content_hash !== x.h || x.r.model !== embedder.model);
    const vectors = todo.length ? await embedder.embed(todo.map((x) => x.text), 'document') : [];
    await withService(db, async (tx) => {
      for (const [i, x] of todo.entries()) {
        await tx.query(
          `insert into lesson_embeddings (lesson_id, user_id, model, content_hash, embedding) values ($1, $2, $3, $4, $5)
           on conflict (lesson_id) do update set model = excluded.model, content_hash = excluded.content_hash,
             embedding = excluded.embedding, created_at = now()`,
          [x.r.id, x.r.user_id, embedder.model, x.h, toVectorLiteral(vectors[i]!)],
        );
      }
      // Unchanged text: just mark as current.
      const same = rows.filter((r) => !todo.some((x) => x.r.id === r.id)).map((r) => r.id);
      if (same.length) await tx.query(`update lesson_embeddings set created_at = now() where lesson_id = any($1)`, [same]);
    });
    done += rows.length;
    if (rows.length < batch) break;
  }
  return done;
}

let pending: NodeJS.Timeout | null = null;
/** Ask for an embedding refresh soon (after a save), batching bursts together. */
export function scheduleEmbedding(db: Db, delayMs = 5000) {
  if (!current?.ready || pending) return;
  pending = setTimeout(() => {
    pending = null;
    embedPendingLessons(db).catch((err) => console.warn('[semantic] embedding failed:', (err as Error).message));
  }, delayMs);
  pending.unref?.();
}
