import { applyTheme } from '@web/theme/theme.ts';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { type Locator, page, userEvent } from 'vitest/browser';
import { inBothModes, settled, sideways } from './axe-checks.ts';
import { workflowOf } from './pages-desk.tsx';
import { NOTHING_SET_UP, openSettings, type SettingsState } from './settings-desk.tsx';
import { barButton, barSays } from './settings-desk-parts.ts';
import { filled } from './settings-filled.ts';

const testId = (id: string) => page.getByTestId(id);

const WIDTHS = [320, 375, 768, 1024, 1440] as const;
const AXE_WIDTHS = [375, 1440] as const;

type PageCase = {
  name: string;
  path: string;
  ready: () => Locator;
  state?: () => Partial<SettingsState>;
};

const PAGES: readonly PageCase[] = [
  { name: 'the projects', path: '/settings/projects', ready: () => testId('projects-list') },
  { name: 'a new project', path: '/settings/projects/new', ready: () => testId('new-project-form') },
  { name: 'general', path: '/settings/projects/SHOP', ready: () => testId('project-form') },
  { name: 'error sources', path: '/settings/projects/SHOP/sources', ready: () => testId('error-sources-editor') },
  { name: 'repositories', path: '/settings/projects/SHOP/repositories', ready: () => testId('settings-repositories') },
  { name: 'environments', path: '/settings/projects/SHOP/environments', ready: () => testId('settings-environments') },
  { name: 'privacy', path: '/settings/projects/SHOP/privacy', ready: () => testId('privacy-form') },
  { name: 'ignore rules', path: '/settings/projects/SHOP/ignored', ready: () => testId('ignore-rule').first() },
  { name: 'the agent of a project', path: '/settings/projects/SHOP/agent', ready: () => testId('project-agent-form') },
  { name: 'name and accent', path: '/settings/desk', ready: () => testId('installation-form') },
  { name: 'the workflow', path: '/settings/desk/workflow', ready: () => testId('workflow-editor') },
  { name: 'release tracking', path: '/settings/desk/release-tracking', ready: () => testId('settings-tracking') },
  { name: 'the agent of the desk', path: '/settings/desk/agent', ready: () => testId('agent-form') },
  { name: 'people', path: '/settings/people', ready: () => testId('people-list') },
  {
    name: 'the first run guide',
    path: '/today',
    ready: () => testId('new-project-form'),
    state: () => ({ projects: [], sources: [], setup: NOTHING_SET_UP }),
  },
];

beforeEach(() => {
  window.localStorage.clear();
  document.documentElement.lang = 'en';
});

afterEach(() => {
  applyTheme('system');
});

describe('no finding and no sideways scroll', () => {
  test.each(PAGES)('$name does not scroll sideways from 320 to 1440 pixels', async ({ path, ready, state }) => {
    await page.viewport(1440, 900);
    await openSettings(path, state?.() ?? filled());
    await expect.element(ready()).toBeVisible();

    for (const width of WIDTHS) {
      await page.viewport(width, 900);
      await settled();
      await expect.poll(sideways, { message: `${width}px` }).toEqual([]);
    }
  });

  test.each(PAGES.flatMap((entry) => AXE_WIDTHS.map((width) => ({ ...entry, width }))))(
    '$name has no finding at $width pixels',
    async ({ path, ready, state, width }) => {
      await page.viewport(width, 900);
      await openSettings(path, state?.() ?? filled());
      await expect.element(ready()).toBeVisible();
      window.scrollTo(0, 0);

      await inBothModes();
    },
  );

  test('the sources page with a new source and its token on a phone', async () => {
    await page.viewport(320, 800);
    await openSettings('/settings/projects/SHOP/sources', filled());
    await testId('error-sources-add').click();
    await testId('offer-otlp').click();
    await expect.element(testId('error-source-form')).toBeVisible();
    await expect.poll(sideways).toEqual([]);
    await testId('error-source-save').click();
    await expect.element(testId('issued-source-otlp')).toBeVisible();

    await expect.poll(sideways).toEqual([]);
    window.scrollTo(0, 0);
    await inBothModes();
  });
});

