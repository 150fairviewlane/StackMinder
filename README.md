# StackMinder

Your coding playbook and bug memory, shared by all your AI builders. Replit Agent, Claude, ChatGPT, Lovable, Cursor and Claude Code all read and write the same memory through one MCP server.

- **Playbook:** how you like things built (stack, folder layout, naming, look and feel, how payments and sign-in are set up, guardrails). Agents check it at the start of a task and before building something new, so every project comes out consistent, whichever tool built it. Start it in one tap from a ready-made starter, or let StackMinder draft it from your best project. It also grows by itself: when you correct an agent, it offers to save the correction.
- **Bug memory:** when an agent hits an error it has seen before, it gets the fix that already worked, instead of spending credits finding it again.

This guide is written for someone who is not a programmer. Follow the steps in order. It takes about 45 minutes the first time. You will copy and paste a lot; you will not write any code.

**What you need:** a GitHub account, a Supabase account (free plan is fine), a Replit account. Optional: Stripe (payments), Resend (weekly email), an Anthropic API key (smarter lesson extraction).

**Words used below**
- *Secret*: a password-like value the app needs. You add secrets in Replit. Never paste them into code or chat.
- *MCP server*: the "plug" that lets AI tools use StackMinder. Your published app is the MCP server.

---

## Step 1. Create the Supabase project (database and sign-in)

1. Go to supabase.com, sign in, click **New project**.
2. Name it `stackminder`. Choose a strong **database password** and save it in your password manager. You need it in Step 2. Pick the region closest to you (for the East Coast: *East US*). Click **Create new project** and wait about two minutes.
3. Click **Project Settings** (the gear), then **API** (sometimes called *Data API* / *API Keys*). Copy two values into a note:
   - **Project URL** (looks like `https://abcd1234.supabase.co`) → this becomes `SUPABASE_URL`
   - **anon public** key (a long text starting with `eyJ` or `sb_publishable_`) → this becomes `SUPABASE_ANON_KEY`
4. Click the **Connect** button at the top of the page. Choose **Session pooler**. Copy the connection string. Replace `[YOUR-PASSWORD]` with the database password from step 2. This becomes `SUPABASE_DB_URL`.
   *Use the Session pooler, not "Direct connection": Replit can only reach the pooler.*

## Step 2. Create the tables

Pick **one** of these two ways.

**Way A (easiest): let the app do it.** The app creates its tables automatically the first time it starts with `SUPABASE_DB_URL` set (Step 4). Nothing to do now.

**Way B: SQL editor.** In Supabase, click **SQL Editor**, then **New query**. Open the file `db/schema.sql` from this project, copy everything, paste it in, click **Run**. You should see "Success. No rows returned". Running it again later is safe.

*Do not run `db/local/supabase-shim.sql` in Supabase. That file is only for testing on a computer without Supabase.*

## Step 3. Put the code in Replit

1. Make sure the code is in your GitHub repository `150fairviewlane/stackminder` (Claude can push it for you).
2. In Replit, click **Create App** (or **+**), choose **Import from GitHub**, and pick the `stackminder` repository. Replit reads the `.replit` file and knows to run `npm start`.
3. Wait for Replit to finish installing (it runs `npm install` by itself).

## Step 4. Add the secrets

In your Replit app, open **Secrets** (the padlock in the tools list). Add each line below as a new secret: the name on the left, your value on the right.

| Secret name | Value |
|---|---|
| `SUPABASE_DB_URL` | the Session pooler string from Step 1.4 |
| `SUPABASE_URL` | the Project URL from Step 1.3 |
| `SUPABASE_ANON_KEY` | the anon public key from Step 1.3 |
| `APP_URL` | your published address, for example `https://stackminder.replit.app` (you will know it after Step 5; you can come back and fix it) |
| `ENCRYPTION_KEY` | 40 random letters and numbers. Use a password generator. **Never change it later**, or saved GitHub/Lovable/Sentry connections stop working. |
| `CRON_SECRET` | another 40 random letters and numbers |

Optional, add any time later:

| Secret name | What it turns on |
|---|---|
| `ANTHROPIC_API_KEY` | Smarter lesson extraction during imports (uses Claude Haiku, the smallest model, in batches of 20). Without it, simple built-in rules are used. |
| `RESEND_API_KEY`, `DIGEST_FROM_EMAIL` | The Monday digest email (Resend account with your domain verified). |
| `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, the six `STRIPE_PRICE_...` values, `FOUNDING_SPOTS` | Paid plans (Builder, Founding, Pro, Team). See "Turn on payments" below. |
| `VOYAGE_API_KEY` | Smarter search: finds past fixes by meaning, not only by matching words. See "Smarter search" below. |
| `TRUST_PROXY` = `1` | Correct per-visitor rate limits behind Replit's proxy (the default is already 1). |
| `SUPABASE_DB_CA_CERT` | Fully verified database connection. Supabase **Database settings**, **SSL**, download the certificate, open it and paste the whole text. |
| `DEMO_MODE` = `public` | A look-only demo account full of sample saves at `/demo` (visitors can look, not change; reset every night). `true` makes an editable demo for testing only. |

The full list with explanations is in `.env.example`.

Click **Run** once. The console should say `StackMinder is running on port 3000`. If it says it could not connect to the database, re-check `SUPABASE_DB_URL` (password, and that it is the Session pooler string).

## Step 5. Publish

1. Click **Publish** (or **Deploy**). Choose **Autoscale** (cheapest; it sleeps when nobody uses it). *Reserved VM* also works and keeps the daily alerts timer running by itself.
2. Make sure the secrets are included in the deployment (Replit shows them on the publishing screen; add any that are missing).
3. Click **Publish**. When it is live, copy the address (for example `https://stackminder.replit.app`). Put it in the `APP_URL` secret if you have not yet, and publish again.

## Step 6. Let people sign in

1. In Supabase: **Authentication**, then **URL Configuration**.
2. **Site URL**: your published address (same as `APP_URL`).
3. **Redirect URLs**: add your published address, and also `https://YOUR-APP/oauth/authorize**` (the one-tap sign-in page for AI tools), and the Replit preview address if you want to sign in while editing.
4. Optional, nicer on iPad: **Authentication**, **Emails**, **Magic Link** template: add the line `Your code: {{ .Token }}`. Then you can type the 6-digit code on the sign-in page instead of opening the link.
5. Open your published address, type your email, and sign in with the emailed link or code.

## Step 7. Connect StackMinder to Replit (as an MCP server)

**One tap (no key):** add the server address `https://YOUR-APP/mcp` with no header. Replit (and Claude, ChatGPT, Lovable, Grok Build, Claude Code and Codex) will open StackMinder's sign-in page; sign in, press **Allow**, done. The tool gets a key that renews itself and shows as "signed in with one tap" on the Setup page, where you can disconnect it. If a tool doesn't offer sign-in, use a key as below.

1. In StackMinder, open **Setup**, pick the **Replit** tab, and click **Create Replit key**. Copy the key right away (it is shown only once). It starts with `smk_`.
2. In Replit, open **Integrations**, go to the **MCP Servers** pane, click **+ Add MCP server**.
3. **Display name:** `StackMinder`
4. **Server URL:** your published address followed by `/mcp`, for example `https://stackminder.replit.app/mcp`
5. Open **Advanced settings** and add one header:
   - Name: `Authorization`
   - Value: `Bearer smk_...your key...` (the word Bearer, one space, then the key)
6. Click **Test & save**. The connection is available in all your Replit projects.
7. Check it: in any Replit project ask Agent *"List the StackMinder tools you can use."* It should name 9 tools.

### The standing instruction (paste this into Replit)

Replit's tools only help if the agent is told when to use them. In Replit open **Settings**, then **Customization**, then the **Custom instructions** tab, paste the text below exactly, and save. (Custom instructions need the Replit Pro plan. On the Core plan, paste the same text at the top of each project's `replit.md` file instead.)

```
Use StackMinder, my coding playbook and memory:
1. At the start of every task, call get_project_context with this project's name, and follow its playbook in everything you build.
2. Before building a new feature, page, integration or project, call check_playbook and build it the way my playbook says.
3. When any error appears, call find_similar_error with the exact error text BEFORE trying to fix it.
4. After a fix works, call save_lesson (or mark_fix_outcome if you used a remembered fix).
5. When I correct how you built something, ask if I want it saved to my playbook, and if yes call save_rule.
Tell me in one short line when you follow a playbook rule or use a remembered fix.
```

Within a day or two the **Memory check rate** panel on the Overview page shows how often Replit actually checks. If it shows "Fix it", click it: it walks you through stronger wording and other steps.

**Other tools** (Claude, ChatGPT, Lovable, Grok Build/Cursor, Claude Code, Grok): the **Setup** page has a tab for each with the exact steps, and [docs/CONNECTING.md](docs/CONNECTING.md) has the full guide with troubleshooting. Create a separate key for each tool, so the check-rate panel can tell them apart.

