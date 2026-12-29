import { TICKET_TEMPLATE_LIST, TICKET_TITLE } from '@desk/domain/ticket-templates.ts';
import type { FreeTextRule } from '@desk/utilities/free-text-gate.ts';
import { brokenVoice } from '@tests/fixtures/voice-rules.ts';
import {
  type ApiError,
  createApiClient,
  type ProjectView,
  type TicketTemplate,
  type TicketTemplates,
  type TicketType,
  type TrackedEnvironment,
} from '@web/api.ts';
import {
  chosenProject,
  clearProblem,
  confirmsFiles,
  createNewTicketMemory,
  type DraftProblems,
  describeNewTicketError,
  draftProblems,
  emptyDraft,
  filedSentence,
  GATE_RULE_MESSAGES,
  hasContent,
  inMore,
  keepsSomething,
  labelsFrom,
  leftBehind,
  MAX_COMPONENT_LENGTH,
  MAX_LABEL_LENGTH,
  MAX_LABELS,
  MAX_SECTION_LENGTH,
  MAX_TITLE_LENGTH,
  moreNote,
  type NewTicketDraft,
  newTicketRequest,
  openingDraft,
  patientNotice,
  peopleSentence,
  placesOf,
  readStoredDraft,
  ruleMessage,
  type StagedFile,
  type StagedSender,
  sendStaged,
  staysSentence,
  storedDraftText,
  templateOf,
  templateParts,
  titleHint,
  withoutGoneProject,
  withoutLockedOut,
  withText,
} from '@web/new-ticket-model.ts';
import { describe, expect, test } from 'vitest';

