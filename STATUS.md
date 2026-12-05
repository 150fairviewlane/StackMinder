# DejaFixed build status

Resume point for the unattended Phase 1 build. Update after every finished piece.

Workspace: `/home/user/dejafixed` (Claude's container). A copy without `node_modules` is synced to the project files folder `dejafixed/` after each piece. To resume in a fresh container: copy that folder, run `npm install`, start a local Postgres, run `npm test`.

| # | Piece | State | Tests |
|---|-------|-------|-------|
| 1 | Database schema + row-level security | Done | 10 passing (real local Postgres) |
| 2 | MCP server, all tools, check logging | Done | 10 passing (real MCP client over HTTP, both protocol eras) |
| 3 | GitHub importer | Done (needs live check against a real repo) | 5 passing (simulated GitHub API) |
| 4 | Lesson extraction + rule-based fallback | Done (AI path needs live check with a real ANTHROPIC_API_KEY) | 9 passing (rules for real, AI with a simulated model, import runner on real Postgres) |
| 5 | Dashboard (iPad-friendly) | Done (screens checked in a browser at piece 12; Supabase email sign-in needs live check) | 10 passing (API on real Postgres) |
| 6 | Alerts engine + weekly digest | Done (email sending needs live check with Resend) | 10 passing |
| 7 | Context pack | Done | 3 passing |
| 8 | Push mode via GitHub PR | Done (needs live check on a real repo) | 5 passing (simulated GitHub) |
| 9 | Lovable importer | Done (needs live check: OAuth approval and real output fields) | 6 passing (simulated Lovable MCP server) |
| 10 | Sentry importer | Done (needs live check) | 3 passing (simulated Sentry API) |
| 11 | Stripe Checkout | Not started | |
| 12 | Demo data | Not started | |
| - | README, final STATUS, zip, PDF | Not started | |

Next step: piece 11, Stripe Checkout. The dashboard already calls /api/alerts, /api/digest/preview, /api/projects/:id/context-pack, /push, /push-lovable, /import/lovable, /import/sentry and /api/billing*; those routes come with pieces 6 to 11.
