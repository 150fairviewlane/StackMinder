-- StackMinder database schema (Supabase / Postgres 15+).
-- Safe to run more than once: it creates what is missing and refreshes
-- functions and security policies.
--
-- Privacy model: every row belongs to one user (user_id). Row-level security
-- makes sure a signed-in user can only ever see and change their own rows,
-- even if application code has a bug. The StackMinder server runs each user's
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

-- The coding playbook lives in the same table: a rule is either a guardrail
-- (the original "standing rule") or a convention about how to build (stack,
-- folder layout, naming, UI style, integrations, workflow, testing).
-- Drafts come from "Build from my best project" and stay invisible to agents
-- until the user approves them.
alter table public.rules add column if not exists category text not null default 'general';
alter table public.rules add column if not exists source text not null default 'manual';
alter table public.rules add column if not exists status text not null default 'active';
alter table public.rules add column if not exists starter_id text;
alter table public.rules add column if not exists applied_count int not null default 0;
alter table public.rules add column if not exists last_applied_at timestamptz;
alter table public.rules drop constraint if exists rules_category_check;
alter table public.rules add constraint rules_category_check
  check (category in ('stack', 'structure', 'naming', 'ui', 'integrations', 'workflow', 'testing', 'guardrail', 'general'));
alter table public.rules drop constraint if exists rules_source_check;
alter table public.rules add constraint rules_source_check check (source in ('manual', 'agent', 'starter', 'import'));
alter table public.rules drop constraint if exists rules_status_check;
alter table public.rules add constraint rules_status_check check (status in ('active', 'draft'));
create index if not exists rules_starter_idx on public.rules (user_id, starter_id) where starter_id is not null;

-- Every time an AI tool checks or writes memory. Feeds the check-rate panel.
create table if not exists public.check_events (
  id bigint generated always as identity primary key,
  user_id uuid not null references auth.users (id) on delete cascade,
  project_id uuid references public.projects (id) on delete set null,
  tool text not null default 'unknown',        -- replit, claude, chatgpt, lovable, cursor...
  mcp_tool text not null,                      -- which StackMinder tool was called
  moment text not null default 'other'
    check (moment in ('task_start', 'before_build', 'error', 'after_fix', 'other')),
  query text,
  result_count int not null default 0,
  created_at timestamptz not null default now()
);
alter table public.check_events drop constraint if exists check_events_moment_check;
alter table public.check_events add constraint check_events_moment_check
  check (moment in ('task_start', 'before_build', 'error', 'after_fix', 'other'));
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

-- Pull requests StackMinder opened to push lessons into replit.md / AGENTS.md.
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
-- Teams (Phase 2). A team shares chosen projects: every member can read and
-- add to the lessons and rules of the team's projects. Everything else
-- (personal projects, keys, integrations, alerts) stays private.
-- ---------------------------------------------------------------------------

create table if not exists public.teams (
  id uuid primary key default gen_random_uuid(),
  name text not null check (length(name) between 1 and 80),
  owner_id uuid not null references auth.users (id) on delete cascade,
  -- Billing, written only by the Stripe webhook.
  plan text not null default 'none' check (plan in ('none', 'team')),
  seats int not null default 1 check (seats >= 1),
  stripe_customer_id text,
  stripe_subscription_id text unique,
  subscription_status text,
  current_period_end timestamptz,
  created_at timestamptz not null default now()
);

create table if not exists public.team_members (
  team_id uuid not null references public.teams (id) on delete cascade,
  user_id uuid not null references auth.users (id) on delete cascade,
  role text not null default 'member' check (role in ('owner', 'admin', 'member')),
  created_at timestamptz not null default now(),
  primary key (team_id, user_id)
);
create index if not exists team_members_user on public.team_members (user_id);

create table if not exists public.team_invites (
  id uuid primary key default gen_random_uuid(),
  team_id uuid not null references public.teams (id) on delete cascade,
  email text not null check (position('@' in email) > 1),
  role text not null default 'member' check (role in ('admin', 'member')),
  token_hash text not null unique,
  invited_by uuid not null references auth.users (id) on delete cascade,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null default now() + interval '14 days',
  accepted_at timestamptz,
  unique (team_id, email)
);

alter table public.projects add column if not exists team_id uuid references public.teams (id) on delete set null;

-- Pro automation: nightly import and a weekly lessons pull request.
alter table public.projects add column if not exists auto_sync boolean not null default false;
alter table public.projects add column if not exists auto_push_file text check (auto_push_file in ('replit.md', 'AGENTS.md', 'CLAUDE.md'));
alter table public.projects add column if not exists last_auto_sync_at timestamptz;
alter table public.projects add column if not exists last_auto_push_at timestamptz;
create index if not exists projects_team on public.projects (team_id) where team_id is not null;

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

