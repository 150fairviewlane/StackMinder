// Lovable importer: reads a project's chat history (list_messages) and edit
// history (list_edits) through Lovable's MCP server and turns fix
// conversations into raw items for lesson extraction.
//
// Built from Lovable's published tool list; the exact output fields are not
// documented, so parsing is forgiving. NEEDS LIVE CHECK.

import type { Client } from '@modelcontextprotocol/client';
import { config } from '../config.js';
import { findArray, nextCursor, pick, toolPayload } from '../integrations/lovable.js';
import { END, mergeManagedBlock, START } from '../packs/pushMode.js';
import type { RawItem } from './types.js';

const PROBLEM_WORDS =
  /\b(error|errors|bug|broken|not working|doesn'?t work|isn'?t working|fails?|failed|failing|crash(es|ed)?|blank|white screen|exception|undefined|fix(ed|es)?|wrong|issue|problem|can'?t|cannot|won'?t)\b/i;
const MAX_PAGES = 6;
const PAGE = 50;

interface Msg {
  id: string;
  role: 'user' | 'assistant' | 'other';
  text: string;
  at: string;
}

function toMsg(o: Record<string, unknown>, i: number): Msg {
  const roleRaw = pick(o, ['role', 'sender', 'author', 'type', 'from']).toLowerCase();
  const role = /user|human|me/.test(roleRaw) ? 'user' : /assistant|ai|agent|lovable|bot/.test(roleRaw) ? 'assistant' : 'other';
  return {
    id: pick(o, ['id', 'message_id', 'messageId']) || `idx${i}`,
    role,
    text: pick(o, ['content', 'text', 'message', 'body', 'prompt']),
    at: pick(o, ['created_at', 'createdAt', 'timestamp', 'time', 'date']) || new Date().toISOString(),
  };
}

async function listAll(client: Client, tool: string, projectId: string, keys: string[], since: Date) {
  const out: Record<string, unknown>[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < MAX_PAGES; page++) {
    const res = await client.callTool({ name: tool, arguments: { project_id: projectId, limit: PAGE, ...(cursor ? { cursor } : {}) } });
    const payload = toolPayload(res);
    const rows = findArray(payload, keys);
    out.push(...rows);
    cursor = nextCursor(payload);
    // Results are newest first: stop once we pass the import window.
    const oldest = rows.length ? pick(rows[rows.length - 1], ['created_at', 'createdAt', 'timestamp', 'date']) : '';
    if (!cursor || !rows.length || (oldest && new Date(oldest) < since)) break;
  }
  return out;
}

export async function fetchLovableHistory(opts: {
  client: Client;
  projectId: string;
  now?: Date;
}): Promise<RawItem[]> {
  const now = opts.now ?? new Date();
  const since = new Date(now.getTime() - config.importWindowDays * 86_400_000);
  const items: RawItem[] = [];

  // 1. Chat: a user message describing a problem + the agent's reply.
  const raw = await listAll(opts.client, 'list_messages', opts.projectId, ['messages', 'items', 'data', 'results'], since);
  const msgs = raw.map(toMsg).filter((m) => m.text && new Date(m.at) >= since);
  msgs.sort((a, b) => new Date(a.at).getTime() - new Date(b.at).getTime()); // oldest first
  for (let i = 0; i < msgs.length; i++) {
    const m = msgs[i];
    if (m.role !== 'user' || !PROBLEM_WORDS.test(m.text)) continue;
    const reply = msgs.slice(i + 1).find((x) => x.role === 'assistant');
    if (!reply) continue;
    items.push({
      kind: 'lovable_message',
      ref: `lovable:${opts.projectId}:msg:${m.id}`,
      title: m.text.split('\n')[0].slice(0, 200),
      body: `Problem: ${m.text.slice(0, 1500)}\nFix: ${reply.text.slice(0, 1500)}`,
      errorText: /error|exception|failed/i.test(m.text) ? m.text.slice(0, 600) : undefined,
      occurredAt: m.at,
      tool: 'lovable',
    });
  }

  // 2. Edits: commits whose description says they fixed something.
  const edits = await listAll(opts.client, 'list_edits', opts.projectId, ['edits', 'items', 'data', 'results', 'commits'], since);
  for (const e of edits) {
    const text = pick(e, ['message', 'description', 'summary', 'title', 'commit_message']);
    const at = pick(e, ['created_at', 'createdAt', 'timestamp', 'date']) || now.toISOString();
    if (!text || !PROBLEM_WORDS.test(text) || new Date(at) < since) continue;
    const sha = pick(e, ['sha', 'commit_sha', 'commitSha', 'id']) || String(items.length);
    items.push({
      kind: 'lovable_edit',
      ref: `lovable:${opts.projectId}:edit:${sha}`,
      title: text.split('\n')[0].slice(0, 200),
      body: text.slice(0, 2000),
      occurredAt: at,
      tool: 'lovable',
    });
  }
  return items;
}

/**
 * Push mode for Lovable: put the project's rules and best lessons into Lovable
 * project knowledge. set_project_knowledge replaces everything, so the current
 * knowledge is read first and only StackMinder's own block is replaced.
 * Lovable's limit is 10,000 characters.
 */
export async function pushLovableKnowledge(client: Client, projectId: string, block: string): Promise<{ chars: number }> {
  const current = toolPayload(await client.callTool({ name: 'get_project_knowledge', arguments: { project_id: projectId } }));
  const text =
    typeof current === 'string'
      ? current
      : pick((current ?? {}) as Record<string, unknown>, ['content', 'knowledge', 'text', 'instructions']);
  const LIMIT = 10_000;
  let merged = mergeManagedBlock(text || null, block);
  if (merged.length > LIMIT) {
    // Shrink StackMinder's block (never the user's own text) until it fits.
    const own = (text || '').replace(new RegExp(`${START}[\\s\\S]*?${END}`), '').trim();
    const room = LIMIT - own.length - 4;
    if (room < 200) throw new Error('Lovable knowledge is nearly full; there is no room for StackMinder lessons.');
    const lines = block.split('\n');
    while (lines.join('\n').length > room && lines.length > 4) lines.splice(lines.length - 2, 1);
    merged = mergeManagedBlock(text || null, lines.join('\n'));
  }
  await client.callTool({ name: 'set_project_knowledge', arguments: { project_id: projectId, content: merged } });
  return { chars: merged.length };
}

/**
 * The user's own Lovable project knowledge (their custom instructions), with
 * StackMinder's managed block left out. Used to draft a playbook.
 */
export async function readLovableKnowledge(client: Client, projectId: string): Promise<string> {
  const current = toolPayload(await client.callTool({ name: 'get_project_knowledge', arguments: { project_id: projectId } }));
  const text =
    typeof current === 'string'
      ? current
      : pick((current ?? {}) as Record<string, unknown>, ['content', 'knowledge', 'text', 'instructions']);
  return (text || '').replace(new RegExp(`${START}[\\s\\S]*?${END}`), '').trim();
}
