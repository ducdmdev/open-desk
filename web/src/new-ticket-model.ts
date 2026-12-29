import {
  type ApiError,
  type ApiResult,
  type AttachmentList,
  type DeskPerson,
  type GateFailure,
  idSelector,
  type NewTicketRequest,
  type PrivacyProfile,
  type ProjectView,
  SEVERITIES,
  type Severity,
  TEMPLATE_FIELDS,
  type TemplateField,
  type TemplateSection,
  TICKET_TYPES,
  type TicketTemplate,
  type TicketTemplates,
  type TicketType,
  type TrackedEnvironment,
} from '@web/api.ts';
import { assigneeProblemMessage } from '@web/assignees-model.ts';
import { checkUpload, uploadFailure } from '@web/attachments-model.ts';
import { describeApiError } from '@web/board-model.ts';
import { count, firstName, list, number } from '@web/say.ts';
import { oneSpaced } from '@web/text-match.ts';
import type { Left } from '@web/upload-queue.ts';
import { z } from 'zod';

export const MAX_TITLE_LENGTH = 200;
export const MAX_SECTION_LENGTH = 4_000;
export const MAX_COMPONENT_LENGTH = 200;
export const MAX_LABELS = 50;
export const MAX_LABEL_LENGTH = 64;

const TEXT_FIELDS = ['summary', 'reproduction', 'expectedResult', 'acceptanceCriteria', 'component'] as const;

export type TextField = (typeof TEXT_FIELDS)[number];

export type FieldKey = 'title' | 'labels' | 'project' | TemplateField;

export type DraftProblems = Partial<Record<FieldKey, string>>;

export type NewTicketDraft = {
  type: TicketType;
  project: string | null;
  title: string;
  texts: Partial<Record<TextField, string>>;
  environments: readonly string[];
  severity: Severity | null;
  labels: string;
  assignees: readonly string[];
};

export type StagedFile = { id: number; file: File; confirmed: boolean; problem: string | null };

export type RefusalLine = { text: string; retry: boolean; signedOut: boolean };

export type HeldTicket = { draft: NewTicketDraft; problems: DraftProblems; line: RefusalLine | null };

type SetAside = { draft: NewTicketDraft; files: readonly StagedFile[]; held: HeldTicket | null };

export type NewTicketMemory = { files: readonly StagedFile[]; aside: SetAside | null; nextId: number };

export function createNewTicketMemory(): NewTicketMemory {
  return { files: [], aside: null, nextId: 1 };
}

const FIELD_KEYS: readonly FieldKey[] = ['title', 'labels', 'project', ...TEMPLATE_FIELDS];

function fieldKeyOf(name: string): FieldKey | null {
  return FIELD_KEYS.find((candidate) => candidate === name) ?? null;
}

function textFieldOf(field: TemplateField): TextField | null {
  return TEXT_FIELDS.find((candidate) => candidate === field) ?? null;
}

export function emptyDraft(templates: TicketTemplates): NewTicketDraft {
  return {
    type: templates.templates[0]?.type ?? 'bug',
    project: null,
    title: '',
    texts: {},
    environments: [],
    severity: null,
    labels: '',
    assignees: [],
  };
}

export function templateOf(templates: TicketTemplates, type: TicketType): TicketTemplate | null {
  return templates.templates.find((template) => template.type === type) ?? null;
}

export function shownTemplate(templates: TicketTemplates, type: TicketType): TicketTemplate {
  const template = templateOf(templates, type) ?? templates.templates[0];
  if (template === undefined) throw new Error('the desk lists no ticket types');
  return template;
}

export function textOf(draft: NewTicketDraft, field: TextField): string {
  return draft.texts[field] ?? '';
}

export function withText(draft: NewTicketDraft, field: TextField, value: string): NewTicketDraft {
  return { ...draft, texts: { ...draft.texts, [field]: value } };
}

export function hasContent(draft: NewTicketDraft): boolean {
  const written = [draft.title, draft.labels, ...Object.values(draft.texts)].some((text) => (text ?? '').trim() !== '');
  return written || draft.severity !== null || draft.environments.length > 0 || draft.assignees.length > 0;
}

const StoredDraft = z.object({
  type: z.string(),
  project: z.string().nullable(),
  title: z.string(),
  texts: z.partialRecord(z.enum(TEXT_FIELDS), z.string()),
  environments: z.array(z.string()),
  severity: z.string().nullable(),
  labels: z.string(),
  assignees: z.array(z.string()),
});

function parsedJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

export function readStoredDraft(text: string): NewTicketDraft | null {
  const stored = StoredDraft.safeParse(parsedJson(text));
  if (!stored.success) return null;
  const type = TICKET_TYPES.find((found) => found === stored.data.type);
  if (type === undefined) return null;
  return { ...stored.data, type, severity: SEVERITIES.find((found) => found === stored.data.severity) ?? null };
}

export function storedDraftText(draft: NewTicketDraft, templates: TicketTemplates, project: string | null): string {
  const written = hasContent(draft);
  const changed = written || draft.type !== emptyDraft(templates).type || draft.project !== null;
  if (!changed) return '';
  return JSON.stringify(written ? { ...draft, project: draft.project ?? project } : draft);
}

export function keepsSomething(stored: string, files: number): boolean {
  const draft = readStoredDraft(stored);
  return files > 0 || (draft !== null && hasContent(draft));
}

export function openingDraft(
  kept: NewTicketDraft | null,
  templates: TicketTemplates,
  viewed: string | null,
  hasFiles: boolean,
): NewTicketDraft {
  const draft = kept ?? emptyDraft(templates);
  const keeps = hasFiles || hasContent(draft);
  return {
    ...draft,
    type: templateOf(templates, draft.type) === null ? emptyDraft(templates).type : draft.type,
    project: keeps ? (draft.project ?? viewed) : viewed,
  };
}

type Question = { section: TemplateSection; field: TextField };

export type TemplateParts = {
  questions: Question[];
  component: Question | null;
  environments: TemplateSection | null;
  severity: TemplateSection | null;
};

export function templateParts(template: TicketTemplate): TemplateParts {
  const texts = template.sections.flatMap((section): Question[] => {
    if (section.input !== 'text' && section.input !== 'line') return [];
    const field = textFieldOf(section.field);
    return field === null ? [] : [{ section, field }];
  });
  return {
    questions: texts.filter((question) => question.field !== 'component'),
    component: texts.find((question) => question.field === 'component') ?? null,
    environments: template.sections.find((section) => section.input === 'list') ?? null,
    severity: template.sections.find((section) => section.input === 'severity') ?? null,
  };
}

function filled(draft: NewTicketDraft, field: TemplateField): boolean {
  if (field === 'environments') return draft.environments.length > 0;
  if (field === 'severity') return draft.severity !== null;
  const text = textFieldOf(field);
  return text !== null && textOf(draft, text).trim() !== '';
}

type LeftBehind = { label: string; many: boolean };

export function leftBehind(draft: NewTicketDraft, templates: TicketTemplates, template: TicketTemplate): LeftBehind[] {
  const seen = new Set<TemplateField>(template.sections.map((section) => section.field));
  const found: LeftBehind[] = [];
  for (const other of templates.templates) {
    for (const section of other.sections) {
      if (seen.has(section.field)) continue;
      seen.add(section.field);
      if (filled(draft, section.field)) found.push({ label: section.label, many: section.input === 'list' });
    }
  }
  return found;
}

export function staysSentence(left: readonly LeftBehind[]): string | null {
  if (left.length === 0) return null;
  const many = left.length > 1 || left[0]?.many === true;
  const names = list(left.map((entry) => entry.label));
  return many ? `${names} stay here, but do not go along.` : `${names} stays here, but does not go along.`;
}

export type ChosenProject = { key: string | null; name: string | null; privacy: PrivacyProfile; missing: boolean };

export function chosenProject(draft: NewTicketDraft, projects: readonly ProjectView[] | null): ChosenProject {
  if (projects === null) return { key: draft.project, name: draft.project, privacy: 'healthcare-de', missing: false };
  const wanted = draft.project ?? projects.find((project) => project.isDefault)?.key ?? null;
  const found = projects.length === 1 ? projects[0] : projects.find((project) => project.key === wanted);
  return found === undefined
    ? { key: wanted, name: wanted, privacy: 'healthcare-de', missing: true }
    : { key: found.key, name: found.name, privacy: found.privacy, missing: false };
}

type Adjusted = { draft: NewTicketDraft; note: string };