-- Team helpers. "security definer" so policies can use them without
-- running into each other's row-level security.
create or replace function public.is_team_member(t uuid) returns boolean
language sql stable security definer set search_path = public, pg_temp as $$
  select t is not null and exists (select 1 from public.team_members where team_id = t and user_id = auth.uid())
$$;

create or replace function public.team_role(t uuid) returns text
language sql stable security definer set search_path = public, pg_temp as $$
  select role from public.team_members where team_id = t and user_id = auth.uid()
$$;

-- Can the signed-in user use this project (their own, or shared with a team
-- they belong to)? A missing project (null) means "no project": allowed.
create or replace function public.can_access_project(p uuid) returns boolean
language sql stable security definer set search_path = public, pg_temp as $$
  select p is null or exists (
    select 1 from public.projects pr
     where pr.id = p
       and (pr.user_id = auth.uid() or (pr.team_id is not null and public.is_team_member(pr.team_id))))
$$;

-- Can the signed-in user manage this project (owner, or team owner/admin)?
create or replace function public.can_admin_project(p uuid) returns boolean
language sql stable security definer set search_path = public, pg_temp as $$
  select p is not null and exists (
    select 1 from public.projects pr
     where pr.id = p
       and (pr.user_id = auth.uid() or (pr.team_id is not null and public.team_role(pr.team_id) in ('owner', 'admin'))))
$$;

-- Can the signed-in user see this lesson?
create or replace function public.can_see_lesson(l uuid) returns boolean
language sql stable security definer set search_path = public, pg_temp as $$
  select l is null or exists (
    select 1 from public.lessons le
     where le.id = l and (le.user_id = auth.uid() or (le.project_id is not null and public.can_access_project(le.project_id))))
$$;

-- Kept for older policies and scripts.
create or replace function public.owns_project(p uuid) returns boolean
language sql stable security definer set search_path = public, pg_temp as $$
  select public.can_access_project(p)
$$;
create or replace function public.owns_lesson(l uuid) returns boolean
language sql stable security definer set search_path = public, pg_temp as $$
  select public.can_see_lesson(l)
$$;

-- Nobody can hand their rows to someone else by changing user_id / owner_id.
create or replace function public.keep_owner() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
  if tg_table_name = 'teams' then
    if new.owner_id is distinct from old.owner_id and current_user = 'authenticated' then
      raise exception 'owner cannot be changed here';
    end if;
  elsif new.user_id is distinct from old.user_id then
    raise exception 'user_id cannot be changed';
  end if;
  return new;
end $$;

do $$
declare
  t text;
begin
  -- Alerts: each person's own.
  drop policy if exists own_rows on public.alerts;
  create policy own_rows on public.alerts for all to authenticated
    using (user_id = auth.uid()) with check (user_id = auth.uid() and public.can_access_project(project_id));

  -- Projects: own, or shared with a team you are in.
  drop policy if exists own_rows on public.projects;
  drop policy if exists proj_select on public.projects;
  drop policy if exists proj_insert on public.projects;
  drop policy if exists proj_update on public.projects;
  drop policy if exists proj_delete on public.projects;
  create policy proj_select on public.projects for select to authenticated
    using (user_id = auth.uid() or (team_id is not null and public.is_team_member(team_id)));
  create policy proj_insert on public.projects for insert to authenticated
    with check (user_id = auth.uid() and (team_id is null or public.is_team_member(team_id)));
  create policy proj_update on public.projects for update to authenticated
    using (public.can_admin_project(id))
    with check (team_id is null or public.team_role(team_id) in ('owner', 'admin') or (user_id = auth.uid() and public.is_team_member(team_id)));
  create policy proj_delete on public.projects for delete to authenticated using (user_id = auth.uid());

  -- Lessons and rules: own, plus those in projects you can use. Team members
  -- can improve shared lessons; only the author or a team admin can delete.
  foreach t in array array['lessons', 'rules'] loop
    execute format('drop policy if exists own_rows on public.%I', t);
    execute format('drop policy if exists shared_select on public.%I', t);
    execute format('drop policy if exists shared_insert on public.%I', t);
    execute format('drop policy if exists shared_update on public.%I', t);
    execute format('drop policy if exists shared_delete on public.%I', t);
    execute format($p$create policy shared_select on public.%I for select to authenticated
                     using (user_id = auth.uid() or (project_id is not null and public.can_access_project(project_id)))$p$, t);
    execute format($p$create policy shared_insert on public.%I for insert to authenticated
                     with check (user_id = auth.uid() and public.can_access_project(project_id))$p$, t);
    execute format($p$create policy shared_update on public.%I for update to authenticated
                     using (user_id = auth.uid() or (project_id is not null and public.can_access_project(project_id)))
                     with check (public.can_access_project(project_id))$p$, t);
    execute format($p$create policy shared_delete on public.%I for delete to authenticated
                     using (user_id = auth.uid() or public.can_admin_project(project_id))$p$, t);
  end loop;

  -- Tables a user may read and add to, and delete, but not rewrite.
  foreach t in array array['check_events', 'fix_outcomes'] loop
    execute format('drop policy if exists own_select on public.%I', t);
    execute format('drop policy if exists own_insert on public.%I', t);
    execute format('drop policy if exists own_delete on public.%I', t);
    execute format('create policy own_select on public.%I for select to authenticated using (user_id = auth.uid())', t);
    execute format('create policy own_insert on public.%I for insert to authenticated with check (user_id = auth.uid() and public.can_access_project(project_id)%s)',
                   t, case when t = 'fix_outcomes' then ' and public.can_see_lesson(lesson_id)' else '' end);
    execute format('create policy own_delete on public.%I for delete to authenticated using (user_id = auth.uid())', t);
  end loop;

  -- Tables a user may only read; the server writes them.
  foreach t in array array['import_runs', 'digests', 'push_requests', 'subscriptions'] loop
    execute format('drop policy if exists own_select on public.%I', t);
    execute format('create policy own_select on public.%I for select to authenticated using (user_id = auth.uid())', t);
  end loop;
