# StackMinder launch kit

Everything you need to post StackMinder on Product Hunt, X and Reddit, and to record a short demo video. Copy each piece as it is or change the words to sound like you. Things to fill in are marked [like this].

**The one-line pitch:** *Your AI coding tools forget the bugs they already fixed. StackMinder remembers, across every tool and every project.*

**Who it's for:** people who build apps with Replit, Lovable, Claude, ChatGPT or Cursor, especially people who aren't professional programmers and pay for every wasted agent run.

**The three things to say every time:**

1. **It stops repeat bugs.** When an agent hits an error you've fixed before, in any project and in any tool, it gets the fix that worked instead of spending credits finding it again.
2. **It keeps your projects consistent.** Your playbook (your stack, layout, look and feel, how payments are set up) goes to every tool, so everything is built your way.
3. **It watches your whole stack, not just your editor.** Errors from Supabase, Vercel, Stripe, Netlify, PostHog, uptime monitors and even your users' bug reports get matched to fixes you already know.

**Proof to show:** the "repeat bugs stopped" counter, a Saves card, and the demo at `stackminder.app/demo`.

---

## 1. Product Hunt

Product Hunt's limits (from its help center, December 2026): name up to 40 characters, tagline up to 60, description up to 500, up to 3 launch tags, a maker comment up to 5,000 characters, and gallery images at 1270×760 (at least 1, with 3 or more suggested). A launch goes live at midnight Pacific time and runs all day. You can schedule it up to 30 days ahead.

**Name:** StackMinder

**Tagline** (pick one):

- Your AI coding tools stop repeating bugs you already fixed *(58 characters)*
- Never fix the same bug twice, in any AI coding tool *(51)*
- Memory for your whole stack, shared by every AI builder *(55)*

**Description** *(475 characters)*:

> AI coding agents forget. Fix a Supabase error in one project, and next week Replit or Lovable burns credits solving it again. StackMinder is one memory that every AI tool you build with can use: Replit, Lovable, Claude, ChatGPT, Cursor and more. Agents check it before fixing an error and save what worked. It also keeps your playbook, so every project is built your way, and it watches Supabase, Vercel, Stripe and others for errors you've fixed before. Free for 3 projects.

**Launch tags (3):** Developer Tools, Artificial Intelligence, No-Code

**Links:** website `https://stackminder.app`, demo `https://stackminder.app/demo`

**Gallery** (ready-made 1270×760 images are in the `launch-kit` folder next to this PDF, and in `docs/launch-kit/` in the code):

1. `ph-1-never-twice.png`: "Never fix the same bug twice", with the Overview and its counter.
2. `ph-2-every-tool.png`: "One memory for every AI tool you build with", with the Setup page and one-tap connect.
3. `ph-3-playbook.png`: "Every tool builds it your way", with the Playbook page.
4. `ph-4-whole-stack.png`: "Watches your whole stack", with the list of sources.
5. `ph-5-saves-card.png`: "See what it saved you", with the Saves card.

Put the demo video (section 2) first in the gallery if you record it. The images use the demo account; once real people use StackMinder, retake image 4 with a project that has several services connected.

![Gallery 1](launch-kit/ph-1-never-twice.png)
![Gallery 2](launch-kit/ph-2-every-tool.png)
![Gallery 3](launch-kit/ph-3-playbook.png)
![Gallery 4](launch-kit/ph-4-whole-stack.png)
![Gallery 5](launch-kit/ph-5-saves-card.png)

**Maker comment** (post it as soon as the launch goes live; about 1,700 characters):

> Hi Product Hunt! I'm [Dave], and I build apps with AI tools on my iPad.
>
> Here's what kept happening to me: I'd fix a tricky bug in one project (say, a Supabase row-level security error, or a Stripe webhook that never arrived), and a week later a different project would hit the same thing. The agent had no idea. It spent 20 minutes and a pile of credits rediscovering a fix I already had. Switch from Replit to Lovable or Claude and it's even worse, because none of them share what they learned.
>
> So I built StackMinder: one memory that all your AI builders share.
>
> **How it works**
> - Connect your tools with one tap (Replit, Lovable, Claude, ChatGPT, Cursor, Claude Code, Codex). No code.
> - When an agent hits an error, it checks StackMinder first. If you fixed it before, in any project and any tool, it gets the fix that worked.
> - After a fix works, the agent saves it. Your memory grows by itself.
> - Your **playbook** (stack, layout, how you set up payments and sign-in) goes to every tool, so all your projects are built the same way.
> - It also watches Supabase, Vercel, Stripe, Netlify, PostHog, uptime monitors and your users' bug reports, and tells you when a live error is one you've already solved.
>
> Secrets and customer emails are removed before anything is saved, and you can export or delete everything at any time.
>
> **Try it without signing up:** stackminder.app/demo
>
> It's free for 3 projects. Builder is $10/month, and Founding members get Builder for $5/month for life. [Optional: Product Hunt visitors get the Founding price until (date).]
>
> I'd love your honest feedback on one thing: **what's the bug your AI tools keep re-fixing?** I want StackMinder's built-in library to catch the most common ones on day one.

