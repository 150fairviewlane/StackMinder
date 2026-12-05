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