end $$;


-- Teams: members see their team; owners and admins rename it. Billing
-- columns are written only by the server (Stripe webhook).
alter table public.teams enable row level security;
alter table public.team_members enable row level security;
alter table public.team_invites enable row level security;

drop policy if exists team_select on public.teams;
drop policy if exists team_insert on public.teams;
drop policy if exists team_update on public.teams;
drop policy if exists team_delete on public.teams;
create policy team_select on public.teams for select to authenticated using (owner_id = auth.uid() or public.is_team_member(id));
create policy team_insert on public.teams for insert to authenticated with check (owner_id = auth.uid());
create policy team_update on public.teams for update to authenticated
  using (public.team_role(id) in ('owner', 'admin')) with check (public.team_role(id) in ('owner', 'admin'));
create policy team_delete on public.teams for delete to authenticated using (owner_id = auth.uid());

drop policy if exists member_select on public.team_members;
drop policy if exists member_insert_owner on public.team_members;
drop policy if exists member_update on public.team_members;
drop policy if exists member_delete on public.team_members;
create policy member_select on public.team_members for select to authenticated using (public.is_team_member(team_id));
-- The only member a user can add directly is themself as owner of a team they just created.
create policy member_insert_owner on public.team_members for insert to authenticated
  with check (user_id = auth.uid() and role = 'owner'
              and exists (select 1 from public.teams t where t.id = team_id and t.owner_id = auth.uid()));
create policy member_update on public.team_members for update to authenticated
  using (public.team_role(team_id) = 'owner' and role <> 'owner')
  with check (public.team_role(team_id) = 'owner' and role in ('admin', 'member'));
create policy member_delete on public.team_members for delete to authenticated
  using ((user_id = auth.uid() and role <> 'owner')
         or (role <> 'owner' and public.team_role(team_id) in ('owner', 'admin')));

drop policy if exists invite_select on public.team_invites;
drop policy if exists invite_insert on public.team_invites;
drop policy if exists invite_delete on public.team_invites;
create policy invite_select on public.team_invites for select to authenticated using (public.team_role(team_id) in ('owner', 'admin'));
create policy invite_insert on public.team_invites for insert to authenticated
  with check (invited_by = auth.uid() and public.team_role(team_id) in ('owner', 'admin'));
create policy invite_delete on public.team_invites for delete to authenticated using (public.team_role(team_id) in ('owner', 'admin'));

-- Members of a team, with their email and name, for people in that team.
-- (Profiles are otherwise private to their owner.)
create or replace function public.team_member_list(p_team uuid)
returns table (user_id uuid, email text, display_name text, role text, joined_at timestamptz)
language sql stable security definer set search_path = public, pg_temp as $$
  select m.user_id, p.email, p.display_name, m.role, m.created_at
    from public.team_members m join public.profiles p on p.id = m.user_id
   where m.team_id = p_team and public.is_team_member(p_team)
   order by case m.role when 'owner' then 0 when 'admin' then 1 else 2 end, m.created_at
$$;

