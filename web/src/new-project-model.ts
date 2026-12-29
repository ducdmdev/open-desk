import type { ApiError, ProjectCreateRequest, ProjectView } from '@web/api.ts';
import {
  createRequest,
  describeProjectError,
  NEW_PROJECT_DRAFT,
  type ProjectDraft,
  type ProjectFailure,
} from '@web/projects-model.ts';
import { PROJECT_KEY_PATTERN } from '@web/ticket-key.ts';

export type NewProject = Pick<ProjectDraft, 'name' | 'key' | 'privacy'>;

export const NEW_PROJECT: NewProject = { name: '', key: '', privacy: NEW_PROJECT_DRAFT.privacy };

export function newProjectRequest(project: NewProject, isDefault: boolean, replaceStart = false): ProjectCreateRequest {
  const request = createRequest({ ...NEW_PROJECT_DRAFT, ...project, isDefault });
  return replaceStart ? { ...request, replaceStart } : request;
}

export function firstTicket(key: string, projects: readonly ProjectView[]): string | null {
  if (!PROJECT_KEY_PATTERN.test(key) || projects.some((project) => project.key === key)) return null;
  return `Its first ticket is ${key}-1.`;
}

export function createRefusal(error: ApiError, key: string, projects: readonly ProjectView[]): ProjectFailure {
  const failure = describeProjectError(error, 'save');
  const holder = projects.find((project) => project.key === key);
  if (error.kind !== 'request_failed' || error.code !== 'key_taken' || holder === undefined) return failure;
  return { ...failure, message: `${holder.name} has this key.` };
}
