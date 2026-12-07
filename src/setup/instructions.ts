// Copy-ready setup text for each AI tool. The "standing instruction" is the
// one block a user pastes once per tool so the agent checks the playbook and
// memory at the right moments. (Tools that read MCP server instructions get
// the same guidance automatically; the pasted block makes it stick everywhere.) "strong" wording is used when the check rate is low.

export type ToolId = 'replit' | 'claude' | 'chatgpt' | 'lovable' | 'cursor' | 'claude-code' | 'codex' | 'grok' | 'other';

export const STANDARD_INSTRUCTION = `Use StackMinder, my coding playbook and memory:
1. At the start of every task, call get_project_context with this project's name, and follow its playbook in everything you build.
2. Before building a new feature, page, integration or project, call check_playbook and build it the way my playbook says.
3. When any error appears, call find_similar_error with the exact error text BEFORE trying to fix it.
4. After a fix works, call save_lesson (or mark_fix_outcome if you used a remembered fix).
5. When I correct how you built something, ask if I want it saved to my playbook, and if yes call save_rule.
Tell me in one short line when you follow a playbook rule or use a remembered fix.`;

export const STRONG_INSTRUCTION = `IMPORTANT, ALWAYS FOLLOW: This workspace uses StackMinder as its coding playbook and memory.
- Your FIRST action on every new task is get_project_context for this project. Do not skip it. Follow the playbook it returns.
- Before you build any new feature, page, integration or project, call check_playbook. Do not start building before checking.
- Whenever you see an error, failed build or failed test, your NEXT action is find_similar_error with the exact error text. Do not attempt a fix before checking.
- When a fix works, call save_lesson before you finish the task. If you used a remembered fix, call mark_fix_outcome.
- When I correct your approach, ask whether to save it to my playbook, and call save_rule if I agree.
- Say in one short line whenever you follow a playbook rule or use a remembered fix.
These checks are required. Do not call StackMinder at other times.`;

export interface ToolSetup {
  id: ToolId;
  name: string;
  /**
   * One-tap sign-in: the tool opens a StackMinder approval page and nobody
   * copies a key. Present for tools whose MCP support includes OAuth.
   */
  oauth?: string[];
  /** How StackMinder connects with a personal key (fallback, or the only way). */
  connect: string[];
  /** Where to paste the standing instruction. */
  instructionWhere: string;
  usesUrlKey: boolean;
}