-- Accept an invite: checks the secret token, that it was sent to this
-- person's email, that it has not expired, and that the team has a free seat.
create or replace function public.accept_team_invite(p_token_hash text) returns uuid
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  inv public.team_invites;
  my_email text;
  t public.teams;
  used int;
begin
  select * into inv from public.team_invites where token_hash = p_token_hash for update;
  if inv.id is null then raise exception 'invite_not_found'; end if;
  if inv.accepted_at is not null then raise exception 'invite_used'; end if;
  if inv.expires_at < now() then raise exception 'invite_expired'; end if;
  select email into my_email from public.profiles where id = auth.uid();
  if my_email is null or lower(my_email) <> lower(inv.email) then raise exception 'invite_wrong_email'; end if;
  select * into t from public.teams where id = inv.team_id;
  select count(*) into used from public.team_members where team_id = t.id;
  if used >= t.seats then raise exception 'team_full'; end if;
  insert into public.team_members (team_id, user_id, role) values (inv.team_id, auth.uid(), inv.role)
    on conflict (team_id, user_id) do nothing;
  update public.team_invites set accepted_at = now() where id = inv.id;
  return inv.team_id;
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

drop trigger if exists keep_owner on public.projects;
create trigger keep_owner before update on public.projects for each row execute function public.keep_owner();
drop trigger if exists keep_owner on public.lessons;
create trigger keep_owner before update on public.lessons for each row execute function public.keep_owner();
drop trigger if exists keep_owner on public.rules;
create trigger keep_owner before update on public.rules for each row execute function public.keep_owner();
drop trigger if exists keep_owner on public.teams;
create trigger keep_owner before update on public.teams for each row execute function public.keep_owner();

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
grant select, insert, delete on public.teams, public.team_members, public.team_invites to authenticated;
grant update (name) on public.teams to authenticated;
grant update (role) on public.team_members to authenticated;
revoke execute on function public.accept_team_invite(text) from public, anon;
revoke execute on function public.team_member_list(uuid) from public, anon;
grant execute on function public.team_member_list(uuid) to authenticated;
grant execute on function public.accept_team_invite(text) to authenticated;
grant usage on all sequences in schema public to authenticated;
revoke execute on function public.search_lessons(text, text, uuid, int) from public, anon;
grant execute on function public.search_lessons(text, text, uuid, int) to authenticated;


-- ---------------------------------------------------------------------------
-- Run 4 (pre-launch): new sources, one-tap sign-in for AI tools (OAuth),
-- built-in library of common fixes.
-- ---------------------------------------------------------------------------

-- New sources, set per project.
alter table public.projects add column if not exists supabase_project_ref text;   -- Supabase project ref (from the dashboard URL)
alter table public.projects add column if not exists vercel_project text;         -- Vercel project name or id
alter table public.projects add column if not exists vercel_team text;            -- Vercel team id or slug (optional)
alter table public.projects add column if not exists stripe_watch boolean not null default false;   -- watch the connected Stripe account for this project
alter table public.projects add column if not exists actions_watch boolean not null default false;  -- watch GitHub Actions failures in github_repo
alter table public.projects add column if not exists inbox_token text;            -- alert inbox address, <token>@INBOUND_EMAIL_DOMAIN
create unique index if not exists projects_inbox_token on public.projects (inbox_token) where inbox_token is not null;

alter table public.lessons drop constraint if exists lessons_source_check;
alter table public.lessons add constraint lessons_source_check
  check (source in ('manual', 'mcp', 'github', 'replit_memory', 'replit_md', 'lovable', 'sentry', 'demo',
                    'supabase', 'vercel', 'stripe', 'github_actions', 'email', 'library'));
alter table public.import_runs drop constraint if exists import_runs_source_check;
alter table public.import_runs add constraint import_runs_source_check
  check (source in ('github', 'lovable', 'sentry', 'supabase', 'vercel', 'stripe', 'github_actions', 'email'));
alter table public.integration_secrets drop constraint if exists integration_secrets_provider_check;
alter table public.integration_secrets add constraint integration_secrets_provider_check
  check (provider in ('github', 'lovable', 'sentry', 'supabase', 'vercel', 'stripe'));

-- Keys issued through one-tap sign-in expire and are refreshed by the tool.
alter table public.alerts drop constraint if exists alerts_kind_check;
alter table public.alerts add constraint alerts_kind_check
  check (kind in ('production_match', 'recurring_error', 'sibling_fix', 'outdated_note', 'failing_fix', 'low_check_rate'));

alter table public.api_keys add column if not exists expires_at timestamptz;
alter table public.api_keys add column if not exists oauth_client_id text;  -- set for keys issued through one-tap sign-in

