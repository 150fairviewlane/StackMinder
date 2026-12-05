# DejaFixed build decisions

Every assumption made during the unattended Phase 1 build, and why.
Newest pieces are at the bottom of each section.

## General

- **Built in Claude's workspace, not pushed anywhere.** Dave will create `150fairviewlane/dejafixed` and ask for a push.
- **One Node.js + TypeScript app does everything:** MCP server, dashboard, API, Stripe webhook and the weekly jobs. Replit runs one process well, and one app is one thing to publish.
- **TypeScript runs directly with `tsx`, no build step.** One less thing to break on Replit. `npm start` runs `tsx src/index.ts`.
- **MCP SDK v2 (`@modelcontextprotocol/server`)** is the current stable line. It still accepts older clients (protocol versions back to 2024-11-05), which matters because Replit, Lovable and others may lag.
- **Database connection secret is `SUPABASE_DB_URL`, not `DATABASE_URL`.** Replit sets `DATABASE_URL` itself when you add a Replit database, which would silently point DejaFixed at the wrong place. `DATABASE_URL` is still accepted as a fallback.
- **Use Supabase's "Session pooler" connection string.** Supabase's direct connection is IPv6-only and Replit does not support IPv6.

## 1. Database schema and row-level security

- **One file, `db/schema.sql`, safe to run repeatedly.** It can be pasted into the Supabase SQL editor or run with `npm run db:setup`. The app also applies it on first start if the tables are missing.
- **The server enforces row-level security for itself.** For each request it switches to Supabase's `authenticated` role with the user's id (`set local role authenticated` + JWT claims). So the same policies protect the MCP server, the dashboard and Supabase's own API. A bug in app code still cannot leak one user's data to another.
- **Users cannot change their own plan.** Only `display_name`, `digest_opt_in` and `timezone` on `profiles` are writable by users; plans are written by the Stripe webhook.
- **Third-party tokens (GitHub, Lovable, Sentry) live in `integration_secrets`,** encrypted by the app with `ENCRYPTION_KEY`, and signed-in users have no access to that table at all.
- **API keys for AI tools are stored only as SHA-256 hashes.** The full key is shown once.
- **Lessons store a summary (title, problem, normalized error, fix), never raw logs,** as the brief's cost guardrails require.
- **Search v1 is Postgres full-text search plus trigram similarity** (`pg_trgm`, which Supabase includes) on the normalized error text. Any word may match (OR, not AND), because real error messages vary in small ways. Results are boosted for the current project and for fixes that held, and demoted when a fix failed more than it worked.
- **Local tests use a small "Supabase shim"** (`db/local/supabase-shim.sql`) that recreates `auth.users`, `auth.uid()` and the Supabase roles on plain Postgres. It must not be run on Supabase.