export function withoutGoneProject(
  draft: NewTicketDraft,
  projects: readonly ProjectView[],
  page: string | null,
): Adjusted | null {
  const gone = draft.project;
  if (gone === null || projects.some((project) => project.key === gone)) return null;
  const found =
    projects.find((project) => project.key === page) ?? projects.find((project) => project.isDefault) ?? projects[0];
  if (found === undefined) return null;
  return { draft: { ...draft, project: found.key }, note: `${gone} is gone. This goes to ${found.name}.` };
}

export function withoutLockedOut(draft: NewTicketDraft, people: readonly DeskPerson[]): Adjusted | null {
  const locked = new Map(
    people
      .filter((person) => person.lockedOut === true)
      .map((person) => [person.id, firstName(person.displayName?.trim() || person.handle)]),
  );
  const gone = draft.assignees.flatMap((id) => locked.get(id) ?? []);
  if (gone.length === 0) return null;
  return {
    draft: { ...draft, assignees: draft.assignees.filter((id) => !locked.has(id)) },
    note: `${list(gone)} ${gone.length === 1 ? 'is' : 'are'} locked out.`,
  };
}

export type Place = { key: string; name: string };

export function placesOf(environments: readonly TrackedEnvironment[] | null, project: string | null): Place[] | null {
  if (environments === null || project === null) return null;
  return environments
    .filter((environment) => environment.project === project)
    .sort((left, right) => left.position - right.position)
    .map(({ key, name }) => ({ key, name }));
}

function placesChosen(chosen: readonly string[], places: readonly Place[] | null): Place[] {
  if (places === null) return chosen.map((key) => ({ key, name: key }));
  return places.filter((place) => chosen.includes(place.key));
}

const PATIENT_NOTICE: Readonly<Record<PrivacyProfile, string | null>> = {
  standard: null,
  'healthcare-de': 'No patient data. Use test data.',
  off: null,
};

export function patientNotice(privacy: PrivacyProfile): string | null {
  return PATIENT_NOTICE[privacy];
}

const NAMES_REFUSED: Readonly<Record<PrivacyProfile, boolean>> = {
  standard: false,
  'healthcare-de': true,
  off: false,
};

export function titleHint(privacy: PrivacyProfile, help: string): string | null {
  return NAMES_REFUSED[privacy] ? help : null;
}

const CONFIRMS_FILES: Readonly<Record<PrivacyProfile, boolean>> = {
  standard: false,
  'healthcare-de': true,
  off: false,
};

export function confirmsFiles(privacy: PrivacyProfile): boolean {
  return CONFIRMS_FILES[privacy];
}

export function labelsFrom(text: string): string[] {
  const labels = new Set<string>();
  for (const part of text.split(/[,\n]/)) {
    const label = oneSpaced(part);
    if (label !== '') labels.add(label);
  }
  return [...labels];
}

const NEEDED = 'Fill this in.';

function tooLong(characters: number, has: number): string {
  return `At most ${number(characters)} characters. This has ${number(has)}.`;
}

const GONE = 'That project is gone. Choose another.';

function textProblems(draft: NewTicketDraft, template: TicketTemplate): DraftProblems {
  const { questions, component } = templateParts(template);
  const problems: DraftProblems = {};
  for (const { field } of [...questions, ...(component === null ? [] : [component])]) {
    const longest = field === 'component' ? MAX_COMPONENT_LENGTH : MAX_SECTION_LENGTH;
    const length = textOf(draft, field).trim().length;
    if (length > longest) problems[field] = tooLong(longest, length);
  }
  return problems;
}

function labelsProblem(text: string): string | null {
  const labels = labelsFrom(text);
  if (labels.length > MAX_LABELS) return `At most ${MAX_LABELS} labels. This has ${labels.length}.`;
  const long = labels.find((label) => label.length > MAX_LABEL_LENGTH);
  return long === undefined ? null : `A label has at most ${MAX_LABEL_LENGTH} characters. This has ${long.length}.`;
}

export function draftProblems(draft: NewTicketDraft, template: TicketTemplate, project: ChosenProject): DraftProblems {
  const problems = textProblems(draft, template);
  const title = draft.title.trim();
  if (title === '') problems.title = 'It needs a title.';
  else if (title.length > MAX_TITLE_LENGTH) problems.title = tooLong(MAX_TITLE_LENGTH, title.length);
  if (project.missing) problems.project = project.key === null ? 'Choose a project.' : GONE;
  for (const section of template.sections) {
    if (section.required && !filled(draft, section.field)) problems[section.field] = NEEDED;
  }
  const labels = labelsProblem(draft.labels);
  if (labels !== null) problems.labels = labels;
  return problems;
}