-- OAuth 2.1 for the MCP endpoint. Server-side only: no policies, so signed-in
-- users cannot read these tables directly.
create table if not exists public.oauth_clients (
  client_id text primary key,
  client_secret_hash text,
  client_name text not null default 'AI tool',
  redirect_uris text[] not null,
  created_at timestamptz not null default now()
);
create table if not exists public.oauth_codes (
  code_hash text primary key,
  client_id text not null,
  client_name text not null,
  user_id uuid not null references auth.users (id) on delete cascade,
  redirect_uri text not null,
  code_challenge text not null,
  scope text not null default 'memory',
  resource text,
  expires_at timestamptz not null,
  used_at timestamptz
);
create table if not exists public.oauth_grants (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users (id) on delete cascade,
  client_id text not null,
  api_key_id uuid not null references public.api_keys (id) on delete cascade,
  refresh_hash text not null unique,
  refresh_expires_at timestamptz not null,
  created_at timestamptz not null default now()
);
alter table public.oauth_clients enable row level security;
alter table public.oauth_codes enable row level security;
alter table public.oauth_grants enable row level security;

-- Library of common fixes, the same for everyone. (problem holds the tags
-- as words, so they count in search.) Filled from
-- src/library/fixes.ts every time the app starts.
create table if not exists public.library_fixes (
  id text primary key,
  title text not null,
  error_text text not null default '',
  error_signature text not null default '',
  problem text not null default '',
  fix text not null,
  tags text[] not null default '{}',
  updated_at timestamptz not null default now(),
  search tsvector generated always as (
    setweight(to_tsvector('english', coalesce(title, '')), 'A') ||
    setweight(to_tsvector('simple', coalesce(error_signature, '')), 'A') ||
    setweight(to_tsvector('english', coalesce(problem, '')), 'B') ||
    setweight(to_tsvector('english', coalesce(fix, '')), 'C')
  ) stored
);
create index if not exists library_search_idx on public.library_fixes using gin (search);
create index if not exists library_sig_trgm_idx on public.library_fixes using gin (error_signature extensions.gin_trgm_ops);
alter table public.library_fixes enable row level security;
drop policy if exists read_all on public.library_fixes;
create policy read_all on public.library_fixes for select to authenticated using (true);

create or replace function public.search_library(
  p_query text,
  p_signature text default null,
  p_limit int default 3
) returns table (id text, title text, problem text, error_signature text, fix text, tags text[], score real)
language sql stable security invoker set search_path = public, extensions as $$
  -- Stricter than search_lessons: a library entry is general advice, so it
  -- must look like the same error (trigram similarity of the normalized
  -- error text) or share most of the meaningful words of the error headline.
  with q as (
    select array(select unnest(tsvector_to_array(to_tsvector('english', left(coalesce(p_query, ''), 300)))) limit 16) as lex,
           coalesce(p_signature, '') as sig
  ),
  m as (
    select f.*,
           case when q.sig <> '' and f.error_signature <> '' then similarity(f.error_signature, q.sig) else 0 end as sim,
           (select count(*) from unnest(q.lex) w where f.search @@ quote_literal(w)::tsquery) as hits,
           greatest(cardinality(q.lex), 1) as total
      from public.library_fixes f, q
  )
  select m.id, m.title, m.problem, m.error_signature, m.fix, m.tags, (m.sim + m.hits::real / m.total)::real as score
    from m
   where m.sim >= 0.45
      or (m.hits >= 3 and m.hits::real / m.total >= 0.6)
      or (m.sim >= 0.3 and m.hits::real / m.total >= 0.5)
   order by score desc
   limit greatest(1, least(coalesce(p_limit, 3), 10))
$$;

grant select on public.library_fixes to authenticated;
revoke execute on function public.search_library(text, text, int) from public, anon;
grant execute on function public.search_library(text, text, int) to authenticated;


-- ---------------------------------------------------------------------------
-- Run 5: more live sources (Clerk, Resend, OpenAI/Anthropic, Firebase,
-- Cloudflare) and chat (Slack, Discord).
-- ---------------------------------------------------------------------------

-- Per-project settings for the newer sources, in one place:
--   clerk (bool), resend (bool), ai_models (bool),
--   firebase_project (text), cloudflare_account (text), cloudflare_zone (text),
--   cloudflare_pages (text), cloudflare_worker (text)
alter table public.projects add column if not exists watch_settings jsonb not null default '{}'::jsonb;

