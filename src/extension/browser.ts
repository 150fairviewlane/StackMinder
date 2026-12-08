// The StackMinder Chrome extension's server side.
//
// The extension watches the live preview in Lovable, Bolt and Replit. When
// the preview throws an error it asks StackMinder "have I fixed this
// before?" (lookupBrowserError). When the error goes away after the AI in
// the editor changed the code, it saves what fixed it (saveBrowserFix), so
// the next project, in any tool, gets the fix straight away.
//
// The extension signs in with its own key (api_keys.kind = 'extension'),
// made with one tap on the dashboard. That key works only here, not on
// /mcp, and does not use up one of the plan's connected-tool slots.

import crypto from 'node:crypto';
import { z } from 'zod';
import type { Tx } from '../db.js';
import { KEY_PREFIX, hashKey } from '../auth/apiKeys.js';
import * as mem from '../core/memory.js';
import { searchLibrary, adoptLibraryFix, isLibraryId, LIB_PREFIX } from '../library/library.js';
import { PlanLimitError } from '../plans.js';
import { redact } from '../security/redact.js';

export const PLATFORMS = ['lovable', 'bolt', 'replit', 'other'] as const;
export type Platform = (typeof PLATFORMS)[number];

export const PLATFORM_LABEL: Record<Platform, string> = {
  lovable: 'Lovable',
  bolt: 'Bolt',
  replit: 'Replit',
  other: 'a preview',
};

export const EXTENSION_TOOL = 'chrome-extension';
export const EXTENSION_KEY_LABEL = 'Chrome extension';

/** One-tap connect: replaces any earlier extension key. */
export async function connectExtension(tx: Tx, userId: string): Promise<{ key: string }> {
  await tx.query(`update api_keys set revoked_at = now() where kind = 'extension' and revoked_at is null`);
  const key = KEY_PREFIX + crypto.randomBytes(24).toString('base64url');
  await tx.query(
    `insert into api_keys (user_id, label, key_prefix, key_hash, kind) values ($1, $2, $3, $4, 'extension')`,
    [userId, EXTENSION_KEY_LABEL, key.slice(0, 10), hashKey(key)],
  );
  return { key };
}

export async function extensionStatus(tx: Tx) {
  const r = await tx.query(
    `select created_at, last_used_at from api_keys where kind = 'extension' and revoked_at is null order by created_at desc limit 1`,
  );
  const saved = (await tx.query(`select count(*)::int as n from lessons where source = 'browser'`)).rows[0].n;
  return { connected: !!r.rows[0], connected_at: r.rows[0]?.created_at ?? null, last_used_at: r.rows[0]?.last_used_at ?? null, fixes_saved: saved };
}

export async function disconnectExtension(tx: Tx): Promise<number> {
  return (await tx.query(`update api_keys set revoked_at = now() where kind = 'extension' and revoked_at is null`)).rowCount ?? 0;
}

// ---------------------------------------------------------------------------
// Inputs
// ---------------------------------------------------------------------------

const projectFields = {
  platform: z.enum(PLATFORMS).default('other'),
  /** The project's name in the editor (page title), used to find or create the StackMinder project. */
  project_name: z.string().trim().max(120).optional(),
};

export const LookupInput = z.object({
  ...projectFields,
  error: z.string().trim().min(3).max(8000),
});

export const SaveFixInput = z.object({
  ...projectFields,
  error: z.string().trim().min(3).max(8000),
  /** What fixed it: the AI's reply in the editor, or the user's own words. */
  fix: z.string().trim().min(3).max(6000),
  /** What the user asked the AI, if the extension saw it. */
  prompt: z.string().trim().max(2000).optional(),
  /** true when the extension saved it on its own (error gone after an AI change). */
  automatic: z.boolean().default(false),
  /** The remembered fix or library fix the user applied, if any. */
  used_fix_id: z.string().max(80).optional(),
});

export const OutcomeInput = z.object({
  fix_id: z.string().min(1).max(80),
  worked: z.boolean(),
  ...projectFields,
});

// ---------------------------------------------------------------------------
// Lookup
// ---------------------------------------------------------------------------

export interface BrowserMatch {
  id: string;
  title: string;
  fix: string;
  project_name: string | null;
  /** true: the same error, fixed before. false: only related. */
  strong: boolean;
  from: 'memory' | 'library';
  when: string | null;
}

/** A short prompt to paste into the editor's AI chat. */
export function fixPrompt(m: Pick<BrowserMatch, 'title' | 'fix' | 'project_name' | 'from'>, errorText: string): string {
  const where = m.from === 'memory' ? `I fixed this before${m.project_name ? ` in ${m.project_name}` : ''}` : 'This is a known problem';
  return [
    `The preview shows this error:`,
    firstLines(errorText, 4),
    '',
    `${where} (StackMinder: "${m.title}"). What fixed it:`,
    m.fix,
    '',
    'Apply the same fix here, check the preview works, and tell me in plain words what you changed.',
  ].join('\n');
}

