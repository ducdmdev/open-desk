import type { ApiError, ProjectPatchRequest, ProjectView } from '@web/api.ts';
import {
  checkProject,
  describeProjectError,
  draftOf,
  NEW_PROJECT_DRAFT,
  type ProjectDraft,
  type ProjectFailure,
  projectInput,
  reasonAt,
  unplacedReason,
} from '@web/projects-model.ts';
import { count, list } from '@web/say.ts';
import { differing, keysOf } from '@web/settings-save-model.ts';

export type GeneralValues = Pick<ProjectDraft, 'name' | 'description' | 'workRules' | 'areaLabels'>;

export const GENERAL_NAMES: Record<keyof GeneralValues, string> = {
  name: 'Name',
  description: 'What it is',
  workRules: 'Rules',
  areaLabels: 'Labels',
};

type Refusal = { errors: Partial<Record<keyof GeneralValues, string>>; problem: string | null };

export function generalValues(project: ProjectView): GeneralValues {
  const { name, description, workRules, areaLabels } = draftOf(project);
  return { name, description, workRules, areaLabels };
}

function stored(values: GeneralValues) {
  const { name, description, workRules, areaLabels } = projectInput({ ...NEW_PROJECT_DRAFT, ...values });
  return { name, description, workRules, areaLabels: [...areaLabels].sort() };
}

export function generalChanged(base: GeneralValues, draft: GeneralValues): (keyof GeneralValues)[] {
  return differing(stored(base), stored(draft));
}

export function generalPatch(
  values: GeneralValues,
  changed: readonly (keyof GeneralValues)[],
  revision: number,
): ProjectPatchRequest {
  const input = projectInput({ ...NEW_PROJECT_DRAFT, ...values });
  return {
    revision,
    ...(changed.includes('name') ? { name: input.name } : {}),
    ...(changed.includes('description') ? { description: input.description } : {}),
    ...(changed.includes('workRules') ? { workRules: input.workRules } : {}),
    ...(changed.includes('areaLabels') ? { areaLabels: input.areaLabels } : {}),
  };
}

function placed(failure: ProjectFailure): Refusal {
  const fields = keysOf(GENERAL_NAMES);
  return {
    errors: Object.fromEntries(
      fields.flatMap((field) => {
        const reason = reasonAt(failure, field);
        return reason === undefined ? [] : [[field, reason]];
      }),
    ),
    problem: unplacedReason(failure, fields),
  };
}

export function checkGeneral(values: GeneralValues): Refusal | null {
  const failure = checkProject({ ...NEW_PROJECT_DRAFT, ...values }, false);
  return failure === null ? null : placed(failure);
}

export function generalRefusal(error: ApiError): Refusal {
  return placed(describeProjectError(error, 'save'));
}

export function ticketsSentence(key: string, total: number): string {
  return `${count(total, 'ticket')}, with keys such as ${key}-1.`;
}

export function removalSentence(tickets: number, sources: number): string | null {
  const held = [
    ...(tickets === 0 ? [] : [count(tickets, 'ticket')]),
    ...(sources === 0 ? [] : [count(sources, 'error source')]),
  ];
  return held.length === 0 ? null : `It still holds ${list(held)}.`;
}

export function named(name: string): string {
  return /[.!?…]$/.test(name) ? name : `${name}.`;
}