---

## Optional extras

### Set up your playbook (one minute)
Open **Playbook** in the dashboard and do one of these, or both:
- **Use a starter:** tap **Use this** on one of 12 ready-made playbooks (Good habits for any project; Replit + Supabase + Stripe; Lovable + Supabase; Bolt + Supabase; Next.js on Vercel; Next.js + Supabase + Stripe; Expo + Supabase; Firebase; Clerk; FastAPI + Postgres; Apps with AI features; Ready to launch). The ones that fit what you picked in the setup wizard come first. You can apply it to all projects or one project, and remove it later.
- **Build it from your best project:** pick a GitHub repository (or a Lovable project) and tap **Draft my playbook**. StackMinder reads the project's setup files (package.json, folder layout, file names, and instruction files such as replit.md, AGENTS.md or CLAUDE.md), not your data, and suggests rules. Untick what you don't want and tap **Keep the ticked rules**. Agents only see rules you keep. With `ANTHROPIC_API_KEY` set, one small AI call (well under a cent) adds habits the file scan can't spot.

You can skip this: the playbook also fills up as you correct your agents.

### Chrome extension (Lovable, Bolt, Replit)
Catches errors in the preview, shows fixes you made before, and saves new fixes on its own. Install and connect: see `extension/README.md`. Once it's in the Chrome Web Store, set `EXTENSION_STORE_URL` so the dashboard shows an "Add to Chrome" button.

### Setup wizard
New accounts open a 4-step wizard (`/#/welcome`) that shows a sample save before anything is connected. People can skip it, and it doesn't show again once they finish.

### Import past fixes
On a project's page, use **From GitHub** (commits, `replit.md`, `.agents/memory`), **From Lovable** or **From Sentry** (or the live sources below). First add the connection on the **Integrations** page:
- GitHub: a fine-grained personal access token with *Contents: read* (add *Contents: write* and *Pull requests: write* if you want push mode).
- Lovable: click **Connect Lovable** and approve.
- Sentry: an auth token with `event:read`, `project:read`, `org:read`, plus your organization and project slugs.

### Watch your live app (Supabase, Vercel, Stripe, GitHub Actions and more)
StackMinder can read real errors from the services your app runs on and tell you when one already has a known fix. Add the connection on **Integrations**, then fill in the project's **Settings**:
- **Supabase:** a personal access token (supabase.com > Account > Access Tokens, starts with `sbp_`) and the project ref (the `xxxx` in `xxxx.supabase.co`). Reads the last 24 hours of API, database, auth and function errors, plus Supabase's security advisor warnings.
- **Vercel:** an access token (vercel.com > Account Settings > Tokens) and the project name (plus team slug if the project is in a team). Reads failed builds and runtime errors.
- **Stripe:** a **restricted** key (`rk_...`) with *read* access to Events, Webhook Endpoints and PaymentIntents. Reads failed webhook deliveries, disabled webhooks and payment errors caused by code (not ordinary card declines). Secret keys work too, but a restricted key is safer.
- **GitHub Actions:** uses your GitHub connection; add *Actions: Read* to the fine-grained token and tick **Watch GitHub Actions** in project settings. Reads failed workflow runs.

