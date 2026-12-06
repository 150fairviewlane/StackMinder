// Raw history pulled from a source, before it becomes a lesson.
// Raw items live only in memory during an import; only the extracted
// summary (the lesson) is stored.

export type RawKind =
  | 'commit'            // a git commit that looks like a fix
  | 'replit_md'         // a section of replit.md
  | 'agent_memory'      // a Replit .agents/memory lesson file
  | 'lovable_message'   // a Lovable chat exchange
  | 'lovable_edit'      // a Lovable edit
  | 'sentry_issue'      // a production error from Sentry
  | 'production_error'; // an error from another live service (Supabase, Vercel, Stripe, CI, alert email)

export interface RawItem {
  kind: RawKind;
  /** Stable id used to avoid importing the same thing twice. */
  ref: string;
  title: string;
  body: string;
  /** Short excerpt of the code change, if any (never stored). */
  diff?: string;
  errorText?: string;
  occurredAt: string;
  tool?: string;
  url?: string;
  /** Lesson source for production errors ('supabase', 'vercel', 'stripe', 'github_actions', 'email'). */
  lessonSource?: string;
}

/** Errors only (no fix yet): saved as open problems until a fix arrives. */
export const isErrorKind = (k: RawKind) => k === 'sentry_issue' || k === 'production_error';