alter table public.lessons drop constraint if exists lessons_source_check;
alter table public.lessons add constraint lessons_source_check
  check (source in ('manual', 'mcp', 'github', 'replit_memory', 'replit_md', 'lovable', 'sentry', 'demo',
                    'supabase', 'vercel', 'stripe', 'github_actions', 'email', 'library',
                    'clerk', 'resend', 'ai_models', 'firebase', 'cloudflare', 'slack', 'discord'));
alter table public.import_runs drop constraint if exists import_runs_source_check;
alter table public.import_runs add constraint import_runs_source_check
  check (source in ('github', 'lovable', 'sentry', 'supabase', 'vercel', 'stripe', 'github_actions', 'email',
                    'clerk', 'resend', 'ai_models', 'firebase', 'cloudflare'));
alter table public.integration_secrets drop constraint if exists integration_secrets_provider_check;
alter table public.integration_secrets add constraint integration_secrets_provider_check
  check (provider in ('github', 'lovable', 'sentry', 'supabase', 'vercel', 'stripe',
                      'clerk', 'resend', 'openai', 'anthropic', 'firebase', 'cloudflare'));

-- Alerts already posted to Slack or Discord.
alter table public.alerts add column if not exists notified_at timestamptz;

-- Slack and Discord connections. Server-side only (holds encrypted webhook
-- addresses and bot tokens): no policies, so signed-in users cannot read it
-- directly; the API returns a safe summary.
create table if not exists public.chat_connections (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users (id) on delete cascade,
  provider text not null check (provider in ('slack', 'discord')),
  webhook_ciphertext text,          -- where alerts are posted
  bot_ciphertext text,              -- Slack bot token (reads threads, replies)
  workspace_id text,                -- Slack team id or Discord server (guild) id
  workspace_name text,
  channel_name text,
  project_id uuid references public.projects (id) on delete set null,  -- where saved fixes go
  send_alerts boolean not null default true,
  save_fixes boolean not null default true,
  created_at timestamptz not null default now(),
  unique (user_id, provider)
);
create index if not exists chat_connections_workspace on public.chat_connections (provider, workspace_id);
alter table public.chat_connections enable row level security;

-- ---------------------------------------------------------------------------
-- Run 6: growth. Saves cards, referrals, community fixes.
-- ---------------------------------------------------------------------------

alter table public.profiles add column if not exists referral_code text;
create unique index if not exists profiles_referral_code on public.profiles (referral_code) where referral_code is not null;
alter table public.profiles add column if not exists share_fixes boolean not null default false;  -- opted in to the community library

-- Who invited whom. A reward is given when the friend becomes active
-- (connects an AI tool and gets a first answer), not at sign-up, so fake
-- accounts earn nothing. Server-side only.
create table if not exists public.referrals (
  id uuid primary key default gen_random_uuid(),
  referrer_id uuid not null references auth.users (id) on delete cascade,
  referred_id uuid not null unique references auth.users (id) on delete cascade,
  status text not null default 'pending' check (status in ('pending', 'rewarded', 'capped')),
  reward text,                       -- 'stripe_credit' or 'plan_grant'
  created_at timestamptz not null default now(),
  rewarded_at timestamptz
);
create index if not exists referrals_referrer on public.referrals (referrer_id);
alter table public.referrals enable row level security;

-- Free time on a paid plan (referral rewards for people without a
-- subscription). effectivePlan() counts an active grant.
create table if not exists public.plan_grants (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users (id) on delete cascade,
  plan text not null default 'builder' check (plan in ('builder', 'pro')),
  starts_at timestamptz not null default now(),
  expires_at timestamptz not null,
  reason text not null default 'referral',
  created_at timestamptz not null default now()
);
create index if not exists plan_grants_user on public.plan_grants (user_id, expires_at);
alter table public.plan_grants enable row level security;
drop policy if exists own_grants on public.plan_grants;
create policy own_grants on public.plan_grants for select to authenticated using (user_id = auth.uid());
grant select on public.plan_grants to authenticated;

-- Shareable Saves cards: a frozen snapshot of a month's numbers. The public
-- page shows only these numbers and the first name the person chose.
create table if not exists public.share_cards (
  code text primary key,
  user_id uuid not null references auth.users (id) on delete cascade,
  month text not null,               -- YYYY-MM
  stats jsonb not null,
  display_name text,
  created_at timestamptz not null default now(),
  views int not null default 0
);
create index if not exists share_cards_user on public.share_cards (user_id, month);
alter table public.share_cards enable row level security;