type LoadCase = {
  name: string;
  path: string;
  request: string;
  loading: string;
  failed: string;
  ready: string;
  retry?: string;
};

const LOADS: readonly LoadCase[] = [
  {
    name: 'the projects',
    path: '/settings/projects',
    request: 'GET /api/project-overview',
    loading: 'projects-loading',
    failed: 'projects-error',
    ready: 'projects-list',
    retry: 'Try again',
  },
  {
    name: 'a project',
    path: '/settings/projects/SHOP',
    request: 'GET /api/projects/SHOP',
    loading: 'project-loading',
    failed: 'project-error',
    ready: 'project-form',
    retry: 'Try again',
  },
  {
    name: 'error sources',
    path: '/settings/projects/SHOP/sources',
    request: 'GET /api/projects/SHOP/error-sources',
    loading: 'error-sources-loading',
    failed: 'error-sources-error',
    ready: 'error-sources-editor',
    retry: 'Try again',
  },
  {
    name: 'environments',
    path: '/settings/projects/SHOP/environments',
    request: 'GET /api/projects/SHOP/environments',
    loading: 'environments-loading',
    failed: 'environments-error',
    ready: 'settings-environments',
    retry: 'Try again',
  },
  {
    name: 'environments without their statuses',
    path: '/settings/projects/SHOP/environments',
    request: 'GET /api/workflow',
    loading: 'environments-workflow-loading',
    failed: 'environments-unavailable',
    ready: 'settings-environments',
    retry: 'Try again',
  },
  {
    name: 'ignore rules',
    path: '/settings/projects/SHOP/ignored',
    request: 'GET /api/projects/SHOP/ignore-rules',
    loading: 'ignore-rules-loading',
    failed: 'ignore-rules-error',
    ready: 'ignore-rules-empty',
    retry: 'Try again',
  },
  {
    name: 'today of the agent',
    path: '/settings/projects/SHOP/agent',
    request: 'GET /api/agent',
    loading: 'agent-loading',
    failed: 'agent-error',
    ready: 'project-agent-form',
    retry: 'Try again',
  },
  {
    name: 'the workflow',
    path: '/settings/desk/workflow',
    request: 'GET /api/workflow',
    loading: 'workflow-loading',
    failed: 'workflow-error',
    ready: 'workflow-editor',
    retry: 'Try again',
  },
  {
    name: 'release tracking',
    path: '/settings/desk/release-tracking',
    request: 'GET /api/release-tracking/rules',
    loading: 'tracking-loading',
    failed: 'tracking-error',
    ready: 'settings-tracking',
    retry: 'Try again',
  },
  {
    name: 'the agent of the desk',
    path: '/settings/desk/agent',
    request: 'GET /api/agent',
    loading: 'agent-loading',
    failed: 'agent-error',
    ready: 'agent-form',
    retry: 'Try again',
  },
  {
    name: 'people',
    path: '/settings/people',
    request: 'GET /api/users',
    loading: 'people-loading',
    failed: 'people-error',
    ready: 'settings-people',
    retry: 'Try again',
  },
];