const UNDER_MORE: readonly FieldKey[] = ['environments', 'component', 'labels'];

export function inMore(problems: DraftProblems): boolean {
  return UNDER_MORE.some((field) => problems[field] !== undefined);
}

export function clearProblem(problems: DraftProblems, field: FieldKey): DraftProblems {
  const next: DraftProblems = {};
  for (const key of FIELD_KEYS) {
    const message = problems[key];
    if (key !== field && message !== undefined) next[key] = message;
  }
  return next;
}

function filledTexts(draft: NewTicketDraft, template: TicketTemplate): Partial<Record<TextField, string>> {
  const texts: Partial<Record<TextField, string>> = {};
  for (const section of template.sections) {
    const field = textFieldOf(section.field);
    if (field === null) continue;
    const value = textOf(draft, field).trim();
    if (value !== '') texts[field] = value;
  }
  return texts;
}

export function newTicketRequest(
  draft: NewTicketDraft,
  template: TicketTemplate,
  project: string | null,
  places: readonly Place[] | null,
): NewTicketRequest {
  const parts = templateParts(template);
  const environments = parts.environments === null ? [] : placesChosen(draft.environments, places);
  const severity = parts.severity === null ? null : draft.severity;
  const labels = labelsFrom(draft.labels);
  return {
    type: template.type,
    title: draft.title.trim(),
    ...filledTexts(draft, template),
    ...(environments.length === 0 ? {} : { environments: environments.map((place) => place.key) }),
    ...(severity === null ? {} : { severity }),
    ...(labels.length === 0 ? {} : { labels }),
    ...(draft.assignees.length === 0 ? {} : { assignees: draft.assignees.map(idSelector) }),
    ...(project === null ? {} : { project }),
  };
}

export function peopleSentence(ids: readonly string[], people: readonly DeskPerson[] | null, meId: string): string {
  if (ids.length === 0) return 'Unassigned';
  if (people === null) return count(ids.length, 'person', 'people');
  const others = ids
    .filter((id) => id !== meId)
    .map((id) => {
      const person = people.find((found) => found.id === id);
      const name = person?.displayName?.trim() || person?.handle;
      return name === undefined ? 'somebody' : firstName(name);
    });
  return list([...(ids.includes(meId) ? ['You'] : []), ...others]);
}

export function moreNote(draft: NewTicketDraft, parts: TemplateParts, places: readonly Place[] | null): string {
  const where = parts.environments === null ? [] : placesChosen(draft.environments, places).map((place) => place.name);
  const component = parts.component === null ? '' : textOf(draft, 'component').trim();
  const labels = labelsFrom(draft.labels).join(', ');
  return list([...(where.length === 0 ? [] : [`on ${list(where)}`]), component, labels].filter((part) => part !== ''));
}

export function filedSentence(key: string, without: readonly string[]): string {
  if (without.length === 0) return `${key} is filed.`;
  const files = without.length > 2 ? count(without.length, 'file') : list(without);
  return `${key} is filed, without ${files}.`;
}

export type StagedSender = {
  listAttachments: (key: string) => Promise<ApiResult<Pick<AttachmentList, 'limits'>>>;
  uploadAttachment: (key: string, file: File, confirmed: boolean) => Promise<ApiResult<unknown>>;
};

export async function sendStaged(
  api: StagedSender,
  key: string,
  staged: readonly StagedFile[],
  onStep: (at: number, of: number) => void,
): Promise<Left<File>[]> {
  const left = staged.flatMap(({ file, confirmed, problem }): Left<File>[] =>
    problem === null ? [] : [{ file, confirmed, problem, again: false }],
  );
  const wanted = staged.filter((entry) => entry.problem === null);
  if (wanted.length === 0) return left;
  const listed = await api.listAttachments(key);
  const limits = listed.ok ? listed.data.limits : null;
  let sent = 0;
  for (const [index, { file, confirmed }] of wanted.entries()) {
    onStep(index + 1, wanted.length);
    const refusal = limits === null ? null : checkUpload(file, limits, sent);
    if (refusal !== null) {
      left.push({ file, confirmed, problem: refusal, again: false });
      continue;
    }
    const result = await api.uploadAttachment(key, file, confirmed);
    if (result.ok) sent += 1;
    else left.push({ file, confirmed, ...uploadFailure(result.error, limits) });
  }
  return left;
}

