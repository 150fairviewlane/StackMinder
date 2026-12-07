// Context pack: one block of text with a project's rules and best lessons,
// for AI tools that cannot connect over MCP (Grok, Gemini, any chat). Also
// used by push mode to write lessons into replit.md / AGENTS.md.

import type { Tx } from '../db.js';
import { CATEGORY_LABELS, listRules, RULE_CATEGORIES, type Lesson, type Project, type Rule } from '../core/memory.js';

export interface PackOptions {
  maxLessons?: number;
  /** Rough size cap so the pack fits comfortably in any chat box. */
  maxChars?: number;
  now?: Date;
}

const oneLine = (s: string, max = 400) => {
  // HTML comments are removed so lesson text can never close or fake
  // StackMinder's managed block markers in replit.md / AGENTS.md.
  const t = s.replace(/<!--|-->/g, '').replace(/\s+/g, ' ').trim();
  return t.length > max ? t.slice(0, max - 3) + '...' : t;
};

export async function packLessons(tx: Tx, projectId: string, limit: number): Promise<Lesson[]> {
  // Best lessons first: fixes that held, then the ones seen most, then recent.
  // Lessons from other projects that share this project's tags are included
  // after the project's own, because cross-project fixes are the point.
  const own = (
    await tx.query(
      `select id, project_id, title, problem, error_signature, fix, tags, tool, source, occurred_at,
              fix_worked_count, fix_failed_count, times_seen
         from lessons
        where project_id = $1 and status = 'active' and fix <> ''
        order by (fix_worked_count * 3 + times_seen - fix_failed_count * 3) desc, last_seen_at desc
        limit $2`,
      [projectId, limit],
    )
  ).rows as Lesson[];
  if (own.length >= limit) return own;
  const shared = (
    await tx.query(
      `select l.id, l.project_id, p.name as project_name, l.title, l.problem, l.error_signature, l.fix, l.tags, l.tool,
              l.source, l.occurred_at, l.fix_worked_count, l.fix_failed_count, l.times_seen
         from lessons l left join projects p on p.id = l.project_id
        where l.project_id is distinct from $1 and l.status = 'active' and l.fix <> ''
          and l.fix_failed_count <= l.fix_worked_count
          and (l.project_id is null
               or l.tags && (select coalesce(array_agg(distinct t), '{}') from lessons x, unnest(x.tags) t where x.project_id = $1))
        order by (l.fix_worked_count * 3 + l.times_seen) desc, l.last_seen_at desc
        limit $2`,
      [projectId, limit - own.length],
    )
  ).rows as Lesson[];
  return [...own, ...shared];
}

export function renderLessonsMarkdown(lessons: Lesson[]): string {
  return lessons
    .map((l) => {
      const from = l.project_name ? ` _(from ${l.project_name})_` : '';
      const held = l.fix_worked_count ? ` Fix held ${l.fix_worked_count}x.` : '';
      const lines = [`- **${oneLine(l.title, 160)}**${from}${held}`];
      if (l.error_signature) lines.push(`  - Error looks like: \`${oneLine(l.error_signature, 200).replace(/`/g, "'")}\``);
      if (l.problem) lines.push(`  - Problem: ${oneLine(l.problem)}`);
      lines.push(`  - Fix: ${oneLine(l.fix, 600)}`);
      return lines.join('\n');
    })
    .join('\n');
}

/** The playbook grouped by section, as Markdown bullets under bold section names. */
export function renderRulesMarkdown(rules: Rule[]): string {
  const line = (r: Rule) => `- ${oneLine(r.rule, 300)}${r.reason ? ` (why: ${oneLine(r.reason, 200)})` : ''}`;
  const out: string[] = [];
  for (const c of RULE_CATEGORIES) {
    const rs = rules.filter((r) => (r.category ?? 'general') === c);
    if (!rs.length) continue;
    out.push(`**${CATEGORY_LABELS[c]}**`, ...rs.map(line));
  }
  return out.join('\n');
}

export async function buildContextPack(tx: Tx, project: Project, opts: PackOptions = {}): Promise<string> {
  const maxLessons = opts.maxLessons ?? 25;
  const maxChars = opts.maxChars ?? 12_000;
  const rules = await listRules(tx, project.id);
  let lessons = await packLessons(tx, project.id, maxLessons);
  const date = (opts.now ?? new Date()).toISOString().slice(0, 10);

  const render = () =>
    [
      `# Project playbook and memory: ${project.name}`,
      `_From StackMinder, ${date}. Read this before working on the project, and follow the playbook in everything you build._`,
      '',
      project.description ? `About: ${oneLine(project.description)}\n` : null,
      '## Playbook: how to build here',
      rules.length ? renderRulesMarkdown(rules) : '- (none yet)',
      '',
      '## Known problems and the fixes that worked',
      lessons.length ? renderLessonsMarkdown(lessons) : '- (none yet)',
      '',
      '## How to use this',
      '- Build everything the way the playbook says. Tell me in one line when you follow one of its rules.',
      '- If an error matches one above, try that fix first instead of starting from scratch.',
      '- If I correct how you built something, suggest a one-line rule I can add to my StackMinder playbook.',
      '- When you fix something new, tell me the problem and the fix in one or two lines so I can add it to StackMinder.',
    ]
      .filter((x) => x !== null)
      .join('\n');

  let text = render();
  while (text.length > maxChars && lessons.length > 1) {
    lessons = lessons.slice(0, Math.max(1, Math.floor(lessons.length * 0.8)));
    text = render();
  }
  return text;
}