**Launch day plan** (times in Eastern):

- **The day before:** schedule the launch. Line up 10 to 20 people who will actually try it and leave a real comment. Ask them to try it, not to upvote: Product Hunt penalizes vote-begging.
- **3:01 AM (midnight Pacific):** the launch is live. Post the maker comment right away, or schedule it.
- **8 AM:** post on X (section 3). Then email or DM your list with a link to the launch.
- **Every hour or two until evening:** reply to every comment within an hour. Questions are the best thing a launch can get.
- **Next day:** thank everyone, and reply to late comments.

---

## 2. Demo video script (about 75 seconds)

Record it on the iPad: screen recording plus voice. Use the demo account so no real data shows. Keep each shot short. Captions matter more than the voice, because most people watch with the sound off.

| Time | On screen | Say (and show as a caption) |
|---|---|---|
| 0:00–0:06 | A Replit agent hits an error: `new row violates row-level security policy`. | "My AI agent just hit an error I fixed three weeks ago, in a different app." |
| 0:06–0:12 | The agent starts guessing, and a credits counter goes up (or a "thinking…" spinner). | "Normally it spends twenty minutes and my credits figuring it out again." |
| 0:12–0:22 | Same error, but the agent calls `find_similar_error` and shows "Found a fix you used in Postcard App on Nov 18…", then applies it. | "With StackMinder, it checks my memory first, finds the fix that worked, and applies it. Done." |
| 0:22–0:32 | StackMinder's Setup page: tap Lovable, then Claude, showing "One tap, no key". | "It works with Replit, Lovable, Claude, ChatGPT and Cursor: one shared memory, connected in one tap." |
| 0:32–0:44 | The Playbook page, then a new Lovable project being built with the same layout and Stripe setup. | "It also keeps my playbook: how I like things built. So every project comes out consistent, whichever tool built it." |
| 0:44–0:56 | A project page: Supabase, Vercel and Stripe connected, and a "Heads up: this live error has a known fix" alert with "Copy fix prompt". | "And it watches my live apps. When Supabase or Stripe throws an error I've solved before, it tells me the fix." |
| 0:56–1:06 | The Overview counter ("26 repeat bugs stopped"), then the Saves card. | "This month it stopped 26 repeat bugs. That's real time and real credits." |
| 1:06–1:15 | The StackMinder logo, with "stackminder.app: free for 3 projects. Try the demo, no sign-up." | "StackMinder. Never fix the same bug twice." |

**Tips:**
- Before recording, set the iPad to Do Not Disturb, hide the bookmarks bar, and raise the text size one step.
- Speed up any waiting. Nothing on screen should sit still for more than 2 seconds.
- Make two cuts: this 75-second one for Product Hunt and the website, and a 30-second one (shots 1, 3, 4 and 8) for X and Reddit.

---

## 3. X (Twitter)

**Launch thread** (post at 8 AM Eastern on launch day; attach the 30-second video or `ph-1-never-twice.png` to the first post):

> 1/ My AI coding agents kept re-fixing bugs I'd already fixed. Different project, different tool, same error, same 20 minutes of credits gone.
>
> So I built StackMinder: one memory that every AI builder shares. Live on Product Hunt today 👇 [link]

> 2/ How it works: when Replit, Lovable, Claude, ChatGPT or Cursor hits an error, it checks StackMinder first. If you fixed it before, anywhere, it gets the fix that worked. After a fix works, it saves it. No code. Connect in one tap.

> 3/ It also keeps your playbook (your stack, folder layout, how you do payments and sign-in), so every project is built your way, whichever tool you're in that day.

> 4/ And it watches your live apps: Supabase, Vercel, Stripe, Netlify, PostHog, uptime monitors, even your users' bug reports. If a live error is one you've solved, you get the fix.

> 5/ Free for 3 projects. Try the demo without signing up: stackminder.app/demo
>
> What's the bug your AI keeps re-fixing? I'm adding the common ones to the built-in library.

**Standalone posts for the weeks after launch** (one every few days, each with a screenshot):