describe('while a page is read, and when it cannot be', () => {
  beforeEach(async () => {
    await page.viewport(1440, 900);
  });

  test.each(LOADS)('$name shows that it loads', async ({ path, request, loading }) => {
    const desk = await openSettings('/connect');
    desk.hang(request);
    await desk.go(path);

    await expect.element(testId(loading).first()).toBeVisible();
  });

  test.each(LOADS)('$name says that it failed and reads again', async ({ path, request, failed, ready, retry }) => {
    const desk = await openSettings('/connect');
    desk.override(request, 500, { error: 'internal' });
    await desk.go(path);
    await expect.element(testId(failed).first()).toBeVisible();

    desk.restore(request);
    await testId(failed)
      .first()
      .getByRole('button', { name: retry ?? 'Try again' })
      .click();

    await expect.element(testId(ready).first()).toBeVisible();
  });

  test.each(LOADS)(
    '$name gives the focus to the heading of what follows Try again',
    async ({ path, request, failed, ready }) => {
      const desk = await openSettings('/connect');
      desk.override(request, 500, { error: 'internal' });
      await desk.go(path);
      const again = () => testId(failed).first().getByRole('button', { name: 'Try again' });
      const heading = () => page.getByRole('heading', { level: 1 });
      await expect.element(again()).toBeVisible();

      const release = desk.hold(request);
      await again().click();
      desk.override(request, 500, { error: 'internal' });
      release();

      await expect.element(again()).toBeVisible();
      await expect.element(heading()).toHaveFocus();
      desk.restore(request);
      await again().click();
      await expect.element(testId(ready).first()).toBeVisible();
      await expect.element(heading()).toHaveFocus();
    },
  );

  test('name and accent show that they load, and say that they failed', async () => {
    const desk = await openSettings('/connect');
    await expect.element(testId('panel')).toBeVisible();
    desk.hang('GET /api/installation');
    await desk.go('/settings/desk');
    await expect.element(testId('installation-loading')).toBeVisible();

    await desk.go('/connect');
    await expect.element(testId('connect-page')).toBeVisible();
    desk.override('GET /api/installation', 500, { error: 'internal' });
    await desk.go('/settings/desk');

    await expect.element(testId('installation-error')).toBeVisible();
  });
});

describe('what a page holds when there is nothing yet', () => {
  test.each([
    {
      name: 'projects without a source',
      path: '/settings/projects',
      shown: 'projects-list',
      text: 'No error source is connected.',
    },
    {
      name: 'error sources',
      path: '/settings/projects/SHOP/sources',
      shown: 'panel-text',
      text: 'No error reaches Online shop yet.',
    },
    {
      name: 'repositories',
      path: '/settings/projects/SHOP/repositories',
      shown: 'panel-text',
      text: 'This project has no repository.',
    },
    {
      name: 'environments',
      path: '/settings/projects/SHOP/environments',
      shown: 'settings-environments',
      text: 'Add a repository first.',
    },
    {
      name: 'ignore rules',
      path: '/settings/projects/SHOP/ignored',
      shown: 'ignore-rules-empty',
      text: 'A rule keeps noise from becoming tickets.',
    },
    {
      name: 'release tracking',
      path: '/settings/desk/release-tracking',
      shown: 'panel-text',
      text: 'Tickets are followed until their fix is live.',
    },
  ])('$name say what that means', async ({ path, shown, text }) => {
    await page.viewport(1440, 900);
    await openSettings(path);

    await expect.element(testId(shown)).toHaveTextContent(text);
  });
});

type WriteCase = {
  name: string;
  path: string;
  request: string;
  fill: () => Promise<void>;
  submit: () => Locator;
  refusal: { status: number; body: unknown };
  problem?: string;
  at?: string;
  sentence: string;
  kept: () => Promise<void>;
  state?: () => Partial<SettingsState>;
};

const value = (id: string, expected: string) => async () => {
  await expect.element(testId(id)).toHaveValue(expected);
};