export const GATE_RULE_MESSAGES: ReadonlyMap<string, string> = new Map(
  Object.entries({
    empty: 'Nothing is written here.',
    too_long: `At most ${number(MAX_SECTION_LENGTH)} characters. Shorten it.`,
    secret: 'This looks like a password or key. Take it out.',
    iban: 'This looks like a bank number. Take it out.',
    card: 'This looks like a card number. Take it out.',
    uuid: 'Leave out the long id.',
    email: 'Leave out the e-mail address.',
    url_query: 'Leave out what follows ? or # in links.',
    markdown_image: 'Leave out the picture. Say what you see.',
    mention: 'Leave out the @ before names.',
    quoted: 'Quote 1 word at most.',
    date: 'Leave out the date. Say how long ago.',
    digit_run: 'Leave out 6 or more digits in a row.',
    hex_id: 'Leave out the long code.',
    icd_code: 'Leave out what looks like a diagnosis.',
    evidence_overlap: 'Say it in your own words.',
    proper_noun: 'Use small letters. Capitals look like names.',
    not_clean: 'This looks like personal data. Take it out.',
  }),
);

export const REFUSED_BY_PRIVACY = 'The privacy check refused this text.';

export function ruleMessage(rule: string): string {
  return GATE_RULE_MESSAGES.get(rule) ?? REFUSED_BY_PRIVACY;
}

type NewTicketRefusal = { fields: DraftProblems; line: string | null };

function notFiled(reason: string, fields: DraftProblems = {}): NewTicketRefusal {
  return { fields, line: `Not filed. ${reason}` };
}

const GENERAL_REASONS = new Map<string, string>(
  Object.entries({
    desk_tickets_unavailable: 'The desk takes no tickets by hand now.',
    no_initial_status: 'The workflow has no first status. Ask an admin.',
  }),
);

function namedFields(names: readonly string[]): FieldKey[] {
  return names.flatMap((name) => {
    const key = fieldKeyOf(name.split('.')[0] ?? name);
    return key === null ? [] : [key];
  });
}

function marked(keys: readonly FieldKey[], message: string, otherwise: string): NewTicketRefusal {
  const fields: DraftProblems = {};
  for (const key of keys) fields[key] = message;
  return keys.length === 0 ? notFiled(otherwise) : { fields, line: null };
}

function gateRefusal(failures: readonly GateFailure[]): NewTicketRefusal {
  const fields: DraftProblems = {};
  for (const failure of failures) {
    const key = fieldKeyOf(failure.field);
    if (key !== null) fields[key] = ruleMessage(failure.rule);
  }
  return Object.keys(fields).length === 0
    ? notFiled('The privacy check refused it. Take out personal data.')
    : { fields, line: null };
}

function sectionLabel(templates: TicketTemplates, template: TicketTemplate, field: string): string {
  const sections = [template, ...templates.templates].flatMap((candidate) => candidate.sections);
  return sections.find((section) => section.field === field)?.label ?? field;
}

export function describeNewTicketError(
  error: ApiError,
  templates: TicketTemplates,
  template: TicketTemplate,
): NewTicketRefusal {
  if (error.kind === 'network') return notFiled('The desk does not answer.');
  if (error.kind === 'unauthorized') return notFiled('You are signed out.');
  if (error.kind !== 'request_failed') return notFiled(describeApiError(error));
  const detail = error.detail ?? {};
  switch (error.code) {
    case 'text_refused':
      return gateRefusal(detail.gate ?? []);
    case 'template_section_missing':
      return marked(namedFields(detail.sections ?? []), NEEDED, 'Answer every question.');
    case 'template_section_unknown': {
      const labels = (detail.fields ?? []).map((field) => sectionLabel(templates, template, field));
      return notFiled(`This type has no place for ${labels.length === 0 ? 'a section' : list(labels)}.`);
    }
    case 'invalid_request':
      return marked(namedFields(detail.fields ?? []), 'The desk refused this.', 'The desk refused this.');
    case 'assignee_invalid':
      return notFiled(assigneeProblemMessage(detail.problems));
    case 'unknown_project':
      return notFiled('That project is gone.', { project: GONE });
    default:
      return notFiled(GENERAL_REASONS.get(error.code) ?? describeApiError(error));
  }
}
