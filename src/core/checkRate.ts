// Check rate: how reliably each AI tool checks memory when it should.
//
// We cannot see an agent's tasks directly, only its calls to StackMinder. So
// calls are grouped into work sessions (a gap of 2+ hours starts a new one).
// A session counts as "checked" if the agent read memory in it
// (get_project_context, check_playbook or find_similar_error). A session where the agent
// only saved lessons, or only listed things, means it skipped the check.
// Check rate = checked sessions / all sessions, over the last 30 days.

import type { Tx } from '../db.js';
import { toolSlug as slug } from '../auth/apiKeys.js';

const SESSION_GAP_MS = 2 * 60 * 60 * 1000;
const READ_TOOLS = new Set(['get_project_context', 'check_playbook', 'find_similar_error']);

export type Health = 'healthy' | 'needs_attention' | 'poor' | 'off' | 'new';

export interface ToolCheckRate {
  tool: string;
  label: string;
  sessions: number;
  checkedSessions: number;
  rate: number | null; // 0..100, null when there is no activity
  checks: number; // memory reads
  hits: number; // reads that found something
  saves: number;
  lastSeen: string | null;
  health: Health;
  fixStep: number;
  instructionLevel: 'standard' | 'strong';
}

export function healthFor(rate: number | null, lastSeen: Date | null, now: Date, hasKey: boolean): Health {
  if (!lastSeen) return hasKey ? 'new' : 'off';
  if (now.getTime() - lastSeen.getTime() > 14 * 86_400_000) return 'off';
  if (rate === null) return 'new';
  if (rate >= 80) return 'healthy';
  if (rate >= 50) return 'needs_attention';
  return 'poor';
}

export async function checkRates(tx: Tx, now = new Date()): Promise<ToolCheckRate[]> {
  const since = new Date(now.getTime() - 30 * 86_400_000);
  const events = (
    await tx.query(
      `select tool, mcp_tool, result_count, created_at from check_events
        where created_at >= $1 order by tool, created_at`,
      [since],
    )
  ).rows as { tool: string; mcp_tool: string; result_count: number; created_at: Date }[];

  const keys = (await tx.query(`select label from api_keys where revoked_at is null and kind = 'tool'`)).rows as { label: string }[];
  const health = new Map(
    (await tx.query(`select tool, fix_step, instruction_level from tool_health`)).rows.map((r) => [r.tool, r]),
  );
  const labels = new Map<string, string>();
  for (const k of keys) labels.set(slug(k.label), k.label);

  const byTool = new Map<string, typeof events>();
  for (const e of events) {
    if (!byTool.has(e.tool)) byTool.set(e.tool, []);
    byTool.get(e.tool)!.push(e);
  }
  for (const t of labels.keys()) if (!byTool.has(t)) byTool.set(t, []);

  const out: ToolCheckRate[] = [];
  for (const [tool, evs] of byTool) {
    let sessions = 0;
    let checked = 0;
    let inSession = false;
    let sessionChecked = false;
    let last: Date | null = null;
    let checks = 0;
    let hits = 0;
    let saves = 0;
    for (const e of evs) {
      const t = new Date(e.created_at);
      if (!last || t.getTime() - last.getTime() > SESSION_GAP_MS) {
        if (inSession && sessionChecked) checked++;
        sessions++;
        inSession = true;
        sessionChecked = false;
      }
      if (READ_TOOLS.has(e.mcp_tool)) {
        sessionChecked = true;
        checks++;
        if (e.result_count > 0) hits++;
      }
      if (e.mcp_tool === 'save_lesson' || e.mcp_tool === 'mark_fix_outcome') saves++;
      last = t;
    }
    if (inSession && sessionChecked) checked++;
    const rate = sessions ? Math.round((checked / sessions) * 100) : null;
    const h = health.get(tool);
    out.push({
      tool,
      label: labels.get(tool) ?? tool.charAt(0).toUpperCase() + tool.slice(1),
      sessions,
      checkedSessions: checked,
      rate,
      checks,
      hits,
      saves,
      lastSeen: last ? last.toISOString() : null,
      health: healthFor(rate, last, now, labels.has(tool)),
      fixStep: h?.fix_step ?? 0,
      instructionLevel: h?.instruction_level ?? 'standard',
    });
  }
  return out.sort((a, b) => a.label.localeCompare(b.label));
}


/** Move a tool one step down the Fix it ladder. Returns the new step index. */
export async function advanceFixStep(tx: Tx, userId: string, tool: string, ladderLength: number): Promise<number> {
  const r = await tx.query(
    `insert into tool_health (user_id, tool, fix_step) values ($1, $2, 1)
     on conflict (user_id, tool) do update
       set fix_step = least(tool_health.fix_step + 1, $3),
           instruction_level = case when tool_health.fix_step + 1 >= 2 then 'strong' else tool_health.instruction_level end,
           updated_at = now()
     returning fix_step`,
    [userId, tool, ladderLength - 1],
  );
  return r.rows[0].fix_step;
}