-- Community library: anonymized fixes from people who opted in. Never read
-- directly: search_community() returns only errors that at least 3
-- different builders hit, with no user, project or lesson ids.
create table if not exists public.community_contributions (
  lesson_id uuid primary key references public.lessons (id) on delete cascade,
  user_id uuid not null references auth.users (id) on delete cascade,
  error_signature text not null,
  error_headline text not null,
  fix text not null,
  worked boolean not null default false,
  updated_at timestamptz not null default now()
);
create index if not exists community_sig_trgm on public.community_contributions using gin (error_signature extensions.gin_trgm_ops);
alter table public.community_contributions enable row level security;

create or replace function public.search_community(p_signature text, p_min_builders int default 3, p_limit int default 1)
returns table (error_headline text, fix text, builders int, worked int, score real)
language sql stable security definer set search_path = public, extensions as $$
  with m as (
    select c.*, similarity(c.error_signature, p_signature) as sim
      from public.community_contributions c
     where coalesce(p_signature, '') <> '' and c.error_signature % p_signature
  ),
  best as (
    -- group near-identical errors under the closest signature
    select error_signature, max(sim) as sim from m where sim >= 0.45 group by error_signature
  ),
  agg as (
    select count(distinct m.user_id)::int as builders,
           count(*) filter (where m.worked)::int as worked,
           max(b.sim)::real as score
      from m join best b on b.error_signature = m.error_signature
  )
  -- Give-to-get: the fix itself is only returned to people who share their
  -- own fixes. Everyone else sees only how many builders hit the error.
  , me as (
    select coalesce((select p.share_fixes from public.profiles p where p.id = auth.uid()), false) as shares
  )
  select (select m.error_headline from m join best b using (error_signature) order by m.worked desc, m.updated_at desc limit 1),
         case when (select shares from me)
              then (select m.fix from m join best b using (error_signature) order by m.worked desc, m.updated_at desc limit 1)
         end,
         agg.builders, agg.worked, agg.score
    from agg
   where agg.builders >= greatest(coalesce(p_min_builders, 3), 3)
   limit greatest(1, least(coalesce(p_limit, 1), 5))
$$;
revoke execute on function public.search_community(text, int, int) from public, anon;
grant execute on function public.search_community(text, int, int) to authenticated;

insert into public.schema_version (id, version) values (1, 5)
  on conflict (id) do update set version = excluded.version, applied_at = now();

