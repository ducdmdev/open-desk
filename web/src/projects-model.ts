import { AMOUNT_SENTENCE, usdOf } from '@web/agent-model.ts';
import type {
  ApiError,
  PrivacyProfile,
  ProjectConflict,
  ProjectCreateRequest,
  ProjectInput,
  ProjectProblem,
  ProjectView,
} from '@web/api.ts';
import { describeApiError } from '@web/board-model.ts';
import { splitList } from '@web/release-tracking-model.ts';
import { count, list, number } from '@web/say.ts';
import { isRepoSlug } from '@web/settings-model.ts';
import { changedByOf, savedFirst } from '@web/settings-save-model.ts';
import { PROJECT_KEY_PATTERN } from '@web/ticket-key.ts';

export const PROJECT_LIMITS = {
  projects: 50,
  name: 64,
  description: 1_000,
  workRules: 4_000,
  refs: 100,
  areaLabels: 30,
};

export const ISSUE_LABEL_LIMITS = { labels: 30, length: 50 };

export const REPOSITORY_FORM = 'Write it as owner/name, such as acme/shop.';
export const TOO_MANY_REPOSITORIES = `A project has at most ${PROJECT_LIMITS.refs} repositories.`;
export const REPOSITORY_TWICE = 'A repository is listed 2 times, differently.';
export const TOO_MANY_ISSUE_LABELS = `A project has at most ${ISSUE_LABEL_LIMITS.labels} of these labels.`;
export const BAD_ISSUE_LABEL = `At most ${ISSUE_LABEL_LIMITS.length} characters, no control character. No 6 digits in a row.`;

export function takenLabel(label: string, project: string): string {
  return `${label} belongs to ${project}. A label belongs to 1 project.`;
}

const AREA_LABEL_PATTERN = /^(?!.*\d{6})[a-z0-9][a-z0-9._:-]{0,49}$/;

export type ProjectDraft = {
  key: string;
  name: string;
  description: string;
  isDefault: boolean;
  repos: string;
  areaLabels: string;
  workRules: string;
  privacy: PrivacyProfile;
  agentEnabled: boolean;
  agentDailyUsdCap: string;
};

type ProjectField = keyof ProjectDraft;

type FailedField = ProjectField | 'issueLabels';

export const NEW_PROJECT_DRAFT: ProjectDraft = {
  key: '',
  name: '',
  description: '',
  isDefault: false,
  repos: '',
  areaLabels: '',
  workRules: '',
  privacy: 'standard',
  agentEnabled: true,
  agentDailyUsdCap: '',
};

export type ProjectFailure = {
  message: string;
  fields: FailedField[];
  reasons?: Partial<Record<FailedField, string>>;
};

export function reasonAt(failure: ProjectFailure | null, field: FailedField): string | undefined {
  if (failure === null || !failure.fields.includes(field)) return undefined;
  return failure.reasons?.[field] ?? failure.message;
}

export function unplacedReason(failure: ProjectFailure | null, shown: readonly FailedField[]): string | null {
  if (failure === null) return null;
  const placed = failure.fields.length > 0 && failure.fields.every((field) => shown.includes(field));
  return placed ? null : failure.message;
}

export function draftOf(project: ProjectView): ProjectDraft {
  return {
    key: project.key,
    name: project.name,
    description: project.description ?? '',
    isDefault: project.isDefault,
    repos: project.repos.map((setting) => setting.repo).join(', '),
    areaLabels: project.areaLabels.join(', '),
    workRules: project.workRules ?? '',
    privacy: project.privacy,
    agentEnabled: project.agentEnabled,
    agentDailyUsdCap: project.agentDailyUsdCap === null ? '' : String(project.agentDailyUsdCap),
  };
}

function distinct(values: readonly string[]): string[] {
  return [...new Set(values)];
}

function textOrNull(value: string): string | null {
  const text = value.trim();
  return text === '' ? null : text;
}

export function projectInput(draft: ProjectDraft): ProjectInput {
  const cap = usdOf(draft.agentDailyUsdCap);
  return {
    name: draft.name.trim(),
    description: textOrNull(draft.description),
    isDefault: draft.isDefault,
    repos: distinct(splitList(draft.repos).map((repo) => repo.toLowerCase())),
    areaLabels: distinct(splitList(draft.areaLabels)),
    workRules: textOrNull(draft.workRules),
    privacy: draft.privacy,
    agentEnabled: draft.agentEnabled,
    agentDailyUsdCap: cap === 'invalid' ? null : cap,
  };
}