export function toolSetups(mcpUrl: string): ToolSetup[] {
  return [
    {
      id: 'replit',
      name: 'Replit',
      usesUrlKey: false,
      oauth: [
        'In Replit, open Integrations, go to the MCP Servers pane and click "+ Add MCP server".',
        `Display name: StackMinder. Server URL: ${mcpUrl}`,
        'Click "Test & save". Replit opens a StackMinder page: tap Allow. That is it, no key to copy.',
      ],
      connect: [
        'In Replit, open Integrations, go to the MCP Servers pane and click "+ Add MCP server".',
        'Display name: StackMinder.',
        `Server URL: ${mcpUrl}`,
        'Open "Advanced settings" and add a header. Name: Authorization. Value: Bearer YOUR_KEY (the Replit key from step 1, with the word Bearer and a space in front).',
        'Click "Test & save". It works in all your Replit projects. Then ask Replit Agent: "List the StackMinder tools you can use." It should name 9 tools.',
      ],
      instructionWhere:
        'Replit (Pro plan): open Settings, then Customization, then the "Custom instructions" tab, paste it and save. It applies to every new project. On the Core plan, paste it at the top of each project\'s replit.md instead.',
    },
    {
      id: 'claude',
      name: 'Claude',
      usesUrlKey: true,
      oauth: [
        'On claude.ai (web or desktop app), open Customize, then Connectors, and click "Add custom connector".',
        `Name: StackMinder. Remote MCP server URL: ${mcpUrl}`,
        'Click Add, then Connect. A StackMinder page opens: tap Allow. It then works in the Claude iPhone and iPad apps too.',
      ],
      connect: [
        'On claude.ai (web or desktop app), open Customize, then Connectors, and click "Add custom connector".',
        'Name: StackMinder.',
        `Remote MCP server URL: ${mcpUrl}/YOUR_KEY (copy the full address shown next to your Claude key).`,
        'Authentication: choose "No sign-in" (the key is already inside the address). Click Add.',
        'In a chat, click + then Connectors and make sure StackMinder is on. It also works in the Claude iPhone and iPad apps once added on the web.',
      ],
      instructionWhere:
        'Claude: click your initials, then Settings, then "Your Claude", and paste it under Instructions (applies to every chat). Or paste it into a Project\'s instructions.',
    },
    {
      id: 'chatgpt',
      name: 'ChatGPT',
      usesUrlKey: true,
      oauth: [
        'In ChatGPT on the web, open chatgpt.com/plugins, click +, then "Add custom MCP server".',
        `Name: StackMinder. Server URL: ${mcpUrl}. Authentication: OAuth.`,
        'Create it, then install it. A StackMinder page opens: tap Allow.',
      ],
      connect: [
        'In ChatGPT on the web, open chatgpt.com/plugins, click +, then "Add custom MCP server".',
        'Name: StackMinder. Description: Shared memory of past errors and fixes.',
        `Server URL: ${mcpUrl}/YOUR_KEY (copy the full address shown next to your ChatGPT key).`,
        'Authentication: No authentication (the key is already inside the address). Accept the warning, click "Create as a plugin", then install it.',
        'In a chat, type @ and pick StackMinder. ChatGPT asks before saving a lesson; reading memory runs without asking.',
      ],
      instructionWhere: 'ChatGPT: paste it into Settings, Personalization, Custom instructions (or into a Project\'s instructions).',
    },
    {
      id: 'lovable',
      name: 'Lovable',
      usesUrlKey: true,
      oauth: [
        'In Lovable, open Connectors, click "Add custom", then choose "MCP server".',
        `Server name: StackMinder. Server URL: ${mcpUrl}. Authentication: OAuth.`,
        'Click "Add server". A StackMinder page opens: tap Allow.',
      ],
      connect: [
        'In Lovable, open Connectors, click "Add custom", then choose "MCP server".',
        'Server name: StackMinder. Keep "Direct connection".',
        `Server URL: ${mcpUrl}/YOUR_KEY (copy the full address shown next to your Lovable key).`,
        'Authentication: No authentication (the key is already inside the address). Click "Add server". Lovable reads memory without asking and asks before saving.',
      ],
      instructionWhere:
        'Lovable: open Project settings, then Knowledge, and paste it there. With Lovable connected on the Integrations page, StackMinder can add it for you (push mode).',
    },
    {
      id: 'cursor',
      name: 'Grok Build (Cursor)',
      usesUrlKey: false,
      oauth: [
        `Edit ~/.cursor/mcp.json and paste: {"mcpServers":{"stackminder":{"url":"${mcpUrl}"}}}`,
        'Open Customize, then MCP. Next to StackMinder click "Connect" (or "Needs login"). A StackMinder page opens in your browser: click Allow.',
      ],
      connect: [
        'Grok Build is the new name of Cursor. Open Customize in the sidebar, then MCP, and add a server, or edit the file ~/.cursor/mcp.json (all projects) or .cursor/mcp.json (one project).',
        `Paste: {"mcpServers":{"stackminder":{"url":"${mcpUrl}","headers":{"Authorization":"Bearer YOUR_KEY"}}}}`,
        'Save. StackMinder shows up with 9 tools under Customize, MCP.',
      ],
      instructionWhere: 'Grok Build: Customize, Rules, User Rules (every project), or put it in an AGENTS.md file at the top of the project.',
    },
    {
      id: 'claude-code',
      name: 'Claude Code',
      usesUrlKey: false,
      oauth: [
        `In a terminal: claude mcp add --transport http --scope user stackminder ${mcpUrl}`,
        'Start claude, type /mcp, pick stackminder and choose Authenticate. A StackMinder page opens in your browser: click Allow.',
      ],
      connect: [
        `In a terminal: claude mcp add --transport http --scope user stackminder ${mcpUrl} --header "Authorization: Bearer YOUR_KEY"`,
        'Check it with: claude mcp list (StackMinder should say connected).',
      ],
      instructionWhere: 'Claude Code: paste it into ~/.claude/CLAUDE.md (every project) or the project\'s CLAUDE.md.',
    },
    {
      id: 'codex',
      name: 'Codex',
      usesUrlKey: false,
      oauth: [
        `In a terminal: codex mcp add stackminder --url ${mcpUrl}`,
        'Then: codex mcp login stackminder. A StackMinder page opens in your browser: click Allow.',
        'The Codex app, the Codex command line and the Codex editor extension share this setting, so do it once.',
      ],
      connect: [
        'Open ~/.codex/config.toml (create it if it does not exist) and add:',
        `[mcp_servers.stackminder]\nurl = "${mcpUrl}"\nbearer_token_env_var = "STACKMINDER_KEY"`,
        'Set the key once in your shell profile (for example ~/.zshrc): export STACKMINDER_KEY=YOUR_KEY',
        'Restart Codex. Type /mcp in Codex to see StackMinder and its tools.',
      ],
      instructionWhere: 'Codex: paste it into ~/.codex/AGENTS.md (every project) or the AGENTS.md at the top of the project.',
    },
    {
      id: 'grok',
      name: 'Grok',
      usesUrlKey: true,
      connect: [
        'Open grok.com/connectors, click "New Connector", then "Custom".',
        `MCP server URL: ${mcpUrl}/YOUR_KEY (copy the full address shown next to your Grok key). No sign-in is needed.`,
      ],
      instructionWhere: 'Grok: paste it into Grok\'s custom instructions (in Settings), or at the start of a chat.',
    },
  ];
}

/**
 * The "Fix it" ladder from the brief, in order. Each step is shown to the user
 * as one clear action.
 */
export const FIX_LADDER = [
  {
    key: 'reconnect',
    title: 'Reconnect the tool',
    body: 'Make sure StackMinder is still connected in this tool. If you are not sure, create a new key on the Setup page and paste the new address or header into the tool.',
  },
  {
    key: 'reinstall_instruction',
    title: 'Reinstall the standing instruction',
    body: 'Copy the standing instruction from the Setup page and paste it into this tool again. Instructions sometimes get lost when a project is copied or settings reset.',
  },
  {
    key: 'upgrade_wording',
    title: 'Use stronger wording',
    body: 'Replace the instruction with the stronger version below. It tells the agent the checks are required.',
  },
  {
    key: 'push_mode',
    title: 'Switch to push mode',
    body: 'Instead of waiting for the agent to ask, StackMinder writes your playbook and lessons into the project itself (replit.md or AGENTS.md through a GitHub pull request you approve, or Lovable knowledge).',
  },
  {
    key: 'context_pack',
    title: 'Paste a context pack',
    body: 'Copy this project\'s context pack and paste it at the start of a chat. Works in any tool, even without MCP.',
  },
  {
    key: 'habit_nudge',
    title: 'Build the habit',
    body: 'When an error appears, start your message to the agent with "Check StackMinder first." After a few days most agents pick up the pattern.',
  },
] as const;