-- ============================================================================
-- Run 7 (Dec 2026): give-to-get community fixes (search_community above now
-- hides the fix from people who don't share) and a welcome month for invited
-- friends (plan_grants reason 'invited').
-- ============================================================================
insert into public.schema_version (id, version) values (1, 6)
  on conflict (id) do update set version = excluded.version, applied_at = now();

-- ============================================================================
-- Run 9 (Dec 2026): public playbooks, "Fixed by StackMinder" badge, more
-- live sources (Netlify, Render, Railway, PostHog, uptime monitors, user
-- bug reports from Crisp, Intercom and Tally).
-- ============================================================================

-- A playbook someone chose to publish: a frozen, scrubbed copy of their
-- rules at the moment they pressed Publish (or Update). The public page and
-- "Copy to my StackMinder" read only this copy, never the live rules.
create table if not exists public.public_playbooks (
  slug text primary key check (slug ~ '^[a-z0-9][a-z0-9-]{2,70}$'),
  user_id uuid not null references auth.users (id) on delete cascade,
  title text not null check (length(title) between 3 and 80),
  summary text check (summary is null or length(summary) <= 300),
  author_name text check (author_name is null or length(author_name) <= 40),
  scope_project_id uuid references public.projects (id) on delete set null,
  rules jsonb not null default '[]'::jsonb,
  rule_count int not null default 0,
  copies int not null default 0,
  views int not null default 0,
  hidden boolean not null default false,
  published_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists public_playbooks_user on public.public_playbooks (user_id);
create index if not exists public_playbooks_popular on public.public_playbooks (copies desc) where not hidden;
alter table public.public_playbooks enable row level security;
drop policy if exists own_public_playbooks on public.public_playbooks;
create policy own_public_playbooks on public.public_playbooks for all to authenticated
  using (user_id = auth.uid()) with check (user_id = auth.uid());
grant select, insert, update, delete on public.public_playbooks to authenticated;

-- Copies of a public playbook, so one person counts once.
create table if not exists public.playbook_copies (
  slug text not null references public.public_playbooks (slug) on delete cascade,
  user_id uuid not null references auth.users (id) on delete cascade,
  copied_at timestamptz not null default now(),
  primary key (slug, user_id)
);
alter table public.playbook_copies enable row level security;
drop policy if exists own_playbook_copies on public.playbook_copies;
create policy own_playbook_copies on public.playbook_copies for all to authenticated
  using (user_id = auth.uid()) with check (user_id = auth.uid());
grant select, insert on public.playbook_copies to authenticated;

-- Rules copied from someone else's public playbook.
alter table public.rules drop constraint if exists rules_source_check;
alter table public.rules add constraint rules_source_check check (source in ('manual', 'agent', 'starter', 'import', 'shared'));

-- Badge: off unless the person turns it on (it shows a public count).
alter table public.profiles add column if not exists badge_enabled boolean not null default false;

-- More sources (Run 9): Netlify, Render, Railway, PostHog (read with a
-- token), and Better Stack, UptimeRobot, Crisp, Intercom, Tally (they call
-- a secret per-project web address).
alter table public.projects add column if not exists hook_token text;
create unique index if not exists projects_hook_token on public.projects (hook_token) where hook_token is not null;

alter table public.lessons drop constraint if exists lessons_source_check;
alter table public.lessons add constraint lessons_source_check
  check (source in ('manual', 'mcp', 'github', 'replit_memory', 'replit_md', 'lovable', 'sentry', 'demo',
                    'supabase', 'vercel', 'stripe', 'github_actions', 'email', 'library',
                    'clerk', 'resend', 'ai_models', 'firebase', 'cloudflare', 'slack', 'discord',
                    'netlify', 'render', 'railway', 'posthog', 'betterstack', 'uptimerobot', 'crisp', 'intercom', 'tally'));
alter table public.import_runs drop constraint if exists import_runs_source_check;
alter table public.import_runs add constraint import_runs_source_check
  check (source in ('github', 'lovable', 'sentry', 'supabase', 'vercel', 'stripe', 'github_actions', 'email',
                    'clerk', 'resend', 'ai_models', 'firebase', 'cloudflare',
                    'netlify', 'render', 'railway', 'posthog', 'betterstack', 'uptimerobot', 'crisp', 'intercom', 'tally'));
alter table public.integration_secrets drop constraint if exists integration_secrets_provider_check;
alter table public.integration_secrets add constraint integration_secrets_provider_check
  check (provider in ('github', 'lovable', 'sentry', 'supabase', 'vercel', 'stripe',
                      'clerk', 'resend', 'openai', 'anthropic', 'firebase', 'cloudflare',
                      'netlify', 'render', 'railway', 'posthog'));

-- Product analytics (Run 10): a few dashboard events with no free text.
-- Server-side only (no grants): the report shows totals to ADMIN_EMAILS only.
-- Deleted after 180 days by the daily job.
create table if not exists public.product_events (
  id bigint generated always as identity primary key,
  user_id uuid references auth.users (id) on delete cascade,
  name text not null check (name ~ '^[a-z_]{2,40}$'),
  value text check (value is null or value ~ '^[a-z0-9_-]{1,40}$'),
  created_at timestamptz not null default now()
);
create index if not exists product_events_time on public.product_events (created_at);
alter table public.product_events enable row level security;

insert into public.schema_version (id, version) values (1, 8)
  on conflict (id) do update set version = excluded.version, applied_at = now();

-- Run 11: Chrome extension, setup wizard with sample data.
-- Browser extension keys do not use up a plan's "connected tools".
alter table public.api_keys add column if not exists kind text not null default 'tool';
alter table public.api_keys drop constraint if exists api_keys_kind_check;
alter table public.api_keys add constraint api_keys_kind_check check (kind in ('tool', 'extension'));
-- The setup wizard's sample project (one tap to remove; left out of stats and the digest).
alter table public.projects add column if not exists is_sample boolean not null default false;
-- Lessons the Chrome extension saved from a Lovable, Bolt or Replit preview.
alter table public.lessons drop constraint if exists lessons_source_check;
alter table public.lessons add constraint lessons_source_check
  check (source in ('manual', 'mcp', 'github', 'replit_memory', 'replit_md', 'lovable', 'sentry', 'demo',
                    'supabase', 'vercel', 'stripe', 'github_actions', 'email', 'library',
                    'clerk', 'resend', 'ai_models', 'firebase', 'cloudflare', 'slack', 'discord',
                    'netlify', 'render', 'railway', 'posthog', 'betterstack', 'uptimerobot', 'crisp', 'intercom', 'tally',
                    'browser', 'sample'));

-- What someone builds with (setup wizard), used to suggest starter playbooks.
alter table public.profiles add column if not exists builder_tools text[] not null default '{}';
alter table public.profiles add column if not exists builder_stack text[] not null default '{}';
alter table public.profiles add column if not exists wizard_done_at timestamptz;
grant update (builder_tools, builder_stack, wizard_done_at) on public.profiles to authenticated;

insert into public.schema_version (id, version) values (1, 9)
  on conflict (id) do update set version = excluded.version, applied_at = now();