export function createRequest(draft: ProjectDraft): ProjectCreateRequest {
  return { key: draft.key.trim(), ...projectInput(draft) };
}

type ProblemKind = Pick<ProjectProblem, 'field' | 'code'> & { said?: string | undefined };

function labelRefusal(label: string): string {
  if (/[\p{Lu}\s]/u.test(label)) return `Write “${label}” in lower case, without spaces.`;
  if (label.length > 50) return 'A label has at most 50 characters.';
  if (/\d{6}/.test(label)) return `“${label}” has 6 digits in a row.`;
  if (!/^[a-z0-9]/.test(label)) return `Start “${label}” with a letter or digit.`;
  return `Write “${label}” with letters, digits and dashes.`;
}

const PROBLEM_MESSAGES = new Map<string, string>(
  Object.entries({
    'projects.too_many': `A desk has at most ${PROJECT_LIMITS.projects} projects.`,
    'key.invalid': 'A key has 2 to 10 capitals and digits. It starts with a letter.',
    'name.invalid': `A name has 1 to ${PROJECT_LIMITS.name} characters.`,
    'description.invalid': `At most ${number(PROJECT_LIMITS.description)} characters.`,
    'workRules.invalid': `At most ${number(PROJECT_LIMITS.workRules)} characters.`,
    'repos.invalid': REPOSITORY_FORM,
    'repos.too_many': TOO_MANY_REPOSITORIES,
    'repos.twice': REPOSITORY_TWICE,
    'issueLabels.invalid': BAD_ISSUE_LABEL,
    'issueLabels.too_many': TOO_MANY_ISSUE_LABELS,
    'areaLabels.invalid': 'A label is lower case, without spaces.',
    'areaLabels.too_many': `A project has at most ${PROJECT_LIMITS.areaLabels} labels.`,
    'agentDailyUsdCap.invalid': AMOUNT_SENTENCE,
  }),
);

const DRAFT_FIELDS: readonly FailedField[] = [
  'key',
  'name',
  'description',
  'isDefault',
  'repos',
  'areaLabels',
  'issueLabels',
  'workRules',
  'privacy',
  'agentEnabled',
  'agentDailyUsdCap',
];

function describeProblem(problem: ProblemKind): string {
  const known = PROBLEM_MESSAGES.get(`${problem.field}.${problem.code}`);
  return problem.said ?? known ?? 'The desk refused this project.';
}

function fieldsNamed(names: readonly string[]): FailedField[] {
  return DRAFT_FIELDS.filter((field) => names.includes(field));
}

function problemsFailure(problems: readonly ProblemKind[]): ProjectFailure {
  if (problems.length === 0) return { message: 'The desk refused this project.', fields: [] };
  const fields = fieldsNamed(problems.map((problem) => problem.field));
  const failure = { message: [...new Set(problems.map(describeProblem))].join(' '), fields };
  if (fields.length < 2) return failure;
  const reasons = Object.fromEntries(
    fields.map((field) => [
      field,
      [...new Set(problems.filter((problem) => problem.field === field).map(describeProblem))].join(' '),
    ]),
  );
  return { ...failure, reasons };
}

type DraftCheck = {
  field: ProjectField;
  code: string;
  fails: (input: ProjectInput, draft: ProjectDraft) => boolean;
  says?: (input: ProjectInput) => string;
};

const wrongLabel = (input: ProjectInput) => input.areaLabels.find((label) => !AREA_LABEL_PATTERN.test(label));

const DRAFT_CHECKS: readonly DraftCheck[] = [
  { field: 'name', code: 'invalid', fails: ({ name }) => name === '' || name.length > PROJECT_LIMITS.name },
  {
    field: 'description',
    code: 'invalid',
    fails: ({ description }) => (description?.length ?? 0) > PROJECT_LIMITS.description,
  },
  { field: 'repos', code: 'invalid', fails: ({ repos }) => repos.some((repo) => !isRepoSlug(repo)) },
  { field: 'repos', code: 'too_many', fails: ({ repos }) => repos.length > PROJECT_LIMITS.refs },
  {
    field: 'areaLabels',
    code: 'invalid',
    fails: (input) => wrongLabel(input) !== undefined,
    says: (input) => labelRefusal(wrongLabel(input) ?? ''),
  },
  { field: 'areaLabels', code: 'too_many', fails: ({ areaLabels }) => areaLabels.length > PROJECT_LIMITS.areaLabels },
  {
    field: 'workRules',
    code: 'invalid',
    fails: ({ workRules }) => (workRules?.length ?? 0) > PROJECT_LIMITS.workRules,
  },
  { field: 'agentDailyUsdCap', code: 'invalid', fails: (_, draft) => usdOf(draft.agentDailyUsdCap) === 'invalid' },
];

