import { AMOUNT_SENTENCE, typedAmount, typedUsd } from '@web/agent-model.ts';
import type { ApiError, ProjectPatchRequest, ProjectView } from '@web/api.ts';
import { describeProjectError } from '@web/projects-model.ts';
import { keysOf } from '@web/settings-save-model.ts';

export type ProjectAgentValues = { on: boolean; cap: string };

type ProjectAgentProblems = {
  errors: Partial<Record<keyof ProjectAgentValues, string>>;
  problem: string | null;
};

export const PROJECT_AGENT_NAMES = { on: 'AI agent', cap: 'Limit' } as const satisfies Record<
  keyof ProjectAgentValues,
  string
>;

export function projectAgentValues({
  agentEnabled,
  agentDailyUsdCap,
}: Pick<ProjectView, 'agentEnabled' | 'agentDailyUsdCap'>): ProjectAgentValues {
  return { on: agentEnabled, cap: typedUsd(agentDailyUsdCap) };
}

export function projectAgentChanged(base: ProjectAgentValues, draft: ProjectAgentValues) {
  return keysOf(draft).filter((key) => {
    if (key === 'on') return base.on !== draft.on;
    const after = typedAmount(draft.cap);
    if (after === 'invalid') return draft.on && base.cap !== draft.cap;
    return typedAmount(base.cap) !== after;
  });
}

export function checkProjectAgent({ on, cap }: ProjectAgentValues): ProjectAgentProblems | null {
  return on && typedAmount(cap) === 'invalid' ? { errors: { cap: AMOUNT_SENTENCE }, problem: null } : null;
}

export function projectAgentPatch(
  values: ProjectAgentValues,
  changed: readonly (keyof ProjectAgentValues)[],
): Pick<ProjectPatchRequest, 'agentEnabled' | 'agentDailyUsdCap'> {
  const cap = typedAmount(values.cap);
  return {
    ...(changed.includes('on') ? { agentEnabled: values.on } : {}),
    ...(changed.includes('cap') && cap !== 'invalid' ? { agentDailyUsdCap: cap } : {}),
  };
}

export function projectAgentRefusal(error: ApiError, { on }: ProjectAgentValues): ProjectAgentProblems {
  const problems = error.kind === 'request_failed' ? (error.detail?.projectProblems ?? []) : [];
  if (problems.some((problem) => problem.field === 'agentDailyUsdCap')) {
    return on ? { errors: { cap: AMOUNT_SENTENCE }, problem: null } : { errors: {}, problem: AMOUNT_SENTENCE };
  }
  return { errors: {}, problem: describeProjectError(error, 'save').message };
}