const WRITES: readonly WriteCase[] = [
  {
    name: 'a new project',
    path: '/settings/projects/new',
    request: 'POST /api/projects',
    fill: async () => {
      await testId('project-name-input').fill('Website');
      await testId('project-key').fill('WEB');
    },
    submit: () => testId('project-save'),
    refusal: { status: 409, body: { error: 'key_taken', conflicts: [{ value: 'WEB', key: 'WEB' }] } },
    at: 'project-key',
    sentence: 'The key WEB has been used before.',
    kept: value('project-name-input', 'Website'),
  },
  {
    name: 'general',
    path: '/settings/projects/SHOP',
    request: 'PATCH /api/projects/SHOP',
    fill: () => testId('project-name-input').fill('Kiosk'),
    submit: () => page.getByRole('button', { name: 'Save', exact: true }),
    refusal: { status: 409, body: { error: 'name_taken', conflicts: [{ value: 'Kiosk', key: 'KIOSK' }] } },
    at: 'project-name-input',
    sentence: 'Project KIOSK is already named “Kiosk”.',
    kept: value('project-name-input', 'Kiosk'),
  },
  {
    name: 'a new error source',
    path: '/settings/projects/SHOP/sources',
    request: 'POST /api/projects/SHOP/error-sources',
    fill: async () => {
      await testId('offer-http').click();
      await page.getByRole('button', { name: 'Key, services and web pages' }).click();
      await testId('error-source-name').fill('Shop web');
    },
    submit: () => testId('error-source-save'),
    refusal: { status: 409, body: { error: 'error_source_key_taken' } },
    at: 'error-source-key',
    sentence: 'This key is already used by an error source.',
    kept: value('error-source-name', 'Shop web'),
  },
  {
    name: 'a repository',
    path: '/settings/projects/SHOP/repositories',
    request: 'PATCH /api/projects/SHOP',
    fill: () => testId('repository-input').fill('acme/shop'),
    submit: () => testId('repository-add'),
    refusal: { status: 409, body: { error: 'repo_issues_taken', conflicts: [{ value: 'acme/shop', key: 'X' }] } },
    at: 'repository-input',
    sentence: 'X takes every issue of acme/shop.',
    kept: value('repository-input', 'acme/shop'),
  },
  {
    name: 'environments',
    path: '/settings/projects/SHOP/environments?environment=production',
    state: filled,
    request: 'PUT /api/projects/SHOP/environments',
    fill: () => testId('environment-name').fill('Live'),
    submit: () => page.getByRole('button', { name: 'Save', exact: true }),
    refusal: { status: 400, body: { error: 'invalid_release_environments', reason: 'closing_count' } },
    at: 'environment-goal',
    sentence: 'Choose Closed at another environment first.',
    kept: value('environment-name', 'Live'),
  },
  {
    name: 'an ignore rule',
    path: '/settings/projects/SHOP/ignored',
    request: 'POST /api/projects/SHOP/ignore-rules',
    fill: async () => {
      await page.getByRole('button', { name: 'Add rule' }).click();
      await testId('ignore-rule-pattern-input').fill('*reset*');
      await testId('ignore-rule-reason').fill('Known noise');
      await expect.element(testId('ignore-rule-submit')).toBeEnabled();
    },
    submit: () => testId('ignore-rule-submit'),
    refusal: { status: 422, body: { error: 'text_refused', fields: [{ field: 'reason', rule: 'date' }] } },
    at: 'ignore-rule-reason',
    sentence: 'Leave out the date.',
    kept: value('ignore-rule-reason', 'Known noise'),
  },
  {
    name: 'the agent of a project',
    path: '/settings/projects/SHOP/agent',
    request: 'PATCH /api/projects/SHOP',
    fill: () => testId('project-agent-cap').fill('2'),
    submit: () => page.getByRole('button', { name: 'Save', exact: true }),
    refusal: {
      status: 400,
      body: { error: 'invalid_project', problems: [{ field: 'agentDailyUsdCap', code: 'invalid' }] },
    },
    at: 'project-agent-cap',
    sentence: 'An amount from 0 to 100,000',
    kept: value('project-agent-cap', '2'),
  },
  {
    name: 'name and accent',
    path: '/settings/desk',
    request: 'PUT /api/installation',
    fill: () => testId('installation-name').fill('Desk of Acme'),
    submit: () => page.getByRole('button', { name: 'Save for everybody', exact: true }),
    refusal: { status: 400, body: { error: 'invalid_request', issues: [{ path: ['name'], code: 'invalid_format' }] } },
    at: 'installation-name',
    sentence: 'The desk cannot use this name.',
    kept: value('installation-name', 'Desk of Acme'),
  },
  {
    name: 'the agent of the desk',
    path: '/settings/desk/agent',
    request: 'PUT /api/agent',
    fill: () => testId('agent-cap').fill('7'),
    submit: () => page.getByRole('button', { name: 'Save', exact: true }),
    refusal: { status: 400, body: { error: 'invalid_request', issues: [{ path: ['dailyUsdCap'], code: 'too_big' }] } },
    at: 'agent-cap',
    sentence: 'An amount from 0 to 100,000',
    kept: value('agent-cap', '7'),
  },
  {
    name: 'the workflow',
    path: '/settings/desk/workflow',
    request: 'PUT /api/workflow',
    fill: async () => {
      await testId('workflow-status-open').first().click();
      await testId('workflow-status-name').fill('Inbox');
    },
    submit: () => page.getByRole('button', { name: 'Save', exact: true }),
    refusal: { status: 409, body: { error: 'role_on_occupied_status', keys: ['backlog'] } },
    problem: 'workflow-problem',
    sentence: 'Only an empty status can take these.',
    kept: async () => {
      await expect.element(testId('workflow-status-name')).toHaveValue('Inbox');
    },
  },
  {
    name: 'release tracking',
    path: '/settings/desk/release-tracking',
    request: 'PUT /api/release-tracking/rules',
    fill: async () => {
      await testId('tracking-add').click();
      await testId('tracking-rule-note').fill('Infrastructure work');
    },
    submit: () => page.getByRole('button', { name: 'Save', exact: true }),
    refusal: { status: 400, body: { error: 'invalid_request', issues: [{ path: ['rules', '0', 'note'], code: 'x' }] } },
    at: 'tracking-rule-note',
    sentence: 'The desk refused this.',
    kept: value('tracking-rule-note', 'Infrastructure work'),
  },
];