export function checkProject(draft: ProjectDraft, creating: boolean): ProjectFailure | null {
  const input = projectInput(draft);
  const problems: ProblemKind[] = DRAFT_CHECKS.filter((check) => check.fails(input, draft)).map(
    ({ field, code, says }) => ({ field, code, said: says?.(input) }),
  );
  if (creating && !PROJECT_KEY_PATTERN.test(draft.key.trim())) problems.unshift({ field: 'key', code: 'invalid' });
  return problems.length === 0 ? null : problemsFailure(problems);
}

function ticketsStillThere(total: number | undefined): string {
  if (total === undefined) return 'It still holds tickets. Move them to another project first.';
  return `It still holds ${count(total, 'ticket')}. Move ${total === 1 ? 'it' : 'them'} to another project first.`;
}

function sourcesStillThere(sources: readonly string[]): string {
  if (sources.length === 0) return 'It still holds error sources. Delete them first.';
  if (sources.length === 1) return `It still holds an error source. Delete ${list(sources)} first.`;
  return `It still holds ${count(sources.length, 'error source')}. Delete them first.`;
}

type RequestFailure = Extract<ApiError, { kind: 'request_failed' }>;

function conflictFailure(
  error: RequestFailure,
  field: FailedField,
  sentence: (conflict: ProjectConflict) => string,
  fallback: string,
): ProjectFailure {
  const conflicts = error.detail?.projectConflicts ?? [];
  const message = conflicts.length === 0 ? fallback : conflicts.map(sentence).join(' ');
  return { message, fields: [field] };
}

type ProjectAction = 'save' | 'remove';

function nothingDone(action: ProjectAction): string {
  return action === 'save' ? 'Nothing was saved.' : 'Nothing was removed.';
}

export function describeProjectError(error: ApiError, action: ProjectAction): ProjectFailure {
  if (error.kind !== 'request_failed') return { message: describeApiError(error), fields: [] };
  switch (error.code) {
    case 'invalid_project':
      return problemsFailure(error.detail?.projectProblems ?? []);
    case 'key_taken':
      return conflictFailure(
        error,
        'key',
        ({ value }) => `The key ${value} has been used before. A key is never free again.`,
        'That key has been used before. Choose another.',
      );
    case 'name_taken':
      return conflictFailure(
        error,
        'name',
        ({ value, key }) => `Project ${key} is already named “${value}”. Choose another name.`,
        'Another project already has that name.',
      );
    case 'repo_issues_taken':
      return conflictFailure(
        error,
        'repos',
        ({ value, key }) => `${key} takes every issue of ${value}. Choose “Issues with a label” or “No issue”.`,
        'Another project takes every issue of this repository. Choose “Issues with a label” or “No issue”.',
      );
    case 'label_in_other_project':
      return conflictFailure(
        error,
        'issueLabels',
        ({ value, key }) => takenLabel(value, key),
        'An issue label here belongs to another project.',
      );
    case 'repo_in_use':
      return conflictFailure(
        error,
        'repos',
        ({ value, key }) => `${key} runs ${value}. Give it another repository first.`,
        'An environment runs a repository you removed.',
      );
    case 'project_changed':
      return { message: `${savedFirst(changedByOf(error))} ${nothingDone(action)}`, fields: [] };
    case 'default_project':
      return { message: 'Tickets without a project come here. Choose another project first.', fields: [] };
    case 'project_in_use':
      return { message: ticketsStillThere(error.detail?.projectTickets), fields: [] };
    case 'project_has_error_sources':
      return { message: sourcesStillThere(error.detail?.errorSources ?? []), fields: [] };
    case 'project_not_found':
      return { message: `This project is gone. ${nothingDone(action)}`, fields: [] };
    case 'privacy_weaker':
      return {
        message: 'This profile hides less than the saved profile. Nothing was saved. Reload the page.',
        fields: [],
      };
    case 'invalid_request':
      return { message: describeApiError(error), fields: fieldsNamed(error.detail?.fields ?? []) };
    default:
      return { message: describeApiError(error), fields: [] };
  }
}

export function currentProject(error: ApiError): ProjectView | null {
  if (error.kind !== 'request_failed' || error.code !== 'project_changed') return null;
  return error.detail?.currentProject ?? null;
}