More services, same idea (connect on **Integrations**, then switch on in the project's **Settings**):
- **Clerk:** the secret key (`sk_live_...`). Reports sign-ins and sign-ups that fail because of setup (domain, social sign-in, bot protection), not wrong passwords.
- **Resend:** a *Full access* API key (`re_...`, needed to read email status). Reports bounced and failed emails (grouped by subject) and send requests Resend rejected.
- **OpenAI / Anthropic:** an API key each. StackMinder checks the key works and has credit (it only lists models, so no tokens are used) and, with the project's GitHub repo connected, finds retired or soon-retired model names in the code with the official replacement. Runtime errors like rate limits reach StackMinder through the other sources and match the library.
- **Firebase:** paste the service account JSON (Project settings > Service accounts > Generate new private key) and give that account the *Logs Viewer* role in Google Cloud IAM. Reads errors from Cloud Functions, Firestore, Auth and Hosting logs.
- **Cloudflare:** an API token with read access to Workers Observability, Pages, Zone, SSL and Certificates, Zone Settings; then the account ID and/or domain. Reports Worker errors, failed Pages builds, nameservers not switched, SSL "Flexible" (the usual "too many redirects" cause) and inactive certificates.

- **Netlify:** a personal access token (User settings > Applications) and the site name (`myapp.netlify.app`). Reports failed deploys with the error message.
- **Render:** an API key (`rnd_...`, Account settings > API keys) and the service ID (`srv-...`). Reports failed builds, failed starts and failed pre-deploy commands.
- **Railway:** an account, workspace or project token, and the project ID from the project's address (service ID optional). Reports failed and crashed deployments with the last error lines from the log.
- **PostHog:** a personal API key (`phx_...`) with only the *Query Read* scope, the project ID, and the region (US, EU, or your own https address). Reports the browser exceptions your users hit in the last day and how many people hit each.

**Uptime monitors and user bug reports** need no key: each project page has a card **Uptime alerts and user bug reports** with one private address per service. Paste it into **Better Stack** (Integrations > Webhook), **UptimeRobot** (Integrations > Webhook, with the JSON body shown on the card), **Crisp** (Website settings > Advanced > Web hooks, `message:send`), **Intercom** (Developer Hub > Webhooks, `conversation.user.created` and `.replied`) or a **Tally** bug report form (Integrations > Webhooks). Only failures are kept: "back up" alerts are ignored, and chat messages are kept only if they sound like a bug report. Names, emails and phone numbers are never stored. **Make new addresses** on the card retires the old ones.

Use the **Check now** buttons on a project page, or let Pro autopilot check once a day. Errors that match a known fix (yours or the built-in library) become an alert with a **Copy prompt to fix it** button. New errors are saved as open problems.

### Alert inbox (forward failure emails)
Each project can have its own address like `fix-a1b2c3d4@inbox.stackminder.app`. Forward or auto-forward failure emails there (Supabase, Vercel, Netlify, Stripe, GitHub, Sentry, uptime monitors...). No keys needed. To switch it on once for the whole app:
1. Set up an inbound email provider (Resend Inbound recommended; Postmark also works) on a subdomain such as `inbox.stackminder.app`, including its MX record.
2. Point its inbound webhook to `https://YOUR-APP/webhooks/inbound-email/<INBOUND_WEBHOOK_SECRET>`.
3. Set `INBOUND_EMAIL_DOMAIN`, `INBOUND_WEBHOOK_SECRET` and (Resend) `RESEND_INBOUND_SIGNING_SECRET`. Resend also needs `RESEND_API_KEY` to fetch the email body.
Until `INBOUND_EMAIL_DOMAIN` is set, the inbox card says it is not switched on yet.

### Slack and Discord
On **Integrations > Team chat**:
- **Alerts:** live errors with a known fix, fixes that keep failing and errors that keep coming back are posted to a channel (only new ones, each once).
- **Slack saves fixes by itself:** when someone replies "fixed it" (or "that worked", ✅) in a thread that started with an error, StackMinder saves the error and the fix to memory and confirms in the thread. Invite @StackMinder to the channels it should listen to.
- **Discord saves fixes with one action:** right-click (or long-press) the message that says what fixed it > Apps > **Save fix to StackMinder**. (Watching every Discord message would need an always-on bot connection, which Autoscale can't keep.)

Without any setup, people can paste a channel's webhook address (alerts only). For one-tap **Add to Slack / Add to Discord** and saving fixes, create the apps once:
- **Slack:** at api.slack.com/apps, "Create New App" > "From a manifest", paste `docs/slack-app-manifest.yml` (replace YOUR-APP). Set `SLACK_CLIENT_ID`, `SLACK_CLIENT_SECRET`, `SLACK_SIGNING_SECRET`. Turn on public distribution so other workspaces can connect.
- **Discord:** at discord.com/developers/applications, create an application. Under OAuth2 add the redirect `https://YOUR-APP/oauth/discord/callback`; under General Information set the Interactions Endpoint URL to `https://YOUR-APP/webhooks/discord/interactions`. Set `DISCORD_CLIENT_ID`, `DISCORD_CLIENT_SECRET`, `DISCORD_PUBLIC_KEY`, then run `DISCORD_BOT_TOKEN=... npm run discord:register` once to create the command.

### Built-in fixes library
About 130 common errors that vibe coders hit (Supabase row-level security, Stripe webhooks, CORS, env vars, Vercel builds, OpenAI limits, Git...) ship with the app, so a brand-new account already gets answers. Agents see library answers marked as "from the StackMinder library"; when one works it is saved into the person's own memory. The library loads itself on every start (`src/library/fixes.ts`).

### Growth features
- **Free Stack Health Check** at `/check` (no sign-up): paste a public GitHub repo, and optionally a domain and a Supabase address with its public key. In under a minute it grades the app A to F: committed secrets and .env files, retired AI models, tables without row-level security, open write policies, the secret Supabase key in browser code, open Firebase rules, tables anyone can read, Resend's test sender, missing SPF/DMARC/DKIM. Nothing is stored and secrets are never shown. Limits: 5 checks per hour per visitor, 300 per hour in total. Set `HEALTHCHECK_GITHUB_TOKEN` (a fine-grained token with no repository access, only public reads) so the check isn't limited to GitHub's 60 anonymous requests an hour.
- **Saves card:** Overview > "Make my Saves card" makes an image of the month (repeat bugs stopped, estimated hours saved, playbook uses, fixes remembered) at 1200x675 for X and LinkedIn and 1080x1080 for Reddit, with the person's invite link printed on it, plus a public page `/s/<code>` that shows a large preview when the link is posted. Hours saved assumes `MINUTES_PER_SAVE` (default 30) per repeat bug; DECISIONS.md (Run 7) explains the figure.
- **Invites:** Account > "Invite friends". Each friend who joins through the link and connects an AI tool (and gets a first answer) earns the inviter one free month: a Stripe credit worth one month of their plan if they pay, otherwise 30 days of Builder. Up to 12 a year. Rewards are checked when the inviter opens Account and once a day.
- **Community fix library:** opt-in under Account. Shared fixes are scrubbed (secrets, emails, links to the app, repository and project names) and an error is only shown once 3 different builders have hit it (`COMMUNITY_MIN_BUILDERS`, never below 3). Agents see them as "From the StackMinder community (anonymous): 1,200 builders hit this...".

### Privacy, terms and account deletion
`/privacy` and `/terms` are **drafts** with [bracketed] placeholders. Have them reviewed by a lawyer and fill in your company details before launch. **Account > Delete my account** cancels any subscription and deletes everything. Set `SUPABASE_SERVICE_ROLE_KEY` so deletion goes through Supabase's admin API (without it, the database user is deleted directly, which also works on Supabase).

### Secrets are hidden before saving
Everything saved (lessons, rules, imports, fix notes, playbook drafts) is scanned first. API keys, tokens, passwords in database addresses, card numbers, emails and phone numbers are replaced with `[REDACTED:kind]`.

### Push lessons into your project files
On a project's page, **Push lessons into the project** opens a GitHub pull request that adds your lessons to `replit.md`, `AGENTS.md` or `CLAUDE.md`. Nothing changes until you merge it on GitHub. For Lovable it updates project knowledge.

### Daily alerts and the Monday digest on Autoscale
With Autoscale the app sleeps, so its hourly timer is not reliable. Let Supabase wake it instead:
1. Supabase: **Database**, **Extensions**: turn on `pg_cron` and `pg_net`.
2. **SQL Editor**, new query, paste this (replace the address and `YOUR_CRON_SECRET`), **Run**:
```sql
select cron.schedule('stackminder-alerts', '0 11 * * *', $$
  select net.http_post(url := 'https://stackminder.replit.app/internal/cron?task=alerts',
                       headers := jsonb_build_object('Authorization', 'Bearer YOUR_CRON_SECRET'));
$$);
select cron.schedule('stackminder-digest', '0 13 * * 1', $$
  select net.http_post(url := 'https://stackminder.replit.app/internal/cron?task=digest',
                       headers := jsonb_build_object('Authorization', 'Bearer YOUR_CRON_SECRET'));
$$);
select cron.schedule('stackminder-autopilot', '0 9 * * *', $$
  select net.http_post(url := 'https://stackminder.replit.app/internal/cron?task=autopilot',
                       headers := jsonb_build_object('Authorization', 'Bearer YOUR_CRON_SECRET'));
$$);
```
Times are UTC: autopilot (Pro auto-sync and auto-PRs) at 4 or 5 AM Eastern, alerts at 6 or 7 AM Eastern daily, digest Mondays at 8 or 9 AM Eastern. Each job checks what is due, so a repeat call is harmless.

### Turn on payments (Stripe)
1. In Stripe, stay in **Test mode** first. Copy the secret key (`sk_test_...`) into the `STRIPE_SECRET_KEY` secret.
2. In the Replit **Shell**, run `npm run stripe:setup`. It creates the products and six prices (Builder $10/mo, Builder $99/yr, Founding $5/mo, Founding $49/yr, Pro $29/mo, Team $15 per seat per month) and prints six `STRIPE_PRICE_...` lines. Add them as secrets. (Skip `STRIPE_PRICE_FOUNDING_YEARLY` if you don't want to offer a yearly Founding price.)
3. Stripe **Developers**, **Webhooks**, **Add endpoint**: URL `https://<your address>/webhooks/stripe`, events `checkout.session.completed`, `customer.subscription.created`, `customer.subscription.updated`, `customer.subscription.deleted`. Copy its signing secret (`whsec_...`) into `STRIPE_WEBHOOK_SECRET`.
4. Optional: `FOUNDING_SPOTS` = `100` to stop selling Founding after 100 subscribers.
4b. Stripe **Settings**, **Billing**, **Customer portal**: turn on "Customers can switch plans" (so people can move from Builder to Pro) and "Customers can update quantities" (so team owners can add seats). Add all four products to the portal.
5. Publish again, then on the **Account** page buy each plan with the test card `4242 4242 4242 4242`. When it all works, repeat with live keys.

### Teams
Anyone can create a team on the **Team** page. To invite people, the team owner buys the Team plan ($15 per person per month, at least 2 seats). Invites go by email through Resend when it is set up; the invite link is always shown on screen too, so you can send it yourself. On a project's settings, **Who can see this project** shares it with a team. Only shared projects are visible to teammates: personal projects, keys and connections stay private.

### Pro autopilot
On Pro (or Team), each project's page has an **Autopilot** card:
- **Import new history every day** from GitHub, Sentry and Lovable (whichever you connected).
- **Open a lessons pull request every week** for `replit.md`, `AGENTS.md` or `CLAUDE.md`. Nothing changes until you merge it, and no pull request is opened when nothing is new.
On Autoscale, add the `stackminder-autopilot` schedule above. On Reserved VM it runs by itself.

### Smarter search (optional)
By default StackMinder finds past fixes by matching words in the error. With `VOYAGE_API_KEY` set, it also finds fixes that mean the same thing in different words ("login keeps looping" finds "session cookie expired"). Get a key at voyageai.com (it has a free allowance; normal use costs pennies). Supabase already has the needed `vector` extension, and the app turns it on by itself. Lesson text and search text are sent to Voyage when this is on.

### Export
Everyone, on every plan, can download all their memory from the **Account** page as JSON or Markdown.

### Demo data
`npm run db:seed-demo` (in the Replit Shell) creates or resets a demo account with three sample projects and a sample team. With `DEMO_MODE=true` it is created automatically.

---

## Launch checklist and live checks
See [docs/DEPLOY.md](docs/DEPLOY.md): the launch order, every secret, and `npm run live:check`, which tests the deployed app and each connected service with real keys.

## For developers

- Node.js 22 + TypeScript (run directly with `tsx`, no build step), Express 5, MCP TypeScript SDK v2 (Streamable HTTP, stateless), Postgres via `pg`, Supabase Auth on the dashboard, plain JavaScript dashboard in `public/`.
- Row-level security is enforced on every request: the server switches to the `authenticated` role with the user's id for each transaction (`src/db.ts`).
- `npm test` runs 120 tests against a real local Postgres (set `TEST_DATABASE_URL`, default `postgresql://postgres@localhost:5432/stackminder_test`). The semantic search tests need the pgvector extension in that Postgres (for example `apt install postgresql-16-pgvector`). `npm run typecheck` checks types. `npm run test:browser` starts the app with demo data and checks every page in headless Chrome at iPad and phone sizes (needs Chrome; set `CHROME_PATH` if it is not at `/usr/bin/google-chrome`).
- The app applies `db/schema.sql` (and `db/vector.sql` when pgvector is available) on every start, under an advisory lock. Both files are safe to run again.
- Layout: `db/` schema, `src/mcp` MCP tools, `src/core` memory and search, `src/importers` GitHub/Lovable/Sentry, `src/extraction` lesson extraction, `src/alerts` alerts and digest, `src/packs` context pack and push mode, `src/billing` Stripe, `src/api` dashboard API, `src/demo` demo data, `src/teams` team workspaces, `src/search` semantic search, `src/automation` Pro autopilot, `src/security` rate limits and headers.
- Every judgment call is written down in `DECISIONS.md`. Progress and what still needs a live check is in `STATUS.md`.
