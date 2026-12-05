// Plan limits. Free matches the brief exactly; paid limits are fair-use caps.

export type Plan = 'free' | 'builder' | 'founding' | 'pro' | 'team';

export interface PlanLimits {
  projects: number;
  tools: number; // connected AI tools (one access key each)
  memories: number;
}

const UNLIMITED = Number.MAX_SAFE_INTEGER;

export const PLAN_LIMITS: Record<Plan, PlanLimits> = {
  free: { projects: 1, tools: 2, memories: 500 },
  builder: { projects: UNLIMITED, tools: UNLIMITED, memories: 10_000 },
  founding: { projects: UNLIMITED, tools: UNLIMITED, memories: 10_000 },
  pro: { projects: UNLIMITED, tools: UNLIMITED, memories: 50_000 },
  team: { projects: UNLIMITED, tools: UNLIMITED, memories: 50_000 },
};

export function limitsFor(plan: string | null | undefined): PlanLimits {
  return PLAN_LIMITS[(plan as Plan) in PLAN_LIMITS ? (plan as Plan) : 'free'];
}

export class PlanLimitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PlanLimitError';
  }
}

/** Features beyond the limits. Pro and Team get automation. */
export type Feature = 'auto_sync' | 'auto_push';
const FEATURES: Record<Plan, Feature[]> = {
  free: [],
  builder: [],
  founding: [],
  pro: ['auto_sync', 'auto_push'],
  team: ['auto_sync', 'auto_push'],
};
export function hasFeature(plan: string | null | undefined, f: Feature): boolean {
  return (FEATURES[(plan as Plan) in FEATURES ? (plan as Plan) : 'free'] ?? []).includes(f);
}

const RANK: Record<string, number> = { free: 0, builder: 1, founding: 1, pro: 2, team: 2 };

/**
 * The plan that applies to a person: their own, or Team if they belong to a
 * team with an active Team subscription, whichever is higher.
 */
export async function effectivePlan(tx: { query: (q: string, v: unknown[]) => Promise<{ rows: { own: string | null; team: boolean }[] }> }, userId: string): Promise<Plan> {
  const r = (
    await tx.query(
      `select (select plan from profiles where id = $1) as own,
              exists (select 1 from team_members m join teams t on t.id = m.team_id
                       where m.user_id = $1 and t.plan = 'team'
                         and coalesce(t.subscription_status, 'active') in ('active', 'trialing', 'past_due')) as team`,
      [userId],
    )
  ).rows[0];
  const own = (r?.own ?? 'free') as Plan;
  return r?.team && (RANK.team ?? 0) > (RANK[own] ?? 0) ? 'team' : own in PLAN_LIMITS ? own : 'free';
}
