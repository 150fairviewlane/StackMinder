# Connecting your AI tools to StackMinder

Checked against each product's own help pages on **December 5, 2026** (Codex and one-tap sign-in added December 6). These products change their menus often. If a step does not match what you see, look for the words "MCP", "Connectors" or "Custom connector".

Every tool needs two things:
1. **A connection.** Create one key per tool on StackMinder's **Setup** page. Each key is shown once. Use a separate key for each tool, so the check-rate panel can tell them apart and you can disconnect one without touching the others.
2. **The standing instruction.** Paste it once, so the agent checks your playbook and memory at the right moments:

```
Use StackMinder, my coding playbook and memory:
1. At the start of every task, call get_project_context with this project's name, and follow its playbook in everything you build.
2. Before building a new feature, page, integration or project, call check_playbook and build it the way my playbook says.
3. When any error appears, call find_similar_error with the exact error text BEFORE trying to fix it.
4. After a fix works, call save_lesson (or mark_fix_outcome if you used a remembered fix).
5. When I correct how you built something, ask if I want it saved to my playbook, and if yes call save_rule.
Tell me in one short line when you follow a playbook rule or use a remembered fix.
```

Below, `https://YOUR-APP/mcp` means your published address plus `/mcp` (the Setup page shows it filled in), and `dfx_...` is your key.

**Easiest: one tap, no key.** Replit, Claude, ChatGPT, Lovable, Grok Build, Claude Code and Codex can sign in to StackMinder themselves. Add the plain address `https://YOUR-APP/mcp`, choose OAuth (or leave authentication on its default), and when a StackMinder page opens, tap **Allow**. Nothing to copy. The connection renews itself and appears on the Setup page as "signed in with one tap", where you can disconnect it. One-tap steps for each tool are on the Setup page (shown by default; "Use a key instead" shows the key steps below). **Needs a live check** with each tool.

