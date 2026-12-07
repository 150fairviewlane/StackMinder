-- StackMinder semantic search (optional). Needs the pgvector extension, which
-- Supabase includes. Applied automatically after schema.sql when pgvector is
-- available; safe to run more than once.
--
-- Embeddings live in their own table so the lessons table never depends on
-- pgvector, and the embedding model can change without touching lessons.

create extension if not exists vector with schema extensions;

create table if not exists public.lesson_embeddings (
  lesson_id uuid primary key references public.lessons (id) on delete cascade,
  user_id uuid not null references auth.users (id) on delete cascade,
  model text not null,
  content_hash text not null,
  embedding extensions.vector(512) not null,
  created_at timestamptz not null default now()
);

create index if not exists lesson_embeddings_hnsw
  on public.lesson_embeddings using hnsw (embedding extensions.vector_cosine_ops);
create index if not exists lesson_embeddings_user on public.lesson_embeddings (user_id);

alter table public.lesson_embeddings enable row level security;
drop policy if exists can_see_lesson on public.lesson_embeddings;
-- Visible exactly when the lesson itself is visible (lessons' own policies apply).
create policy can_see_lesson on public.lesson_embeddings for select to authenticated
  using (exists (select 1 from public.lessons l where l.id = lesson_id));
revoke all on public.lesson_embeddings from anon, authenticated;
grant select on public.lesson_embeddings to authenticated;

-- Lessons closest in meaning to a query embedding, with the same boosts as
-- full-text search (same project, fixes that held, demotion of failing or
-- outdated fixes). Runs with the caller's rights, so row-level security applies.
create or replace function public.search_lessons_semantic(
  p_embedding extensions.vector,
  p_project_id uuid default null,
  p_limit int default 5,
  p_min_similarity real default 0.5
)
returns table (
  id uuid,
  project_id uuid,
  title text,
  problem text,
  error_signature text,
  fix text,
  tags text[],
  tool text,
  source text,
  occurred_at timestamptz,
  fix_worked_count int,
  fix_failed_count int,
  similarity real,
  score real
)
language sql stable security invoker set search_path = public, extensions as $$
  with nearest as (
    select e.lesson_id, (1 - (e.embedding <=> p_embedding))::real as sim
      from public.lesson_embeddings e
     order by e.embedding <=> p_embedding
     limit 50
  )
  select l.id, l.project_id, l.title, l.problem, l.error_signature, l.fix, l.tags, l.tool, l.source,
         l.occurred_at, l.fix_worked_count, l.fix_failed_count, n.sim,
         (n.sim
          * (case when p_project_id is not null and l.project_id = p_project_id then 1.1 else 1.0 end)
          * (1.0 + least(l.fix_worked_count, 5) * 0.05)
          * (case when l.fix_failed_count > l.fix_worked_count then 0.7 else 1.0 end)
          * (case when l.status = 'outdated' then 0.6 else 1.0 end))::real
    from nearest n
    join public.lessons l on l.id = n.lesson_id
   where l.status <> 'archived' and n.sim >= p_min_similarity
   order by 14 desc
   limit greatest(1, least(coalesce(p_limit, 5), 25))
$$;