describe('saving and being refused', () => {
  beforeEach(async () => {
    await page.viewport(1440, 900);
  });

  test.each(WRITES)('$name shows that it saves and takes no second go', async (write) => {
    const { path, request, fill, submit, state } = write;
    const desk = await openSettings(path, state?.() ?? {});
    await fill();
    desk.hang(request);
    await submit().click();

    await expect.element(submit()).toBeDisabled();
    await expect.element(submit()).toHaveAttribute('aria-busy', 'true');
  });

  test.each(WRITES)('$name says why it was refused and keeps what was typed', async (write) => {
    const desk = await openSettings(write.path, write.state?.() ?? {});
    await write.fill();
    desk.override(write.request, write.refusal.status, write.refusal.body);
    await write.submit().click();

    if (write.at === undefined) {
      await expect.element(testId(write.problem ?? '')).toBeVisible();
      await expect.element(testId(write.problem ?? '')).toHaveTextContent(write.sentence);
    } else {
      await expect.element(testId(write.at)).toHaveAttribute('aria-invalid', 'true');
      await expect.element(testId(write.at)).toHaveAccessibleDescription(expect.stringContaining(write.sentence));
      await expect.element(testId(write.at)).toHaveFocus();
    }
    await write.kept();
    await expect.element(write.submit()).toBeEnabled();
  });
});

