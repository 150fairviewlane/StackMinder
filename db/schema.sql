-- DejaFixed database schema (Supabase / Postgres 15+).
-- Safe to run more than once: it creates what is missing and refreshes
-- functions and security policies.
--
-- Privacy model: every row belongs to one user (user_id). Row-level security
-- makes sure a signed-in user can only ever see and change their own rows,
-- even if application code has a bug. The DejaFixed server runs each user's
-- request as the "authenticated" role with that user's id, so these rules
-- apply to the MCP server and the dashboard alike.

create extension if not exists pg_trgm with schema extensions;

-- ---------------------------------------------------------------------------
-- Tables
-- ---------------------------------------------------------------------------

create table if not exists public.schema_version (
  id int primary key default 1 check (id = 1),
  version int not null,
  applied_at timestamptz not null default now()
);

create table if not exists public.profiles (
  id uuid primary key references auth.users (id) on delete cascade,
  email text,
  display_name text,
  plan text not null default 'free'
    check (plan in ('free', 'builder', 'founding', 'pro', 'team')),
  digest_opt_in boolean not null default true,
  timezone text not null default 'America/New_York',
  created_at timestamptz not null default now()
);

-- Personal access keys that AI tools (Replit, Claude, ChatGPT...) use to talk
-- to the MCP server. Only a SHA-256 hash is stored; the key is shown once.
create table if not exists public.api_keys (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users (id) on delete cascade,
  label text not null,                 -- e.g. "Replit", "Claude"
  key_prefix text not null,            -- first characters, for display only
  key_hash text not null unique,
  created_at timestamptz not null default now(),
  last_used_at timestamptz,
  revoked_at timestamptz
);
create index if not exists api_keys_user_idx on public.api_keys (user_id);

create table if not exists public.projects (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users (id) on delete cascade,
  name text not null check (length(name) between 1 and 120),
  description text,
  github_repo text,                    -- "owner/name"
  lovable_project_id text,
  sentry_org text,
  sentry_project text,
  archived boolean not null default false,
  created_at timestamptz not null default now(),
  unique (user_id, name)
);
create index if not exists projects_user_idx on public.projects (user_id);