export function firstLines(s: string, n: number): string {
  return s.split('\n').map((l) => l.trimEnd()).filter(Boolean).slice(0, n).join('\n').slice(0, 600);
}

export async function lookupBrowserError(tx: Tx, userId: string, raw: z.input<typeof LookupInput>) {
  const input = LookupInput.parse(raw);
  const error = redact(input.error);
  const project = input.project_name ? await mem.findProject(tx, input.project_name) : null;
  const hits = await mem.findSimilar(tx, error, { projectId: project?.id, limit: 3 });
  const matches: BrowserMatch[] = [];
  for (const h of hits) {
    const strong = await mem.isStrongMatch(tx, h.id, error);
    // In a preview the user did not ask: only bring up real matches, never noise.
    if (!strong) continue;
    matches.push({ id: h.id, title: h.title, fix: h.fix, project_name: h.project_name ?? null, strong, from: 'memory', when: h.last_seen_at ?? h.occurred_at });
  }
  if (!matches.length) {
    for (const l of await searchLibrary(tx, error, 1, 0.3)) {
      matches.push({ id: `${LIB_PREFIX}${l.id}`, title: l.title, fix: l.fix, project_name: null, strong: true, from: 'library', when: null });
    }
  }
  // Counts as a memory check, so the Overview and weekly email show what the extension caught.
  await mem.logCheck(tx, userId, {
    tool: EXTENSION_TOOL,
    mcpTool: 'find_similar_error',
    moment: 'error',
    projectId: project?.id ?? null,
    query: error,
    resultCount: matches.filter((m) => m.from === 'memory').length,
  });
  const best = matches[0] ?? null;
  return {
    project: project ? { id: project.id, name: project.name } : null,
    matches: matches.slice(0, 2),
    fix_prompt: best ? fixPrompt(best, error) : null,
    headline: best
      ? best.from === 'memory'
        ? `You fixed this before${best.project_name ? ` in ${best.project_name}` : ''}`
        : 'StackMinder knows a fix for this'
      : null,
  };
}

// ---------------------------------------------------------------------------
// Saving a fix
// ---------------------------------------------------------------------------

/** AI replies are long and chatty: keep the part that says what changed. */
export function trimFix(reply: string): string {
  const text = reply
    .replace(/\r/g, '')
    .split('\n')
    .map((l) => l.trim().replace(/^(thought|worked) for \d+\s*\w*\.?\s*/i, ''))
    // Buttons and labels the chat shows around a reply.
    .filter((l) => l && !/^(edited|restore|copy|undo|show all|preview|thinking\.*)$/i.test(l))
    .join('\n');
  return text.length > 1500 ? `${text.slice(0, 1500)}...` : text;
}

async function projectFor(tx: Tx, userId: string, platform: Platform, name: string | undefined) {
  if (!name) return null;
  try {
    return await mem.ensureProject(tx, userId, name);
  } catch (err) {
    // Out of projects on the free plan: keep the fix, just without a project.
    if (err instanceof PlanLimitError) return null;
    throw err;
  }
}

export async function saveBrowserFix(tx: Tx, userId: string, raw: z.input<typeof SaveFixInput>) {
  const input = SaveFixInput.parse(raw);
  const project = await projectFor(tx, userId, input.platform, input.project_name);
  const fix = trimFix(input.fix);
  const label = PLATFORM_LABEL[input.platform];
  const res = await mem.saveLesson(tx, userId, {
    projectId: project?.id ?? null,
    errorMessage: input.error,
    problem: input.prompt ? `Seen in the ${label} preview. Asked the AI: ${input.prompt.slice(0, 600)}` : `Seen in the ${label} preview.`,
    fix,
    tags: [input.platform, 'preview'].filter((t) => t !== 'other'),
    tool: input.platform,
    source: 'browser',
    extractedBy: input.automatic ? 'rules' : 'manual',
  });
  if (input.used_fix_id) await recordOutcome(tx, userId, { fix_id: input.used_fix_id, worked: true, platform: input.platform, project_name: input.project_name });
  return { lesson: { id: res.lesson.id, title: res.lesson.title, project_name: res.lesson.project_name ?? project?.name ?? null }, created: res.created };
}

export async function recordOutcome(tx: Tx, userId: string, raw: z.input<typeof OutcomeInput>) {
  const input = OutcomeInput.parse(raw);
  const project = input.project_name ? await mem.findProject(tx, input.project_name) : null;
  if (isLibraryId(input.fix_id)) {
    // A library fix that worked joins the user's own memory.
    if (!input.worked) return { ok: true };
    const l = await adoptLibraryFix(tx, userId, input.fix_id, { projectId: project?.id ?? null, tool: input.platform });
    return { ok: !!l };
  }
  const id = z.string().uuid().safeParse(input.fix_id);
  if (!id.success) return { ok: false };
  const l = await mem.markFixOutcome(tx, userId, { lessonId: id.data, worked: input.worked, projectId: project?.id ?? null, tool: EXTENSION_TOOL });
  return { ok: !!l };
}