describe('a stale save of the pages all projects share', () => {
  beforeEach(async () => {
    await page.viewport(1440, 900);
  });

  test('the workflow keeps what was typed on top of theirs and saves it on a second go', async () => {
    const desk = await openSettings('/settings/desk/workflow');
    await testId('workflow-status-open').first().click();
    await testId('workflow-status-name').fill('Inbox');
    const theirs = { ...workflowOf(), revision: 'theirs' };
    desk.override('PUT /api/workflow', 409, { error: 'workflow_changed', workflow: theirs });
    await page.getByRole('button', { name: 'Save', exact: true }).click();

    await expect.element(testId('workflow-conflict')).toBeVisible();
    await expect.element(testId('workflow-status-name')).toHaveValue('Inbox');
    await expect.element(testId('workflow-effects')).toHaveTextContent('Backlog becomes Inbox.');
    await page.getByRole('button', { name: 'Save', exact: true }).click();

    await expect.poll(() => desk.writes().at(-1)?.body).toMatchObject({ revision: 'theirs' });
  });

  test('release tracking keeps what was typed and replaces theirs on a second go', async () => {
    const desk = await openSettings('/settings/desk/release-tracking');
    await testId('tracking-add').click();
    await testId('tracking-rule-note').fill('Infrastructure work');
    desk.state.tracking.revision += 1;
    await page.getByRole('button', { name: 'Save', exact: true }).click();

    await barSays('Farah saved this first.');
    await expect.element(testId('tracking-rule-note')).toHaveValue('Infrastructure work');
    await barButton('Save mine').click();

    const saved = () => desk.writes().filter((write) => write.method === 'PUT');
    await expect.poll(() => saved().at(-1)?.body).toMatchObject({ revision: 'rules-2', closeTickets: false });
  });

  test('release tracking drops what was typed only when told to', async () => {
    const desk = await openSettings('/settings/desk/release-tracking');
    await testId('tracking-add').click();
    await testId('tracking-rule-note').fill('Infrastructure work');
    desk.state.tracking.revision += 1;
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await barButton('Take theirs').click();

    await expect.element(testId('settings-tracking')).toHaveTextContent('No exceptions');
    expect(testId('tracking-rule-note').query()).toBeNull();
  });
});

async function tabTo(target: Locator, steps = 80): Promise<void> {
  await expect.element(target).toBeVisible();
  for (let step = 0; step < steps; step += 1) {
    await userEvent.tab();
    if (document.activeElement === target.element()) return;
  }
  throw new Error('the keyboard never reaches it');
}

const press = (key: string) => userEvent.keyboard(`{${key}}`);