async function readTemplates(templates: readonly unknown[] = TICKET_TEMPLATE_LIST): Promise<TicketTemplates> {
  const client = createApiClient({
    fetch: async () =>
      new Response(JSON.stringify({ templates, title: TICKET_TITLE, attachments: null }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    onUnauthorized: () => undefined,
  });
  const result = await client.ticketTemplates();
  if (!result.ok) throw new Error('the registry could not be read');
  return result.data;
}

const TEMPLATES = await readTemplates();

function templateFor(type: TicketType, templates = TEMPLATES): TicketTemplate {
  const template = templateOf(templates, type);
  if (template === null) throw new Error(`no template for ${type}`);
  return template;
}

function draftOf(overrides: Partial<NewTicketDraft> = {}): NewTicketDraft {
  return { ...emptyDraft(TEMPLATES), ...overrides };
}

function failed(code: string, status: number, detail?: Record<string, unknown>): ApiError {
  return { kind: 'request_failed', status, code, ...(detail === undefined ? {} : { detail }) };
}

function projectView(key: string, name: string, isDefault = false, privacy: ProjectView['privacy'] = 'standard') {
  return {
    key,
    name,
    isDefault,
    repos: [],
    areaLabels: [],
    issueLabels: [],
    privacy,
    agentEnabled: true,
    agentDailyUsdCap: null,
    revision: 1,
  } satisfies ProjectView;
}

const PROJECTS = [projectView('shop', 'Online shop', true), projectView('kiosk', 'Kiosk app')];

function tracked(key: string, name: string, position: number, project: string): TrackedEnvironment {
  return {
    id: `id-${project}-${key}`,
    project,
    key,
    name,
    position,
    versionField: 'version',
    repo: 'acme/shop',
    isClosing: false,
    graceMs: 0,
    pollIntervalMs: 60_000,
    enabled: false,
  };
}

const ENVIRONMENTS = [
  tracked('production', 'Production', 3, 'shop'),
  tracked('dev', 'Dev', 1, 'shop'),
  tracked('staging', 'Staging', 2, 'shop'),
  tracked('lab', 'Lab', 1, 'kiosk'),
  tracked('production', 'Production', 2, 'kiosk'),
];

const BUG_DRAFT = draftOf({
  type: 'bug',
  title: '  Login button does nothing  ',
  texts: {
    summary: ' the button stays grey ',
    reproduction: '1. open the login page',
    expectedResult: 'the page opens',
    component: 'login',
  },
  environments: ['production', 'staging'],
  severity: 'S2',
  labels: 'login, ui,login,\n ',
  assignees: ['u-me', 'u-bob'],
});

const inShop = chosenProject(BUG_DRAFT, PROJECTS);

describe('the draft of a new ticket', () => {
  test.concurrent('starts on the first template with nothing filled in', () => {
    expect(emptyDraft(TEMPLATES)).toEqual({
      type: 'bug',
      project: null,
      title: '',
      texts: {},
      environments: [],
      severity: null,
      labels: '',
      assignees: [],
    });
    expect(hasContent(emptyDraft(TEMPLATES))).toBe(false);
    expect(hasContent(draftOf({ title: '  ', texts: { summary: ' \n' }, labels: ' ' }))).toBe(false);
    for (const written of [
      draftOf({ title: 'a' }),
      draftOf({ texts: { component: 'x' } }),
      draftOf({ labels: 'a' }),
      draftOf({ severity: 'S4' }),
      draftOf({ environments: ['dev'] }),
      draftOf({ assignees: ['u-bob'] }),
    ]) {
      expect(hasContent(written)).toBe(true);
    }
  });

  test.concurrent('comes back as it was kept, and what cannot be read is no draft', () => {
    expect(readStoredDraft(storedDraftText(BUG_DRAFT, TEMPLATES, 'shop'))).toEqual({ ...BUG_DRAFT, project: 'shop' });
    expect(readStoredDraft('')).toBeNull();
    expect(readStoredDraft('{not json')).toBeNull();
    expect(readStoredDraft(JSON.stringify({ ...BUG_DRAFT, type: 'epic' }))).toBeNull();
    expect(readStoredDraft(JSON.stringify({ title: 'x' }))).toBeNull();
    expect(readStoredDraft(JSON.stringify({ ...BUG_DRAFT, severity: 'S9' }))?.severity).toBeNull();
  });

  test.concurrent('is kept only when something in it differs from a new one', () => {
    expect(storedDraftText(emptyDraft(TEMPLATES), TEMPLATES, 'shop')).toBe('');
    expect(storedDraftText(draftOf({ type: 'task' }), TEMPLATES, 'shop')).not.toBe('');
    expect(storedDraftText(draftOf({ project: 'kiosk' }), TEMPLATES, 'kiosk')).not.toBe('');
    expect(keepsSomething('', 0)).toBe(false);
    expect(keepsSomething(storedDraftText(draftOf({ type: 'task' }), TEMPLATES, null), 0)).toBe(false);
    expect(keepsSomething(storedDraftText(BUG_DRAFT, TEMPLATES, null), 0)).toBe(true);
    expect(keepsSomething('', 1)).toBe(true);
    expect(createNewTicketMemory()).toEqual({ files: [], aside: null, nextId: 1 });
  });

  test.concurrent('keeps its project once something is written, else follows the page', () => {
    const written = draftOf({ project: 'shop', title: 'Cart' });
    const chosenOnly = draftOf({ project: 'shop' });

    expect(openingDraft(null, TEMPLATES, 'kiosk', false).project).toBe('kiosk');
    expect(openingDraft(written, TEMPLATES, 'kiosk', false).project).toBe('shop');
    expect(openingDraft(chosenOnly, TEMPLATES, 'kiosk', false).project).toBe('kiosk');
    expect(openingDraft(chosenOnly, TEMPLATES, 'kiosk', true).project).toBe('shop');
    expect(openingDraft(draftOf({ title: 'Cart' }), TEMPLATES, 'kiosk', false).project).toBe('kiosk');
    expect(openingDraft(draftOf({ type: 'task' }), TEMPLATES, null, false).type).toBe('task');
  });

  test.concurrent('falls back to the first type when the desk no longer has its type', async () => {
    const bugOnly = await readTemplates(TICKET_TEMPLATE_LIST.filter((template) => template.type === 'bug'));

    expect(openingDraft(draftOf({ type: 'task', title: 'x' }), bugOnly, null, false).type).toBe('bug');
  });

  test.concurrent('an edit replaces one text, and clearing a problem leaves the others', () => {
    const problems: DraftProblems = { title: 'It needs a title.', summary: 'Fill this in.' };

    expect(withText(draftOf(), 'summary', 'x').texts).toEqual({ summary: 'x' });
    expect(clearProblem(problems, 'title')).toEqual({ summary: 'Fill this in.' });
  });
});

describe('the parts of a type', () => {
  test.concurrent.each(TICKET_TEMPLATE_LIST.map((template) => template.type))(
    'shows every section of the %s template in its place',
    (type) => {
      const parts = templateParts(templateFor(type));
      const shown = [
        ...parts.questions.map((question) => question.section),
        ...[parts.component?.section, parts.environments, parts.severity].flatMap((section) => section ?? []),
      ];

      expect(shown.map((section) => section.id).sort()).toEqual(
        templateFor(type)
          .sections.map((section) => section.id)
          .sort(),
      );
    },
  );

  test.concurrent('asks the questions in the order of the server, and the rest apart', () => {
    const bug = templateParts(templateFor('bug'));

    expect(bug.questions.map((question) => question.section.label)).toEqual([
      'Current situation',
      'Steps to reproduce',
      'Expected result',
    ]);
    expect(bug.component?.field).toBe('component');
    expect(bug.environments?.field).toBe('environments');
    expect(bug.severity?.field).toBe('severity');
    expect(templateParts(templateFor('task'))).toMatchObject({ environments: null, severity: null });
  });

  test.concurrent('asks a question a template adds later', async () => {
    const task = TICKET_TEMPLATE_LIST.filter((template) => template.type === 'task');
    const added = await readTemplates(
      task.map((template) => ({
        ...template,
        sections: [
          ...template.sections,
          {
            id: 'rollback',
            field: 'reproduction' as const,
            label: 'Way back',
            required: true,
            input: 'line' as const,
            help: '',
            placeholder: 'How to undo it',
          },
        ],
      })),
    );
    const template = templateFor('task', added);
    const draft = draftOf({ type: 'task', title: 't', texts: { summary: 'a', acceptanceCriteria: 'b' } });

    expect(templateParts(template).questions.at(-1)?.section.label).toBe('Way back');
    expect(draftProblems(draft, template, chosenProject(draft, PROJECTS))).toEqual({
      reproduction: 'Fill this in.',
    });
    const written = withText(draft, 'reproduction', ' Revert the change ');
    expect(newTicketRequest(written, template, 'shop', null)).toMatchObject({ reproduction: 'Revert the change' });
  });
});

describe('mistakes of a new ticket', () => {
  test.concurrent.each(TICKET_TEMPLATE_LIST.map((template) => template.type))(
    'a blank %s draft needs the title and exactly the sections the registry marks required',
    (type) => {
      const required = templateFor(type)
        .sections.filter((section) => section.required)
        .map((section) => section.field);
      const draft = draftOf({ type, texts: { summary: '   ' } });

      const problems = draftProblems(draft, templateFor(type), chosenProject(draft, PROJECTS));

      expect(Object.keys(problems).sort()).toEqual(['title', ...required].sort());
      expect(problems.title).toBe('It needs a title.');
    },
  );

  test.concurrent('a filled bug draft has no problems, and each missing answer is marked', () => {
    const partial = draftOf({ title: 'x', texts: { summary: 'a', expectedResult: 'b' } });

    expect(draftProblems(BUG_DRAFT, templateFor('bug'), inShop)).toEqual({});
    expect(draftProblems(partial, templateFor('bug'), inShop)).toEqual({ reproduction: 'Fill this in.' });
  });

  test.concurrent('a text longer than the desk takes is refused at its field', () => {
    const long = draftOf({
      title: 'x'.repeat(MAX_TITLE_LENGTH + 1),
      texts: {
        summary: 'a'.repeat(MAX_SECTION_LENGTH + 1),
        reproduction: 'b'.repeat(MAX_SECTION_LENGTH),
        expectedResult: 'c',
        component: 'd'.repeat(MAX_COMPONENT_LENGTH + 1),
      },
    });

    expect(draftProblems(long, templateFor('bug'), inShop)).toEqual({
      title: 'At most 200 characters. This has 201.',
      summary: 'At most 4,000 characters. This has 4,001.',
      component: 'At most 200 characters. This has 201.',
    });
    const log = draftOf({ title: 'x', texts: { summary: `  ${'a'.repeat(4_200)}  `, expectedResult: 'b' } });
    expect(draftProblems(log, templateFor('bug'), inShop).summary).toBe('At most 4,000 characters. This has 4,200.');
  });

  test.concurrent('labels follow the limits of the server schema', () => {
    const many = Array.from({ length: MAX_LABELS + 1 }, (_, index) => `l${index}`).join(',');
    const long = 'x'.repeat(MAX_LABEL_LENGTH + 1);
    const base = { title: 't', texts: { summary: 'a', expectedResult: 'b', reproduction: 'c' } };
    const problemsOf = (labels: string) => draftProblems(draftOf({ ...base, labels }), templateFor('bug'), inShop);

    expect(problemsOf(many).labels).toBe('At most 50 labels. This has 51.');
    expect(problemsOf(long).labels).toBe('A label has at most 64 characters. This has 65.');
    expect(problemsOf('x'.repeat(MAX_LABEL_LENGTH))).toEqual({});
  });

  test.concurrent('labels split on commas and new lines, trimmed and without repeats', () => {
    expect(labelsFrom(' a, b ,a\n\nc,, ')).toEqual(['a', 'b', 'c']);
    expect(labelsFrom('   ')).toEqual([]);
    expect(labelsFrom('customer   seen, customer seen')).toEqual(['customer seen']);
  });

  test.concurrent('those under More open it', () => {
    expect(inMore({ title: 'x', summary: 'x', severity: 'x', project: 'x' })).toBe(false);
    expect(inMore({ component: 'x' })).toBe(true);
    expect(inMore({ labels: 'x' })).toBe(true);
    expect(inMore({ environments: 'x' })).toBe(true);
  });
});

describe('the project of a new ticket', () => {
  test.concurrent('the only project is taken, whatever the draft said', () => {
    const only = [projectView('desk', 'Default', true)];

    expect(chosenProject(draftOf(), only)).toMatchObject({ key: 'desk', name: 'Default', missing: false });
    expect(chosenProject(draftOf({ project: 'gone' }), only)).toMatchObject({ key: 'desk', missing: false });
  });

  test.concurrent('the default project is taken until the person picks another', () => {
    expect(chosenProject(draftOf(), PROJECTS)).toMatchObject({ key: 'shop', name: 'Online shop', missing: false });
    expect(chosenProject(draftOf({ project: 'kiosk' }), PROJECTS)).toMatchObject({ key: 'kiosk' });
  });

  test.concurrent('a project is required once the list is read, and it must still be in the list', () => {
    const noDefault = PROJECTS.map((project) => ({ ...project, isDefault: false }));
    const written = { ...BUG_DRAFT, project: null };
    const gone = { ...BUG_DRAFT, project: 'gone' };

    expect(draftProblems(written, templateFor('bug'), chosenProject(written, noDefault))).toEqual({
      project: 'Choose a project.',
    });
    expect(draftProblems(gone, templateFor('bug'), chosenProject(gone, PROJECTS))).toEqual({
      project: 'That project is gone. Choose another.',
    });
    expect(draftProblems(gone, templateFor('bug'), chosenProject(gone, null))).toEqual({});
  });

  test.concurrent('an unread list sends what the draft has, and nothing when it has nothing', () => {
    expect(chosenProject(draftOf({ project: 'kiosk' }), null)).toMatchObject({ key: 'kiosk', missing: false });
    expect(Object.keys(newTicketRequest(BUG_DRAFT, templateFor('bug'), null, null))).not.toContain('project');
    expect(newTicketRequest(BUG_DRAFT, templateFor('bug'), 'kiosk', null).project).toBe('kiosk');
  });

  test.concurrent('an unknown project is marked on its word, and the line says what happened', () => {
    expect(describeNewTicketError(failed('unknown_project', 400), TEMPLATES, templateFor('bug'))).toEqual({
      fields: { project: 'That project is gone. Choose another.' },
      line: 'Not filed. That project is gone.',
    });
  });
});

describe('the request of a new ticket', () => {
  test.concurrent('a bug sends its trimmed answers, environments, severity, labels and assignees', () => {
    expect(newTicketRequest(BUG_DRAFT, templateFor('bug'), 'shop', placesOf(ENVIRONMENTS, 'shop'))).toEqual({
      type: 'bug',
      title: 'Login button does nothing',
      summary: 'the button stays grey',
      reproduction: '1. open the login page',
      expectedResult: 'the page opens',
      component: 'login',
      environments: ['staging', 'production'],
      severity: 'S2',
      labels: ['login', 'ui'],
      assignees: ['id:u-me', 'id:u-bob'],
      project: 'shop',
    });
  });

  test.concurrent('a draft with nothing optional sends only the type, the title and the filled text', () => {
    const draft = draftOf({ title: 'Export', texts: { summary: 'a', expectedResult: 'b', component: '   ' } });

    expect(newTicketRequest(draft, templateFor('feature'), null, null)).toEqual({
      type: 'feature',
      title: 'Export',
      summary: 'a',
      expectedResult: 'b',
    });
  });

  test.concurrent('switching type keeps the text of shared sections and sends nothing the type lacks', () => {
    const request = (draft: NewTicketDraft, type: TicketType) =>
      newTicketRequest(draft, templateFor(type), 'shop', null);
    const asFeature = request(BUG_DRAFT, 'feature');
    const asTask = request(BUG_DRAFT, 'task');

    expect(asFeature).toMatchObject({
      type: 'feature',
      summary: 'the button stays grey',
      expectedResult: 'the page opens',
      component: 'login',
    });
    expect(asTask).toMatchObject({ type: 'task', summary: 'the button stays grey', component: 'login' });
    for (const sent of [asFeature, asTask]) {
      expect(sent).not.toHaveProperty('reproduction');
      expect(sent).not.toHaveProperty('environments');
      expect(sent).not.toHaveProperty('severity');
    }
    expect(asTask).not.toHaveProperty('expectedResult');
    expect(request({ ...BUG_DRAFT, type: 'feature' }, 'bug')).toEqual(request(BUG_DRAFT, 'bug'));
  });

  test.concurrent('what a type does not take is named once, by the label of the first template that has it', () => {
    expect(leftBehind(BUG_DRAFT, TEMPLATES, templateFor('feature'))).toEqual([
      { label: 'Steps to reproduce', many: false },
      { label: 'Environments', many: true },
      { label: 'Severity', many: false },
    ]);
    expect(leftBehind(BUG_DRAFT, TEMPLATES, templateFor('bug'))).toEqual([]);
    expect(leftBehind(draftOf(), TEMPLATES, templateFor('task'))).toEqual([]);
  });

  test.concurrent('the line says that it stays and does not go along', () => {
    expect(staysSentence([])).toBeNull();
    expect(staysSentence([{ label: 'Steps to reproduce', many: false }])).toBe(
      'Steps to reproduce stays here, but does not go along.',
    );
    expect(staysSentence([{ label: 'Environments', many: true }])).toBe('Environments stay here, but do not go along.');
    expect(staysSentence(leftBehind(BUG_DRAFT, TEMPLATES, templateFor('task')))).toBe(
      'Steps to reproduce, Expected result, Environments and Severity stay here, but do not go along.',
    );
  });
});

describe('environments of a new ticket', () => {
  test.concurrent('are those of the chosen project, by their names, in the order of the way out', () => {
    expect(placesOf(ENVIRONMENTS, 'shop')).toEqual([
      { key: 'dev', name: 'Dev' },
      { key: 'staging', name: 'Staging' },
      { key: 'production', name: 'Production' },
    ]);
    expect(placesOf(ENVIRONMENTS, 'kiosk')?.map((place) => place.key)).toEqual(['lab', 'production']);
    expect(placesOf(ENVIRONMENTS, 'empty')).toEqual([]);
    expect(placesOf(ENVIRONMENTS, null)).toBeNull();
    expect(placesOf(null, 'shop')).toBeNull();
  });

  test.concurrent('that the project does not have are not sent, unless the list is not read', () => {
    const chosen = { ...BUG_DRAFT, environments: ['dev', 'production'] };

    expect(newTicketRequest(chosen, templateFor('bug'), 'kiosk', placesOf(ENVIRONMENTS, 'kiosk')).environments).toEqual(
      ['production'],
    );
    expect(newTicketRequest(chosen, templateFor('bug'), 'kiosk', null).environments).toEqual(['dev', 'production']);
    expect(newTicketRequest(chosen, templateFor('bug'), 'kiosk', [])).not.toHaveProperty('environments');
  });
});

describe('the sentences of the dialog', () => {
  test.concurrent('name the people, you first, or say that nobody has it', () => {
    const people = [
      { id: 'u-me', handle: 'alice', displayName: 'Alice Novak' },
      { id: 'u-bob', handle: 'bob', displayName: 'Bob Miller' },
      { id: 'u-emil', handle: 'emil', displayName: null },
    ];

    expect(peopleSentence([], people, 'u-me')).toBe('Unassigned');
    expect(peopleSentence(['u-bob', 'u-me'], people, 'u-me')).toBe('You and Bob');
    expect(peopleSentence(['u-emil', 'u-gone'], people, 'u-me')).toBe('emil and somebody');
    expect(peopleSentence(['u-bob', 'u-me'], null, 'u-me')).toBe('2 people');
  });

  test.concurrent('say in short what More holds', () => {
    const parts = templateParts(templateFor('bug'));
    const places = placesOf(ENVIRONMENTS, 'shop');

    expect(moreNote(draftOf(), parts, places)).toBe('');
    expect(moreNote(BUG_DRAFT, parts, places)).toBe('on Staging and Production, login and login, ui');
    expect(moreNote(draftOf({ labels: 'export' }), parts, places)).toBe('export');
    expect(moreNote(BUG_DRAFT, templateParts(templateFor('task')), places)).toBe('login and login, ui');
  });

  test.concurrent('say what was filed and which files did not come with it', () => {
    expect(filedSentence('KIOSK-12', [])).toBe('KIOSK-12 is filed.');
    expect(filedSentence('KIOSK-12', ['a.md'])).toBe('KIOSK-12 is filed, without a.md.');
    expect(filedSentence('KIOSK-12', ['a.md', 'b.md'])).toBe('KIOSK-12 is filed, without a.md and b.md.');
    expect(filedSentence('KIOSK-12', ['a.md', 'b.md', 'c.md'])).toBe('KIOSK-12 is filed, without 3 files.');
  });

  test.concurrent('warn about patient data only where the project refuses it, and say nothing about GitHub', () => {
    expect(patientNotice('healthcare-de')).toBe('No patient data. Use test data.');
    expect(patientNotice('standard')).toBeNull();
    expect(patientNotice('off')).toBeNull();
    expect(titleHint('healthcare-de', TICKET_TITLE.help)).toBe(TICKET_TITLE.help);
    expect(titleHint('standard', TICKET_TITLE.help)).toBeNull();
    expect(titleHint('off', TICKET_TITLE.help)).toBeNull();
    expect(chosenProject(draftOf({ project: 'kiosk' }), null).privacy).toBe('healthcare-de');
    expect([confirmsFiles('healthcare-de'), confirmsFiles('standard'), confirmsFiles('off')]).toEqual([
      true,
      false,
      false,
    ]);
  });

  test.concurrent('keep the voice of the desk', () => {
    const sentences = [
      filedSentence('KIOSK-12', ['a.md', 'b.md']),
      patientNotice('healthcare-de') ?? '',
      'Choose a project.',
      'That project is gone. Choose another.',
      ...Object.values(draftProblems(draftOf({ title: 'x'.repeat(201) }), templateFor('bug'), inShop)),
      ...[
        failed('text_refused', 422),
        failed('no_initial_status', 409),
        failed('desk_tickets_unavailable', 503),
        failed('template_section_missing', 400),
        failed('invalid_request', 400),
        { kind: 'network' } as const,
        { kind: 'unauthorized' } as const,
      ].map((error) => describeNewTicketError(error, TEMPLATES, templateFor('bug')).line ?? ''),
    ];

    expect(sentences.flatMap(brokenVoice)).toEqual([]);
  });
});

describe('what the dialog says about a refusal', () => {
  const RULES: Record<FreeTextRule, true> = {
    empty: true,
    too_long: true,
    secret: true,
    iban: true,
    card: true,
    uuid: true,
    email: true,
    url_query: true,
    markdown_image: true,
    mention: true,
    quoted: true,
    date: true,
    digit_run: true,
    hex_id: true,
    icd_code: true,
    evidence_overlap: true,
    proper_noun: true,
    not_clean: true,
  };

  const viewOf = (error: ApiError, type: TicketType = 'bug') =>
    describeNewTicketError(error, TEMPLATES, templateFor(type));

  test.concurrent('every rule of the typed-text gate has its own plain sentence', () => {
    const messages = Object.keys(RULES).map((rule) => ruleMessage(rule));

    expect([...GATE_RULE_MESSAGES.keys()].sort()).toEqual(Object.keys(RULES).sort());
    expect(new Set(messages).size).toBe(messages.length);
    expect(ruleMessage('proper_noun')).toBe('Use small letters. Capitals look like names.');
    expect(ruleMessage('email')).toBe('Leave out the e-mail address.');
    expect(ruleMessage('digit_run')).toBe('Leave out 6 or more digits in a row.');
    expect(ruleMessage('a_rule_added_later')).toContain('privacy check');
  });

  test.concurrent('a refused title and answers are shown on their fields, and nothing else is said', () => {
    const view = viewOf(
      failed('text_refused', 422, {
        gate: [
          { field: 'title', rule: 'proper_noun' },
          { field: 'summary', rule: 'email' },
          { field: 'labels', rule: 'digit_run' },
        ],
      }),
    );

    expect(view).toEqual({
      fields: {
        title: ruleMessage('proper_noun'),
        summary: ruleMessage('email'),
        labels: ruleMessage('digit_run'),
      },
      line: null,
    });
  });

  test.concurrent('a refusal with no field the dialog has gets the general line', () => {
    const none = viewOf(failed('text_refused', 422));
    const unknown = viewOf(failed('text_refused', 422, { gate: [{ field: 'surprise', rule: 'date' }] }));

    expect(none).toEqual({ fields: {}, line: 'Not filed. The privacy check refused it. Take out personal data.' });
    expect(unknown).toEqual(none);
  });

  test.concurrent('a missing answer is marked on its field', () => {
    const view = viewOf(
      failed('template_section_missing', 400, { sections: ['acceptanceCriteria', 'summary'] }),
      'task',
    );

    expect(view).toEqual({
      fields: { acceptanceCriteria: 'Fill this in.', summary: 'Fill this in.' },
      line: null,
    });
    expect(viewOf(failed('template_section_missing', 400)).line).toBe('Not filed. Answer every question.');
  });

  test.concurrent('a section the type does not have is named', () => {
    expect(viewOf(failed('template_section_unknown', 400, { fields: ['reproduction'] }), 'task').line).toBe(
      'Not filed. This type has no place for Steps to reproduce.',
    );
    expect(viewOf(failed('template_section_unknown', 400)).line).toContain('a section');
  });

  test.concurrent('a refused assignee list says why, by the first problem, and marks no field', () => {
    const lines = [
      viewOf(failed('assignee_invalid', 400, { problems: [{ reason: 'unknown', index: 1 }] })),
      viewOf(failed('assignee_invalid', 400, { problems: [{ reason: 'too_many', index: null }] })),
      viewOf(failed('assignee_invalid', 400)),
    ];

    expect(lines[0]?.line).toBe('Not filed. Somebody you chose is gone or locked out. Choose again.');
    expect(lines[1]?.line).toBe('Not filed. At most 10 people.');
    expect(lines[2]?.line).toContain('Choose again.');
    expect(lines.map((view) => view.fields)).toEqual([{}, {}, {}]);
  });

  test.concurrent('an invalid value is marked on the field its path starts with', () => {
    expect(viewOf(failed('invalid_request', 400, { fields: ['labels.0', 'title', 'nonsense'] }))).toEqual({
      fields: { labels: 'The desk refused this.', title: 'The desk refused this.' },
      line: null,
    });
    expect(viewOf(failed('invalid_request', 400)).line).toBe('Not filed. The desk refused this.');
  });

  test.concurrent.each([
    [failed('desk_tickets_unavailable', 503), 'takes no tickets by hand now'],
    [failed('no_initial_status', 409), 'no first status. Ask an admin.'],
    [failed('forbidden', 403), 'You may not do that.'],
    [failed('something_new', 500), 'The desk made a mistake. Try again.'],
    [{ kind: 'network' }, 'The desk does not answer.'],
    [{ kind: 'unauthorized' }, 'You are signed out.'],
    [{ kind: 'invalid_response' }, 'sent an unreadable answer'],
  ] satisfies [ApiError, string][])('%j reads as a line under the button', (error, text) => {
    const view = viewOf(error);

    expect(view.fields).toEqual({});
    expect(view.line).toMatch(/^Not filed\. /);
    expect(view.line).toContain(text);
  });
});

describe('the files of a new ticket', () => {
  const file = (name: string, size = 10) => new File(['x'.repeat(size)], name, { type: 'text/markdown' });
  const staged = (...files: File[]): StagedFile[] =>
    files.map((entry, at) => ({ id: at + 1, file: entry, confirmed: at === 0, problem: null }));

  function fakeApi(answers: Record<string, ApiError>, limits = { maxBytes: 100, perTicket: 20 }) {
    const sent: [string, boolean][] = [];
    const api: StagedSender = {
      listAttachments: async () => ({ ok: true, data: { limits } }),
      uploadAttachment: async (_key, upload, confirmed) => {
        sent.push([upload.name, confirmed]);
        const error = answers[upload.name];
        return error === undefined ? { ok: true, data: null } : { ok: false, error };
      },
    };
    return { api, sent };
  }

  test.concurrent('go one after the other, and what did not make it comes back with why', async () => {
    const { api, sent } = fakeApi({ 'b.md': { kind: 'network' } });
    const steps: number[] = [];

    const left = await sendStaged(api, 'DESK-1', staged(file('a.md'), file('b.md'), file('c.md')), (at) =>
      steps.push(at),
    );

    expect(sent).toEqual([
      ['a.md', true],
      ['b.md', false],
      ['c.md', false],
    ]);
    expect(steps).toEqual([1, 2, 3]);
    expect(left.map((entry) => [entry.file.name, entry.confirmed, entry.problem])).toEqual([
      ['b.md', false, expect.stringContaining('The desk does not answer.')],
    ]);
  });

  test.concurrent('one that is too large or one too many is not sent, and says the limit', async () => {
    const { api, sent } = fakeApi({}, { maxBytes: 100, perTicket: 2 });

    const left = await sendStaged(
      api,
      'DESK-1',
      staged(file('big.md', 101), file('a.md'), file('b.md'), file('c.md')),
      () => undefined,
    );

    expect(sent.map(([name]) => name)).toEqual(['a.md', 'b.md']);
    expect(left.map((entry) => [entry.file.name, entry.problem])).toEqual([
      ['big.md', 'Too large: 101 B. The limit is 100 B.'],
      ['c.md', 'A ticket holds at most 2 files. Remove 1 first.'],
    ]);
  });
});

describe('a file that was refused when it was chosen', () => {
  test.concurrent('is not sent, comes back with its reason, and the steps count only what goes', async () => {
    const sent: string[] = [];
    const api: StagedSender = {
      listAttachments: async () => ({ ok: true, data: { limits: { maxBytes: 100, perTicket: 20 } } }),
      uploadAttachment: async (_key, upload) => {
        sent.push(upload.name);
        return { ok: true, data: null };
      },
    };
    const note = (name: string) => new File(['x'], name, { type: 'text/markdown' });
    const staged = [
      { id: 1, file: note('big.md'), confirmed: false, problem: 'The file is too large.' },
      { id: 2, file: note('a.md'), confirmed: false, problem: null },
    ];
    const steps: [number, number][] = [];

    const left = await sendStaged(api, 'DESK-1', staged, (at, of) => steps.push([at, of]));

    expect(sent).toEqual(['a.md']);
    expect(steps).toEqual([[1, 1]]);
    expect(left).toEqual([
      { file: staged[0]?.file, confirmed: false, problem: 'The file is too large.', again: false },
    ]);
  });
});

describe('a kept draft that no longer fits', () => {
  const projects = [projectView('DESK', 'Back office', true), projectView('SHOP', 'Online shop')];

  test.concurrent("goes to the page's project when its own is gone, and says so", () => {
    const moved = withoutGoneProject(draftOf({ project: 'ZAP' }), projects, 'SHOP');

    expect(moved).toEqual({ draft: draftOf({ project: 'SHOP' }), note: 'ZAP is gone. This goes to Online shop.' });
    expect(withoutGoneProject(draftOf({ project: 'ZAP' }), projects, null)?.note).toBe(
      'ZAP is gone. This goes to Back office.',
    );
    expect(withoutGoneProject(draftOf({ project: 'ZAP' }), projects, 'ZAP')?.draft.project).toBe('DESK');
  });

  test.concurrent('stays where its project is still there or was never chosen', () => {
    expect(withoutGoneProject(draftOf({ project: 'SHOP' }), projects, 'DESK')).toBeNull();
    expect(withoutGoneProject(draftOf({ project: null }), projects, 'DESK')).toBeNull();
  });

  test.concurrent('takes out whoever is locked out, and names them', () => {
    const people = [
      { id: 'u-bob', handle: 'bob', displayName: 'Bob Miller' },
      { id: 'u-dana', handle: 'dana', displayName: 'Dana Fischer', lockedOut: true },
      { id: 'u-emil', handle: 'emil', displayName: null, lockedOut: true },
    ];

    expect(withoutLockedOut(draftOf({ assignees: ['u-bob', 'u-dana'] }), people)).toEqual({
      draft: draftOf({ assignees: ['u-bob'] }),
      note: 'Dana is locked out.',
    });
    expect(withoutLockedOut(draftOf({ assignees: ['u-dana', 'u-emil'] }), people)?.note).toBe(
      'Dana and emil are locked out.',
    );
    expect(withoutLockedOut(draftOf({ assignees: ['u-bob', 'u-gone'] }), people)).toBeNull();
  });
});