-- A lesson is one remembered problem and the fix that worked.
create table if not exists public.lessons (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users (id) on delete cascade,
  project_id uuid references public.projects (id) on delete set null,
  title text not null check (length(title) between 1 and 300),
  problem text not null default '',
  error_signature text not null default '',   -- normalized error text
  fix text not null default '',
  tags text[] not null default '{}',
  tool text,                                   -- which AI tool it came from
  source text not null default 'manual'
    check (source in ('manual', 'mcp', 'github', 'replit_memory', 'replit_md', 'lovable', 'sentry', 'demo')),
  source_ref text,                             -- commit sha, file path, issue id
  occurred_at timestamptz not null default now(),
  last_seen_at timestamptz not null default now(),
  times_seen int not null default 1,
  fix_worked_count int not null default 0,
  fix_failed_count int not null default 0,
  status text not null default 'active' check (status in ('active', 'outdated', 'archived')),
  extracted_by text not null default 'manual' check (extracted_by in ('manual', 'ai', 'rules')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  search tsvector generated always as (
    setweight(to_tsvector('english', coalesce(title, '')), 'A') ||
    setweight(to_tsvector('simple', coalesce(error_signature, '')), 'A') ||
    setweight(to_tsvector('english', coalesce(problem, '')), 'B') ||
    setweight(to_tsvector('english', coalesce(fix, '')), 'C')
  ) stored
);
create index if not exists lessons_user_idx on public.lessons (user_id, project_id);
create index if not exists lessons_search_idx on public.lessons using gin (search);
create index if not exists lessons_sig_trgm_idx on public.lessons using gin (error_signature extensions.gin_trgm_ops);
create unique index if not exists lessons_source_ref_uidx
  on public.lessons (user_id, source, source_ref) where source_ref is not null;

-- Standing rules ("always use pnpm", "never edit migrations by hand").
create table if not exists public.rules (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users (id) on delete cascade,
  project_id uuid references public.projects (id) on delete cascade,  -- null = all projects
  rule text not null check (length(rule) between 1 and 1000),
  reason text,
  tool text,
  created_at timestamptz not null default now()
);
create index if not exists rules_user_idx on public.rules (user_id, project_id);

-- Every time an AI tool checks or writes memory. Feeds the check-rate panel.
create table if not exists public.check_events (
  id bigint generated always as identity primary key,
  user_id uuid not null references auth.users (id) on delete cascade,
  project_id uuid references public.projects (id) on delete set null,
  tool text not null default 'unknown',        -- replit, claude, chatgpt, lovable, cursor...
  mcp_tool text not null,                      -- which DejaFixed tool was called
  moment text not null default 'other'
    check (moment in ('task_start', 'error', 'after_fix', 'other')),
  query text,
  result_count int not null default 0,
  created_at timestamptz not null default now()
);
create index if not exists check_events_user_idx on public.check_events (user_id, created_at desc);

-- Did a remembered fix actually hold?
create table if not exists public.fix_outcomes (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users (id) on delete cascade,
  lesson_id uuid not null references public.lessons (id) on delete cascade,
  project_id uuid references public.projects (id) on delete set null,
  worked boolean not null,
  notes text,
  tool text,
  created_at timestamptz not null default now()
);
create index if not exists fix_outcomes_lesson_idx on public.fix_outcomes (lesson_id);

-- History imports (GitHub, Lovable, Sentry).
create table if not exists public.import_runs (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users (id) on delete cascade,
  project_id uuid references public.projects (id) on delete cascade,
  source text not null check (source in ('github', 'lovable', 'sentry')),
  status text not null default 'running' check (status in ('running', 'done', 'failed')),
  items_seen int not null default 0,
  lessons_created int not null default 0,
  error text,
  started_at timestamptz not null default now(),
  finished_at timestamptz
);
create index if not exists import_runs_user_idx on public.import_runs (user_id, started_at desc);

-- Third-party tokens (GitHub, Lovable, Sentry). Encrypted by the app with
-- ENCRYPTION_KEY. Signed-in users cannot read this table at all; only the
-- server's own connection can.
create table if not exists public.integration_secrets (
  user_id uuid not null references auth.users (id) on delete cascade,
  provider text not null check (provider in ('github', 'lovable', 'sentry')),
  ciphertext text not null,
  updated_at timestamptz not null default now(),
  primary key (user_id, provider)
);

create table if not exists public.alerts (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users (id) on delete cascade,
  project_id uuid references public.projects (id) on delete cascade,
  kind text not null check (kind in ('recurring_error', 'sibling_fix', 'outdated_note', 'failing_fix', 'low_check_rate')),
  title text not null,
  body text not null default '',
  lesson_id uuid references public.lessons (id) on delete cascade,
  related_project_id uuid references public.projects (id) on delete cascade,
  dedupe_key text not null,
  status text not null default 'open' check (status in ('open', 'dismissed', 'done')),
  created_at timestamptz not null default now(),
  unique (user_id, dedupe_key)
);
create index if not exists alerts_user_idx on public.alerts (user_id, status);

-- Weekly digest emails (also acts as an outbox when no email provider is set).
create table if not exists public.digests (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users (id) on delete cascade,
  week_start date not null,
  subject text not null,
  html text not null,
  text_body text not null,
  sent_at timestamptz,
  provider_message_id text,
  created_at timestamptz not null default now(),
  unique (user_id, week_start)
);

-- Pull requests DejaFixed opened to push lessons into replit.md / AGENTS.md.
create table if not exists public.push_requests (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users (id) on delete cascade,
  project_id uuid not null references public.projects (id) on delete cascade,
  repo text not null,
  target_file text not null,
  branch text not null,
  pr_number int,
  pr_url text,
  lesson_count int not null default 0,
  status text not null default 'open' check (status in ('open', 'failed')),
  error text,
  created_at timestamptz not null default now()
);

-- Per-tool "Fix it" progress for the check-rate panel.
create table if not exists public.tool_health (
  user_id uuid not null references auth.users (id) on delete cascade,
  tool text not null,
  fix_step int not null default 0,
  instruction_level text not null default 'standard' check (instruction_level in ('standard', 'strong')),
  updated_at timestamptz not null default now(),
  primary key (user_id, tool)
);

-- Billing state, written only by the Stripe webhook.
create table if not exists public.subscriptions (
  user_id uuid primary key references auth.users (id) on delete cascade,
  stripe_customer_id text unique,
  stripe_subscription_id text unique,
  plan text not null default 'free',
  price_key text,
  status text not null default 'none',
  current_period_end timestamptz,
  updated_at timestamptz not null default now()
);

-- Stripe sends each event at least once; remember which ones we handled.
create table if not exists public.stripe_events (
  id text primary key,
  type text not null,
  received_at timestamptz not null default now()
);

-- ---------------------------------------------------------------------------
-- Triggers
-- ---------------------------------------------------------------------------

-- Create a profile row whenever someone signs up through Supabase Auth.
create or replace function public.handle_new_user() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  insert into public.profiles (id, email, display_name)
  values (new.id, new.email, coalesce(new.raw_user_meta_data ->> 'name', split_part(coalesce(new.email, ''), '@', 1)))
  on conflict (id) do nothing;
  return new;
end $$;

drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created after insert on auth.users
  for each row execute function public.handle_new_user();

create or replace function public.touch_updated_at() returns trigger
language plpgsql as $$
begin
  new.updated_at := now();
  return new;
end $$;

drop trigger if exists lessons_touch on public.lessons;
create trigger lessons_touch before update on public.lessons
  for each row execute function public.touch_updated_at();

-- Keep the "worked / failed" counters on a lesson in step with fix_outcomes.
create or replace function public.apply_fix_outcome() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  update public.lessons
     set fix_worked_count = fix_worked_count + case when new.worked then 1 else 0 end,
         fix_failed_count = fix_failed_count + case when new.worked then 0 else 1 end,
         last_seen_at = now()
   where id = new.lesson_id and user_id = new.user_id;
  return new;
end $$;

drop trigger if exists fix_outcomes_apply on public.fix_outcomes;
create trigger fix_outcomes_apply after insert on public.fix_outcomes
  for each row execute function public.apply_fix_outcome();

-- ---------------------------------------------------------------------------
-- Search
-- ---------------------------------------------------------------------------

-- Finds lessons that look like the given error or question. Runs with the
-- caller's permissions, so row-level security still limits it to their rows.
-- Uses full-text search (any word may match) plus trigram similarity on the
-- normalized error text, and favors the current project and fixes that held.
create or replace function public.search_lessons(
  p_query text,
  p_signature text default null,
  p_project_id uuid default null,
  p_limit int default 5
) returns table (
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
  score real
)
language sql stable security invoker set search_path = public, extensions as $$
  with q as (
    select nullif(replace(plainto_tsquery('english', coalesce(p_query, ''))::text, '&', '|'), '')::tsquery as en,
           nullif(replace(plainto_tsquery('simple', coalesce(p_signature, p_query, ''))::text, '&', '|'), '')::tsquery as sim,
           coalesce(p_signature, '') as sig
  )
  select l.id, l.project_id, l.title, l.problem, l.error_signature, l.fix, l.tags, l.tool, l.source,
         l.occurred_at, l.fix_worked_count, l.fix_failed_count,
         (
           coalesce(ts_rank_cd(l.search, q.en, 32), 0)
           + coalesce(ts_rank_cd(l.search, q.sim, 32), 0)
           + case when q.sig <> '' and l.error_signature <> '' then similarity(l.error_signature, q.sig) else 0 end
         )::real
         * (case when p_project_id is not null and l.project_id = p_project_id then 1.25 else 1.0 end)
         * (1.0 + least(l.fix_worked_count, 5) * 0.1)
         * (case when l.fix_failed_count > l.fix_worked_count then 0.6 else 1.0 end)
         * (case when l.status = 'outdated' then 0.5 else 1.0 end)
         as score
    from public.lessons l, q
   where l.status <> 'archived'
     and (
       (q.en is not null and l.search @@ q.en)
       or (q.sim is not null and l.search @@ q.sim)
       or (q.sig <> '' and l.error_signature <> '' and l.error_signature % q.sig)
     )
   order by score desc, l.last_seen_at desc
   limit greatest(1, least(coalesce(p_limit, 5), 25))
$$;

-- ---------------------------------------------------------------------------
-- Row-level security
-- ---------------------------------------------------------------------------

alter table public.profiles enable row level security;
alter table public.api_keys enable row level security;
alter table public.projects enable row level security;
alter table public.lessons enable row level security;
alter table public.rules enable row level security;
alter table public.check_events enable row level security;
alter table public.fix_outcomes enable row level security;
alter table public.import_runs enable row level security;
alter table public.integration_secrets enable row level security;
alter table public.alerts enable row level security;
alter table public.digests enable row level security;
alter table public.push_requests enable row level security;
alter table public.subscriptions enable row level security;
alter table public.stripe_events enable row level security;
alter table public.schema_version enable row level security;
alter table public.tool_health enable row level security;

-- Is this project owned by the signed-in user (or not set)?
create or replace function public.owns_project(p uuid) returns boolean
language sql stable security definer set search_path = public, pg_temp as $$
  select p is null or exists (select 1 from public.projects where id = p and user_id = auth.uid())
$$;

-- Is this lesson owned by the signed-in user?
create or replace function public.owns_lesson(l uuid) returns boolean
language sql stable security definer set search_path = public, pg_temp as $$
  select l is null or exists (select 1 from public.lessons where id = l and user_id = auth.uid())
$$;

do $$
declare
  t text;
begin
  -- Tables a user fully manages (read, add, change, delete their own rows).
  foreach t in array array['projects', 'lessons', 'rules', 'alerts'] loop
    execute format('drop policy if exists own_rows on public.%I', t);
    execute format($p$create policy own_rows on public.%I for all to authenticated
                     using (user_id = auth.uid())
                     with check (user_id = auth.uid()%s)$p$,
                   t, case when t = 'projects' then '' else ' and public.owns_project(project_id)' end);
  end loop;

  -- Tables a user may read and add to, and delete, but not rewrite.
  foreach t in array array['check_events', 'fix_outcomes'] loop
    execute format('drop policy if exists own_select on public.%I', t);
    execute format('drop policy if exists own_insert on public.%I', t);
    execute format('drop policy if exists own_delete on public.%I', t);
    execute format('create policy own_select on public.%I for select to authenticated using (user_id = auth.uid())', t);
    execute format('create policy own_insert on public.%I for insert to authenticated with check (user_id = auth.uid() and public.owns_project(project_id)%s)',
                   t, case when t = 'fix_outcomes' then ' and public.owns_lesson(lesson_id)' else '' end);
    execute format('create policy own_delete on public.%I for delete to authenticated using (user_id = auth.uid())', t);
  end loop;

  -- Tables a user may only read; the server writes them.
  foreach t in array array['import_runs', 'digests', 'push_requests', 'subscriptions'] loop
    execute format('drop policy if exists own_select on public.%I', t);
    execute format('create policy own_select on public.%I for select to authenticated using (user_id = auth.uid())', t);
  end loop;
end $$;

drop policy if exists own_profile_select on public.profiles;
create policy own_profile_select on public.profiles for select to authenticated using (id = auth.uid());
drop policy if exists own_profile_update on public.profiles;
create policy own_profile_update on public.profiles for update to authenticated
  using (id = auth.uid()) with check (id = auth.uid());

drop policy if exists own_rows on public.tool_health;
create policy own_rows on public.tool_health for all to authenticated
  using (user_id = auth.uid()) with check (user_id = auth.uid());

drop policy if exists own_keys_select on public.api_keys;
create policy own_keys_select on public.api_keys for select to authenticated using (user_id = auth.uid());
drop policy if exists own_keys_insert on public.api_keys;
create policy own_keys_insert on public.api_keys for insert to authenticated with check (user_id = auth.uid());
drop policy if exists own_keys_update on public.api_keys;
create policy own_keys_update on public.api_keys for update to authenticated
  using (user_id = auth.uid()) with check (user_id = auth.uid());

-- Table privileges. Anonymous visitors get nothing. Signed-in users get only
-- what the policies above allow. integration_secrets, stripe_events and
-- schema_version have no policies, so signed-in users cannot touch them.
revoke all on all tables in schema public from anon;
revoke all on all tables in schema public from authenticated;
grant select, insert, update, delete on public.projects, public.lessons, public.rules, public.alerts, public.tool_health to authenticated;
grant select, insert, delete on public.check_events, public.fix_outcomes to authenticated;
grant select on public.import_runs, public.digests, public.push_requests, public.subscriptions to authenticated;
grant select on public.profiles to authenticated;
grant update (display_name, digest_opt_in, timezone) on public.profiles to authenticated;
grant select, insert on public.api_keys to authenticated;
grant update (revoked_at, label) on public.api_keys to authenticated;
grant usage on all sequences in schema public to authenticated;
revoke execute on function public.search_lessons(text, text, uuid, int) from public, anon;
grant execute on function public.search_lessons(text, text, uuid, int) to authenticated;

insert into public.schema_version (id, version) values (1, 1)
  on conflict (id) do update set version = excluded.version, applied_at = now();
