// The built-in library of common fixes: loading it into the database,
// searching it, and copying an entry into a user's own memory once it has
// worked for them.

import type { Db, Tx } from '../db.js';
import { normalizeError } from '../core/normalize.js';
import { saveLesson, type Lesson } from '../core/memory.js';
import { LIBRARY } from './fixes.js';

export interface LibraryHit {
  id: string;
  title: string;
  problem: string;
  fix: string;
  tags: string[];
  score: number;
}

/** Library ids are shown to agents as "lib:<id>" so they never look like a lesson id. */
export const LIB_PREFIX = 'lib:';

/** Write the library into the database (insert new entries, refresh changed ones, drop removed ones). */
export async function seedLibrary(db: Db | Tx): Promise<number> {
  const ids = LIBRARY.map((f) => f.id);
  await db.query(
    `insert into public.library_fixes (id, title, error_text, error_signature, problem, fix, tags)
     select t.id, t.title, t.error_text, t.sig, replace(t.tags_csv, ',', ' '), t.fix, string_to_array(t.tags_csv, ',')
       from unnest($1::text[], $2::text[], $3::text[], $4::text[], $5::text[], $6::text[]) as t(id, title, error_text, sig, fix, tags_csv)
     on conflict (id) do update set title = excluded.title, error_text = excluded.error_text, error_signature = excluded.error_signature,
       problem = excluded.problem, fix = excluded.fix, tags = excluded.tags, updated_at = now()
     where (library_fixes.title, library_fixes.error_text, library_fixes.fix, library_fixes.tags)
       is distinct from (excluded.title, excluded.error_text, excluded.fix, excluded.tags)`,
    [
      ids,
      LIBRARY.map((f) => f.title),
      LIBRARY.map((f) => f.error),
      LIBRARY.map((f) => normalizeError(f.error)),
      LIBRARY.map((f) => f.fix),
      LIBRARY.map((f) => f.tags.join(',')),
    ],
  );
  await db.query(`delete from public.library_fixes where not (id = any($1::text[]))`, [ids]);
  return LIBRARY.length;
}

/** Search the library. Weak matches are dropped inside search_library (see schema.sql). */
export async function searchLibrary(tx: Tx, query: string, limit = 2, minScore = 0): Promise<LibraryHit[]> {
  const r = await tx.query(`select * from search_library($1, $2, $3)`, [query.slice(0, 2000), normalizeError(query) || null, limit]);
  return (r.rows as LibraryHit[]).filter((h) => h.score >= minScore);
}

export function isLibraryId(id: string): boolean {
  return id.startsWith(LIB_PREFIX);
}

/**
 * A library fix worked for this user: copy it into their own memory (once),
 * so it ranks with their lessons from now on. Returns the lesson.
 */
export async function adoptLibraryFix(
  tx: Tx,
  userId: string,
  libId: string,
  opts: { projectId?: string | null; tool?: string | null; errorMessage?: string | null } = {},
): Promise<Lesson | null> {
  const id = libId.startsWith(LIB_PREFIX) ? libId.slice(LIB_PREFIX.length) : libId;
  const f = (await tx.query(`select id, title, error_text, fix, tags from library_fixes where id = $1`, [id])).rows[0];
  if (!f) return null;
  const res = await saveLesson(tx, userId, {
    projectId: opts.projectId ?? null,
    title: f.title,
    problem: '',
    errorMessage: opts.errorMessage || f.error_text,
    fix: f.fix,
    tags: f.tags,
    tool: opts.tool ?? null,
    source: 'library',
    sourceRef: `library:${f.id}${opts.projectId ? `:${opts.projectId}` : ''}`,
    extractedBy: 'manual',
  });
  return res.lesson;
}
