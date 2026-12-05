# DejaFixed Phase 1: build status

**Updated:** December 5, 2026 (overnight build finished).
**Result:** all 12 Phase 1 pieces are built. 82 automated tests pass against a real Postgres database. Nothing has been pushed to GitHub or deployed yet.

Where the code is: the attached `dejafixed.zip` (also in the project files folder `dejafixed/`). It includes the full git history (13 commits).

## What's done and how it was tested

| # | Piece | State | Tested how |
|---|-------|-------|-----------|
| 1 | Database schema + row-level security | Done | 10 tests on real Postgres: each user sees only their own data, users cannot change their own plan, search works |
| 2 | MCP server, 7 tools, check logging | Done | 10 tests with a real MCP client over HTTP (new and older protocol versions), key in header or in the address |
| 3 | GitHub importer (commits, replit.md, .agents/memory) | Done | 5 tests with a simulated GitHub API; re-importing creates no duplicates |
| 4 | Lesson extraction + rule-based fallback | Done | 9 tests: rules for real, AI path with a simulated model, falls back to rules if AI fails |
| 5 | Dashboard (iPad-friendly) | Done | 10 API tests, plus every page opened in headless Chrome at iPad and phone sizes with no errors (screenshots in `docs/screenshots/`) |
| 6 | Alerts engine + weekly digest | Done | 10 tests: all 5 alert kinds, no repeat alerts, digest content, one email per week |
| 7 | Context pack | Done | 3 tests |
| 8 | Push mode via GitHub pull request | Done | 5 tests with simulated GitHub; only DejaFixed's own block in the file is changed |
| 9 | Lovable importer (+ push to Lovable knowledge) | Done | 6 tests with a simulated Lovable MCP server, including the OAuth sign-in flow |
| 10 | Sentry importer | Done | 3 tests with a simulated Sentry API; production errors with a known fix raise an alert |
| 11 | Stripe Checkout (Free, Builder $10/mo or $99/yr, Founding $5/mo) | Done | 6 tests: real webhook signature checks, simulated Stripe API, each event applied once |
| 12 | Demo data | Done | 5 tests: every alert kind and a green/amber/red tool appear; other users untouched |
| - | README, STATUS, DECISIONS | Done | README written for a non-technical reader |

## Needs a live check (could not be tested for real from here)

These were built from each service's official docs and tested with simulated responses.

1. **Supabase for real:** run the schema in a real Supabase project and sign in with email. (Tested on plain Postgres with a stand-in for Supabase's auth parts.)
2. **Replit:** import, publish, and connect as an MCP server with the Authorization header. Confirm Replit Agent lists 7 tools and follows the standing instruction.
3. **GitHub importer and push mode:** run against a real repository with a fine-grained token.
4. **AI lesson extraction:** one import with a real `ANTHROPIC_API_KEY`.
5. **Lovable:** the "Connect Lovable" OAuth approval and the real shape of Lovable's chat history. Lovable's docs say hosted apps may need Lovable to approve their callback address. A manual token fallback exists.
6. **Sentry:** one import with a real token.
7. **Stripe:** test mode end to end (setup script, webhook endpoint, test card 4242...).
8. **Weekly digest email** through Resend with a verified sending domain.
9. **Scheduled jobs on Autoscale** using Supabase pg_cron (README, "Daily alerts").

## What's left / suggested next

- Push the code to `150fairviewlane/dejafixed` (waiting for you to create the repo).
- Do the live checks above, in the order of the README.
- Pre-launch checks from the brief are still open: dejafix.com registration date, USPTO trademark search, buy dejafixed.com.
- Later improvements (not in Phase 1): Pro and Team plans in checkout; a one-click "Add to Replit" install link on the Setup page (Replit supports these); OAuth sign-in for MCP connectors instead of keys in the address; GitHub sign-in instead of pasted tokens; smarter "outdated" detection; embeddings search (pgvector) once full-text search is not enough.

## How to resume or re-run the tests

Copy the project, run `npm install`, start a local Postgres, then `npm test`. Tests create their own database `dejafixed_test`.

---

# Run 2 (overnight Dec 5): harden Phase 1, then Phase 2

Dave asked for a second long unattended run. Order, one piece at a time, each tested before the next:

| # | Piece | State |
|---|-------|-------|
| A1 | Security review and fixes | Done (9 new tests; 91 passing in total) |
| A2 | End-to-end tests | Done (journey test in `npm test`; 21 browser checks via `npm run test:browser`, all passing) |
| A3 | Connection guides: Cursor, Claude, ChatGPT | Done (`docs/CONNECTING.md` + Setup page; Cursor is now Grok Build; Grok added) |
| A4 | Onboarding polish | Done (first-run checklist, one-tap Add to Replit (needs live check), live Connected status) |
| B1 | Semantic search with pgvector | Done (8 tests on real pgvector; Voyage API needs live check) |
| B2 | Team workspaces | Done (11 tests incl. row-level security and Team billing webhooks; Stripe portal seat changes and invite email need live check) |
| B3 | Pro features and pricing extras | Done: autopilot (daily auto-sync, weekly auto-PR), export for all plans, Pro and Founding-yearly prices. 8 tests. Needs live check with real GitHub/Sentry/Lovable |
| - | Refresh STATUS, DECISIONS, README, zip, PDF | Not started |

Resume rule: start at the first row that is not Done. Same rules as run 1: test offline, mark live checks, never push.