describe('with the keyboard only', () => {
  beforeEach(async () => {
    await page.viewport(1440, 900);
  });

  type KeyStep = { to: () => Locator; type?: string; press?: 'Enter' };

  type KeyCase = {
    name: string;
    path: string;
    steps: readonly KeyStep[];
    writes: string;
    answered?: () => Locator;
  };

  const byKeyboard: readonly KeyCase[] = [
    {
      name: 'general',
      path: '/settings/projects/SHOP',
      steps: [
        { to: () => testId('project-name-input'), type: 'Web shop' },
        { to: () => page.getByRole('button', { name: 'Save', exact: true }), press: 'Enter' },
      ],
      writes: 'PATCH /api/projects/SHOP',
    },
    {
      name: 'a new project',
      path: '/settings/projects/new',
      steps: [
        { to: () => testId('project-name-input'), type: 'Mail' },
        { to: () => testId('project-key'), type: 'MAIL', press: 'Enter' },
      ],
      writes: 'POST /api/projects',
    },
    {
      name: 'repositories',
      path: '/settings/projects/SHOP/repositories',
      steps: [{ to: () => testId('repository-input'), type: 'acme/web', press: 'Enter' }],
      writes: 'PATCH /api/projects/SHOP',
    },
    {
      name: 'the agent of a project',
      path: '/settings/projects/SHOP/agent',
      steps: [
        { to: () => testId('project-agent-cap'), type: '4' },
        { to: () => page.getByRole('button', { name: 'Save', exact: true }), press: 'Enter' },
      ],
      writes: 'PATCH /api/projects/SHOP',
    },
    {
      name: 'name and accent',
      path: '/settings/desk',
      steps: [
        { to: () => testId('installation-name'), type: 'Desk of Acme' },
        { to: () => page.getByRole('button', { name: 'Save for everybody', exact: true }), press: 'Enter' },
      ],
      writes: 'PUT /api/installation',
    },
    {
      name: 'the agent of the desk',
      path: '/settings/desk/agent',
      steps: [
        { to: () => testId('agent-cap'), type: '7' },
        { to: () => page.getByRole('button', { name: 'Save', exact: true }), press: 'Enter' },
      ],
      writes: 'PUT /api/agent',
    },
    {
      name: 'the workflow',
      path: '/settings/desk/workflow',
      steps: [
        { to: () => testId('workflow-status-open').first(), press: 'Enter' },
        { to: () => testId('workflow-status-name'), type: 'Inbox' },
        { to: () => page.getByRole('button', { name: 'Save', exact: true }), press: 'Enter' },
      ],
      writes: 'PUT /api/workflow',
    },
    {
      name: 'release tracking',
      path: '/settings/desk/release-tracking',
      steps: [
        { to: () => testId('tracking-add'), press: 'Enter' },
        { to: () => testId('tracking-rule-note'), type: 'Infrastructure work' },
        { to: () => page.getByRole('button', { name: 'Save', exact: true }), press: 'Enter' },
      ],
      writes: 'PUT /api/release-tracking/rules',
      answered: () => page.getByText('Rules saved.'),
    },
    {
      name: 'people',
      path: '/settings/people',
      steps: [
        { to: () => testId('invite-open'), press: 'Enter' },
        { to: () => testId('invite-login'), type: 'bob', press: 'Enter' },
      ],
      writes: 'POST /api/users',
      answered: () => page.getByRole('alertdialog'),
    },
  ];

  test.each(byKeyboard)('saves on the page of $name', async ({ path, steps, writes, answered }) => {
    const desk = await openSettings(path);
    for (const step of steps) {
      await tabTo(step.to());
      if (step.type !== undefined) await userEvent.keyboard(step.type);
      if (step.press !== undefined) await press(step.press);
    }

    await expect.poll(() => desk.writes().map((write) => `${write.method} ${write.path}`)).toContain(writes);
    if (answered !== undefined) await expect.element(answered()).toBeVisible();
  });

  test('opens a project from the list', async () => {
    const desk = await openSettings('/settings/projects');
    await tabTo(page.getByRole('link', { name: 'Online shop', exact: true }));
    await press('Enter');

    await expect.poll(desk.path).toBe('/settings/projects/SHOP');
  });

  test('walks the first run', async () => {
    const desk = await openSettings('/today', { projects: [], sources: [], setup: NOTHING_SET_UP });
    await tabTo(testId('project-name-input'));
    await userEvent.keyboard('Online shop');
    await tabTo(testId('project-key'));
    await userEvent.keyboard('SHOP');
    await press('Enter');
    await tabTo(testId('offer-http'));
    await press('Enter');
    await tabTo(testId('send-test-error'));
    await press('Enter');
    await expect.element(testId('first-ticket')).toBeVisible();
    await tabTo(testId('issued-source-dismiss'));
    await press('Enter');
    await tabTo(testId('first-ticket').getByRole('link'));
    await press('Enter');

    await expect.poll(desk.path, { timeout: 10_000 }).toBe('/tickets/SHOP-1');
  });

  test('moves between the settings pages and adds a source', async () => {
    const desk = await openSettings('/settings/projects/SHOP');
    await tabTo(page.getByRole('link', { name: 'Error sources', exact: true }));
    await press('Enter');
    await expect.poll(desk.path).toBe('/settings/projects/SHOP/sources');

    await tabTo(testId('offer-http'));
    await press('Enter');
    await tabTo(testId('error-source-save'));
    await press('Enter');

    await expect.element(testId('issued-source-token-value')).toBeVisible();
    await tabTo(testId('send-test-error'));
    await press('Enter');
    await expect.element(testId('first-ticket')).toBeVisible();
  });

  test('changes the order of environments from their grip', async () => {
    const desk = await openSettings('/settings/projects/SHOP/environments', filled());
    await tabTo(page.getByRole('button', { name: /^Move Staging\./ }));
    await press('ArrowDown');

    await expect
      .poll(() => desk.state.environments.SHOP?.environments.map((environment) => environment.key))
      .toEqual(['production', 'staging']);
  });
});