- "Your AI agent doesn't remember last Tuesday. StackMinder does. [Saves card image]"
- "The #1 repeat bug I see from Lovable and Replit builders: Supabase 'new row violates row-level security policy'. StackMinder's library has the fix on day one, before you've saved anything. What's #2?"
- "Hot take: the best prompt is the one your agent already used successfully last week. [Overview screenshot]"
- "Built 4 apps with 3 different AI tools this month. They all look like the same developer made them, because they all read the same playbook. [Playbook screenshot]"
- "Shipped: StackMinder now reads bug reports from Crisp, Intercom and Tally. When a user says 'checkout is broken', it checks whether you've fixed that before. Names and emails are never stored."

**Tag** @Replit, @Lovable and @AnthropicAI only in posts that show their product being used. Don't tag them in every post.

---

## 4. Reddit

Reddit punishes advertising, so write like a builder sharing something, not like a company. Before you post, read each subreddit's rules and pinned posts. I couldn't verify the current rules for r/vibecoding, r/replit, r/lovable or r/ClaudeAI. A common guideline is at most one post about your own product per subreddit a month, plus a lot of helpful comments in between. Reply to every comment.

**r/SideProject** (self-promotion is welcome there):

> **Title:** I built a shared memory for AI coding tools so they stop re-fixing the same bugs
>
> I build apps on my iPad with Replit, Lovable and Claude. The thing that drove me nuts: I'd fix a Supabase RLS error in one app, and two weeks later another app (or another AI tool) would hit the same error and burn 20 minutes rediscovering the fix.
>
> So I built StackMinder. It's an MCP server that all your AI tools connect to (one tap in most of them). When an agent hits an error, it checks your memory first. If you've fixed it before, in any project or tool, it gets the fix that worked. After a fix works, it saves it.
>
> It also keeps a "playbook" of how you like things built, so every tool builds the same way, and it can watch Supabase, Vercel, Stripe and others for errors you've already solved.
>
> Free for 3 projects, and there's a no-signup demo: stackminder.app/demo
>
> Stack, for the curious: Node + TypeScript, Postgres with row-level security on Supabase, pgvector for search by meaning, and it runs on Replit.
>
> I'd really like feedback on setup: was anything confusing?

**r/vibecoding, r/replit, r/lovable, r/ClaudeAI** (only if the rules allow it; otherwise use their weekly "show your project" threads). Lead with the problem and a useful tip, and mention the tool at the end:

> **Title:** The 5 bugs my AI agents kept re-fixing across projects (and the fixes)
>
> After a few months of building with [Lovable/Replit/Claude], I noticed the same errors coming back in different projects. Here are the five that cost me the most, with the fix that finally worked:
>
> 1. **`new row violates row-level security policy`** (Supabase): add an INSERT policy for `authenticated` with `check (user_id = auth.uid())`, and make sure the insert sends user_id. Don't turn RLS off.
> 2. **Stripe webhook "No signatures found"**: pass the *raw* request body to `constructEvent`, not the parsed JSON (Express: `express.raw` on the webhook route only).
> 3. **CORS error calling your own API**: allow your exact site origin on the server, including the preview address.
> 4. **"Too many redirects" behind Cloudflare**: set SSL to Full (strict), not Flexible.
> 5. **Blank page after deploy (404 on refresh)**: single-page apps need every path to serve index.html (a rewrite rule).
>
> I got tired of agents rediscovering these, so I built a small tool that gives every AI tool a shared memory of fixes (StackMinder, free for 3 projects). Happy to answer questions about any of these errors either way.

**r/SaaS or r/indiehackers** (after launch, as a story):

> **Title:** What I learned launching a tool for non-programmer vibe coders
>
> [Write this after launch: real numbers from the Insights page (sign-ups, how many connected a tool, how many got their first saved bug), what confused people during setup, and what you changed.]

---

## 5. Before launch day

- [ ] The live site passes `npm run live:check`.
- [ ] `DEMO_MODE=public`, and `stackminder.app/demo` looks good on a phone.
- [ ] Insights (`ADMIN_EMAILS` set to your email) shows your own test sign-up.
- [ ] Publish 2 or 3 of your own playbooks at `/p`, so the gallery isn't empty when people click.
- [ ] Turn on your badge and put it in a public README.
- [ ] Record the demo video (both cuts).
- [ ] Schedule the Product Hunt launch, and have the X thread drafted.
- [ ] Line up 10 to 20 real testers for launch morning.
- [ ] Watch the Insights setup funnel on launch day. The biggest "stopped here" number is the first thing to fix.