**Two ways to send a key (if you don't use one tap).** Tools that let you add a header (Replit, Grok Build/Cursor, Claude Code) send `Authorization: Bearer dfx_...`. Tools that only take an address (Claude, ChatGPT, Lovable, Grok) use the address with the key on the end: `https://YOUR-APP/mcp/dfx_...`. Treat that whole address like a password.

---

## Replit
See README Step 7. Integrations > MCP Servers > **+ Add MCP server**, Server URL `https://YOUR-APP/mcp`, under **Advanced settings** add header `Authorization` = `Bearer dfx_...`, **Test & save**. Instruction: Settings > Customization > **Custom instructions** (Pro plan), or the top of `replit.md`.

## Claude (claude.ai, Claude Desktop, and the iPhone/iPad app)
1. On claude.ai or in the desktop app: **Customize > Connectors > Add custom connector**.
2. Name: `StackMinder`. Remote MCP server URL: the address with your Claude key on the end (`https://YOUR-APP/mcp/dfx_...`).
3. Authentication: **No sign-in**. Click **Add**.
4. In a chat: **+ > Connectors**, make sure StackMinder is on.
5. Instruction: click your initials > **Settings > Your Claude > Instructions** (every chat), or a Project's instructions.

Notes:
- Free plan: one custom connector. Pro, Max, Team and Enterprise: more. On Team/Enterprise an Owner adds it under Organization settings > Connectors first.
- Connectors added on the web also work in the mobile apps, because Claude connects from Anthropic's servers.
- Some accounts show a **Request headers** section (beta). If you have it you may use the plain address `https://YOUR-APP/mcp` and add header `authorization` = `Bearer dfx_...` instead.
- Claude asks before running tools the first time. Reading memory is marked read-only, so "Always allow" is safe for `get_project_context`, `check_playbook`, `find_similar_error`, `list_rules` and `list_projects`.

## ChatGPT
1. On the web, open **chatgpt.com/plugins**, click **+**, then **Add custom MCP server**.
2. Name: `StackMinder`. Server URL: the address with your ChatGPT key on the end.
3. Authentication: **No authentication**. Accept the warning, click **Create as a plugin**, then install it.
4. In a chat, type **@** and choose StackMinder. ChatGPT treats tools that are not read-only as "write actions" and asks first; saving a lesson will ask, reading memory will not.
5. Instruction: **Settings > Personalization > Custom instructions**, or a Project's instructions. *(The custom-instructions help page could not be loaded on Dec 5; confirm the menu name.)*

Notes: workspace admins can block custom MCP servers on Business/Enterprise. **Needs a live check:** plan availability on personal accounts.

## Lovable (as a chat connector)
This is separate from StackMinder's Lovable *importer* (Integrations page), which reads your Lovable history.
1. In Lovable: **Connectors > Add custom > MCP server**.
2. Server name: `StackMinder`. Keep **Direct connection**.
3. Server URL: the address with your Lovable key on the end. Authentication: **No authentication**. Click **Add server**.
4. Instruction: Project settings > **Knowledge**. Or let StackMinder write it with push mode (project page > Lovable knowledge).

Lovable runs read-only tools without asking and asks before others. Connections are personal and are not part of your published app.

## Grok Build (formerly Cursor)
Cursor was renamed Grok Build on November 30, 2026; settings files still use the `.cursor` folder.
1. Open **Customize** in the sidebar > MCP, or edit `~/.cursor/mcp.json` (all projects) or `.cursor/mcp.json` (one project):
```json
{
  "mcpServers": {
    "stackminder": {
      "url": "https://YOUR-APP/mcp",
      "headers": { "Authorization": "Bearer dfx_..." }
    }
  }
}
```
   To keep the key out of a project file, use `"Bearer ${env:STACKMINDER_KEY}"` and set `STACKMINDER_KEY` in your environment.
2. Instruction: **Customize > Rules > User Rules** (every project), or an `AGENTS.md` file at the top of the project.

## Claude Code
```bash
claude mcp add --transport http --scope user stackminder https://YOUR-APP/mcp --header "Authorization: Bearer dfx_..."
claude mcp list
```
Instruction: `~/.claude/CLAUDE.md` (every project) or the project's `CLAUDE.md`. Push mode can also write lessons into `CLAUDE.md` through a pull request.

## Codex (app, command line and editor extension)
One tap:
```bash
codex mcp add stackminder --url https://YOUR-APP/mcp
codex mcp login stackminder
```
With a key instead, add to `~/.codex/config.toml`:
```toml
[mcp_servers.stackminder]
url = "https://YOUR-APP/mcp"
bearer_token_env_var = "STACKMINDER_KEY"
```
and set `export STACKMINDER_KEY=dfx_...` in your shell profile. The Codex app, CLI and IDE extension share this file, so set it up once. Type `/mcp` in Codex to check. Instruction: `~/.codex/AGENTS.md` (every project) or the project's `AGENTS.md`. Push mode can write lessons into `AGENTS.md`.

## Grok (chat)
1. Open **grok.com/connectors**, click **New Connector**, then **Custom**.
2. MCP server URL: the address with your Grok key on the end.
3. Instruction: Grok's custom instructions, or paste it at the start of a chat. On Grok Business/Enterprise an admin must add the connector first.

## Tools without MCP (Gemini and any chat)
Open the project in StackMinder and tap **Copy context pack**, then paste it at the start of a chat. It holds the project's rules and its most useful lessons.

---

## Troubleshooting

| What you see | What to do |
|---|---|
| One-tap sign-in page says "can't use this sign-in link" | The tool sent an address StackMinder doesn't accept. Remove the connector and add it again with exactly `https://YOUR-APP/mcp`. If it persists, use a key instead. |
| "401" or "invalid key" | The key was removed or mistyped. Create a new key on Setup and paste it again. With a header, check it reads `Bearer ` (with a space) before the key. |
| "429" / "too many requests" | The tool is calling StackMinder in a loop. It recovers by itself within a minute. If it keeps happening, re-paste the standing instruction (it says to check only at three moments). |
| Tool connects but never checks memory | Look at the check-rate panel and use **Fix it**: stronger wording, push mode, context pack. |
| Lessons show up in the wrong project | Agents pass the project name. Use the same name everywhere, or rename the project in StackMinder to match. |
| The address with the key leaked | Remove that key on Setup. Every other tool keeps working. |
