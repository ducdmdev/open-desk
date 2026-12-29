import { environmentProblems } from '@desk/domain/release-environments.ts';
import { brokenVoice } from '@tests/fixtures/voice-rules.ts';
import type { ApiError, TrackedEnvironment, WorkflowStatus } from '@web/api.ts';
import {
  addedSaid,
  askedEvery,
  blankPlace,
  builtPlace,
  CLOSES,
  changedValues,
  environmentRefusal,
  environmentsSaid,
  goalFor,
  goalName,
  goalOf,
  goalSaid,
  goalsOf,
  heldSaid,
  inputOf,
  inserted,
  keyFrom,
  lead,
  movedBy,
  newSaid,
  notRead,
  oneSaid,
  orderSaid,
  type Place,
  placesOf,
  problemWith,
  readLine,
  readRefusal,
  readSaid,
  standing,
  startPlaces,
  startSaid,
  stepsTo,
  stoppedName,
  stoppedToo,
  switchSaid,
  valuesOf,
  whyNot,
  wrongs,
} from '@web/environments-model.ts';
import { describe, expect, test } from 'vitest';

const NOW = '2026-11-25T08:00:00.000Z';
const minutesAgo = (minutes: number) => new Date(Date.parse(NOW) - minutes * 60_000).toISOString();

const status = (key: string, name: string, position: number, fields: Partial<WorkflowStatus> = {}): WorkflowStatus => ({
  id: key,
  key,
  name,
  position,
  category: 'active',
  color: '#000000',
  isInitial: false,
  isTerminal: false,
  lifecycleRole: null,
  boardVisibility: 'column',
  ...fields,
});

const STATUSES = [
  status('ready-on-staging', 'Ready on staging', 6, { lifecycleRole: 'deployed' }),
  status('ready-on-dev', 'Ready on dev', 5, { lifecycleRole: 'deployed' }),
  status('archived', 'Archived', 8, { category: 'done', isTerminal: true, boardVisibility: 'archive' }),
  status('closed', 'Closed', 7, { category: 'done', isTerminal: true }),
];

const GOALS = goalsOf(STATUSES);

function place(key: string, fields: Partial<Place> = {}): Place {
  return {
    ...blankPlace('acme/shop'),
    key,
    name: key.charAt(0).toUpperCase() + key.slice(1),
    versionUrl: `https://${key}.acme.example/version`,
    ...fields,
  };
}

const DEV = place('dev', { statusKey: 'ready-on-dev' });
const STAGING = place('staging', { statusKey: 'ready-on-staging' });
const PRODUCTION = place('production', { isClosing: true });
const THREE = [DEV, STAGING, PRODUCTION];
const keys = (places: readonly Place[] | null) => places?.map((entry) => entry.key);
const problems = (places: readonly Place[], repos = ['acme/shop']) =>
  wrongs(places, repos, GOALS).map((wrong) => [wrong.key, wrong.field, wrong.text]);

describe('where tickets can go', () => {
  test('are the deployed statuses in their order, the closing status by its name, or nowhere', () => {
    expect(GOALS).toEqual({
      deployed: [
        { key: 'ready-on-dev', name: 'Ready on dev' },
        { key: 'ready-on-staging', name: 'Ready on staging' },
      ],
      closed: 'Closed',
    });
    expect([DEV, PRODUCTION, place('test')].map((entry) => goalOf(entry))).toEqual(['ready-on-dev', CLOSES, '']);
    expect([DEV, PRODUCTION, place('test')].map((entry) => goalName(entry, GOALS))).toEqual([
      'Ready on dev',
      'Closes tickets',
      'nowhere',
    ]);
  });

  test('a desk whose workflow has no deployed status offers to close or nothing', () => {
    expect(goalsOf([status('closed', 'Done', 1, { category: 'done' })])).toEqual({ deployed: [], closed: 'Done' });
    expect(goalFor('staging', goalsOf([]))).toBe('');
    expect(goalFor('staging', GOALS)).toBe('ready-on-staging');
  });

  test('only one environment closes tickets', () => {
    const led = lead(THREE, 'staging', CLOSES);

    expect(led.map((entry) => [entry.key, entry.isClosing, entry.statusKey])).toEqual([
      ['dev', false, 'ready-on-dev'],
      ['staging', true, null],
      ['production', false, null],
    ]);
    expect(lead(THREE, 'dev', '')[0]).toMatchObject({ isClosing: false, statusKey: null });
    expect(stoppedName(THREE, led)).toBe('Production');
    expect(stoppedName(THREE, lead(THREE, 'dev', ''))).toBeNull();
  });
});

describe('the environments of a project', () => {
  const stored = (key: string, position: number): TrackedEnvironment => ({
    ...inputOf(place(key)),
    id: `id-${key}`,
    project: 'SHOP',
    position,
    lastPolledAt: NOW,
    lastVersion: '1.2.0',
    lastPollError: null,
  });

  test('stand in the order of the way to production and go back as they came', () => {
    const places = placesOf([stored('production', 2), stored('dev', 0), stored('staging', 1)]);

    expect(keys(places)).toEqual(['dev', 'staging', 'production']);
    expect(places.map(inputOf)).toEqual(['dev', 'staging', 'production'].map((key) => inputOf(place(key))));
    expect(places[0]).toMatchObject({ lastPolledAt: NOW, lastVersion: '1.2.0', lastGoodAt: null });
  });

  test('are moved one step, never past an end', () => {
    expect(keys(movedBy(THREE, 'staging', -1))).toEqual(['staging', 'dev', 'production']);
    expect(keys(movedBy(THREE, 'dev', 2))).toEqual(['staging', 'production', 'dev']);
    expect(movedBy(THREE, 'dev', -1)).toBeNull();
    expect(movedBy(THREE, 'production', 1)).toBeNull();
    expect(movedBy(THREE, 'gone', 1)).toBeNull();
  });

  test.concurrent.each([
    ['dev', null, 2],
    ['dev', 'production', 1],
    ['dev', 'staging', 0],
    ['dev', 'dev', 0],
    ['production', 'dev', -2],
    ['production', null, 0],
    ['staging', 'dev', -1],
    ['gone', 'dev', 0],
    ['dev', 'gone', 0],
  ] as const)('put %s before %s by moving it %i steps', (key, before, by) => {
    expect(stepsTo(THREE, key, before)).toBe(by);
  });

  test('a new one stands before the one that closes tickets', () => {
    expect(keys(inserted(THREE, place('test')))).toEqual(['dev', 'staging', 'test', 'production']);
    expect(keys(inserted([DEV], place('test')))).toEqual(['dev', 'test']);
  });
});

describe('what a form holds', () => {
  test('is the environment as text, in minutes', () => {
    expect(valuesOf(STAGING)).toEqual({
      name: 'Staging',
      key: 'staging',
      url: 'https://staging.acme.example/version',
      field: 'appVersion',
      repo: 'acme/shop',
      to: 'ready-on-staging',
      ask: '5',
      grace: '10',
    });
    expect(builtPlace(STAGING, { ...valuesOf(STAGING), url: '  ', ask: '2.5', grace: 'ten' })).toMatchObject({
      versionUrl: null,
      pollIntervalMs: 150_000,
      graceMs: Number.NaN,
    });
    expect(changedValues(valuesOf(STAGING), { ...valuesOf(STAGING), name: ' Staging ', ask: '5.0' })).toEqual([]);
    expect(changedValues(valuesOf(STAGING), { ...valuesOf(STAGING), url: 'https://other.example', to: '' })).toEqual([
      'url',
      'to',
    ]);
  });

  test('takes a key from the name', () => {
    expect(keyFrom(' Staging 2 (EU) ')).toBe('staging-2-eu');
    expect(keyFrom('x'.repeat(70))).toHaveLength(64);
  });
});

describe('what cannot be saved', () => {
  const broken: Place[] = [
    place('Dev', { name: '' }),
    place('staging', { versionUrl: 'ftp://x', versionField: '', repo: 'nonsense', pollIntervalMs: 1000, graceMs: -1 }),
    place('staging', { versionUrl: null, repo: 'acme/web', isClosing: true, enabled: false }),
  ];

  test('is said at its field, in the words of the desk', () => {
    expect(problems(broken)).toEqual([
      ['Dev', 'name', 'It needs a name of at most 64 characters.'],
      ['Dev', 'key', 'Small letters, digits and single dashes, at most 64.'],
      ['staging', 'url', 'Start with http:// or https://, without a password.'],
      ['staging', 'field', 'Name the field, for example appVersion.'],
      ['staging', 'repo', 'Choose the repository it runs.'],
      ['staging', 'ask', 'Between 1 and 1,440 minutes.'],
      ['staging', 'grace', 'Between 0 and 1,440 minutes.'],
      ['staging', 'key', 'Another environment has this key.'],
      ['staging', 'repo', 'acme/web is not in this project.'],
      ['staging', 'to', 'Choose Closed at another environment first.'],
    ]);
    for (const [, , text] of problems(broken)) expect(brokenVoice(text ?? '')).toEqual([]);
  });

  test('refuses what the server refuses, and nothing it takes', () => {
    const asked = (places: readonly Place[]) => [...new Set(wrongs(places, ['acme/shop'], GOALS).map((w) => w.field))];
    for (const places of [THREE, [DEV], [PRODUCTION, DEV], broken]) {
      const server = environmentProblems(places.map(inputOf)).map((problem) => problem.reason);
      expect(asked(places).length > 0).toBe(server.length > 0);
    }
  });

  test('an address is missing only while the environment is asked', () => {
    expect(problems([place('dev', { versionUrl: null, isClosing: true })])).toEqual([
      ['dev', 'url', 'The desk needs an address to ask.'],
    ]);
    expect(problems([place('dev', { versionUrl: null, enabled: false })])).toEqual([]);
  });

  test('the only environment has to close tickets', () => {
    expect(problems([DEV])).toEqual([['dev', 'to', 'The only environment has to close tickets.']]);
    expect(problems([])).toEqual([]);
  });

  test('a project takes 20 environments', () => {
    const many = Array.from({ length: 21 }, (_, index) => place(`e${index}`, { isClosing: index === 0 }));

    expect(problems(many)).toEqual([['e20', 'name', 'A project has at most 20 environments.']]);
  });
});

test('says how often the desk asks, in hours when they come out even', () => {
  expect(['5', '60', '90', '1440', ''].map(askedEvery)).toEqual([
    'Asked every 5 min.',
    'Asked every 1 h.',
    'Asked every 90 min.',
    'Asked every 24 h.',
    '',
  ]);
});

describe('what runs there, or why nobody knows', () => {
  const said = (fields: Partial<Place>, app = true) => standing(place('staging', fields), app, NOW);

  test('says the version, or that it was not read yet', () => {
    expect(said({ lastVersion: '2.15.0-rc.1', lastPolledAt: minutesAgo(1) })).toEqual({
      tone: 'calm',
      text: 'Runs 2.15.0-rc.1.',
    });
    expect(said({})).toEqual({ tone: 'calm', text: 'Not read yet.' });
    expect(said({}, false)).toBeNull();
    expect(readLine(place('staging', { lastPolledAt: minutesAgo(2) }), NOW)).toBe('Read 2 min ago');
    expect(readLine(place('staging'), NOW)).toBeNull();
  });

  test('says why the last read failed, for how long, and what ran before', () => {
    const failing = {
      lastPolledAt: minutesAgo(1),
      lastPollError: 'http_502',
      lastGoodAt: minutesAgo(180),
      lastVersion: '3.2.0',
    };

    expect(said(failing)).toEqual({ tone: 'bad', text: 'Not read for 3 h. It answered HTTP 502. It ran 3.2.0.' });
    expect(said({ lastPolledAt: minutesAgo(1), lastPollError: 'name_not_found' })?.text).toBe(
      'Not read: name not found.',
    );
    expect(readLine(place('staging', failing), NOW)).toBe('Asked 1 min ago');
  });

  test('names the field it looked for and the fields the answer has', () => {
    const missing = { field: 'appVersion', present: false, found: ['version', 'commit'], more: false };
    const failing = { lastPolledAt: minutesAgo(1), lastPollError: 'field_missing', lastPollMissing: missing };
    const many = { ...missing, found: ['a', 'b', 'c', 'd', 'e'], more: true };

    expect(said(failing)?.text).toBe('Not read. It has no field appVersion. It has version and commit.');
    expect(said({ ...failing, lastPollMissing: many })?.text).toBe(
      'Not read. It has no field appVersion. It has a, b, c, d, e and more.',
    );
    expect(said({ ...failing, lastPollMissing: { ...missing, found: [] } })?.text).toBe(
      'Not read. It has no field appVersion.',
    );
    expect(said({ ...failing, lastPollMissing: { ...missing, present: true } })?.text).toBe(
      'Not read. Its field appVersion holds no version.',
    );
    expect(said({ ...failing, lastGoodAt: minutesAgo(180), lastPollMissing: { ...missing, found: [] } })?.text).toBe(
      'Not read for 3 h. It has no field appVersion.',
    );
    expect(said({ ...failing, lastPollMissing: null })?.text).toBe('Not read: field missing.');
    expect(readSaid(place('staging', failing)).text).toBe(
      'Staging: it has no field appVersion. It has version and commit.',
    );
    expect(oneSaid(place('staging', failing), true, NOW).sub).toBe(
      'It has no field appVersion. It has version and commit.',
    );
    expect(brokenVoice(said({ ...failing, lastPollMissing: many })?.text ?? '')).toEqual([]);
  });

  test('says that it is paused', () => {
    expect(said({ enabled: false })).toEqual({ tone: 'calm', text: 'Paused. Its tickets wait.' });
    expect(said({ enabled: false, versionUrl: null })?.text).toBe('Paused. It has no address yet.');
    expect(said({ enabled: false }, false)?.text).toBe('Paused.');
    expect(oneSaid(place('staging', { enabled: false }), true, NOW).sub).toBe('Its tickets wait.');
    expect(oneSaid(place('staging', { enabled: false }), false, NOW).sub).toBeNull();
  });

  test.each([
    'timeout',
    'network',
    'connection_refused',
    'name_not_found',
    'certificate_invalid',
    'not_json',
    'field_missing',
    'too_large',
    'not_a_version',
    'backend_unreachable',
    'backend_unconfigured',
    'backend_differs',
    'backend_not_a_version',
    'http_503',
    'something_new',
  ])('gives %s a reason in the words of the desk', (code) => {
    expect(whyNot(code)).not.toContain(code);
    expect(brokenVoice(notRead(code, null, ' for 3 days'))).toEqual([]);
  });

  test('gives an HTTP status, a timeout and a new code their own words', () => {
    expect(['http_502', 'timeout', 'brand_new'].map((code) => whyNot(code))).toEqual([
      'it answered HTTP 502',
      'no answer in time',
      'the desk failed',
    ]);
  });
});

describe('what the page says first', () => {
  const read = { lastPolledAt: minutesAgo(1), lastVersion: '1.0.0' };
  const readDev = { ...DEV, ...read };
  const readStaging = { ...STAGING, ...read };
  const readProduction = { ...PRODUCTION, ...read };
  const all = [readDev, readStaging, readProduction];
  const failing = { ...STAGING, lastPolledAt: minutesAgo(1), lastPollError: 'timeout', lastGoodAt: minutesAgo(180) };

  test.each<[Place[], string]>([
    [all, '3 environments. Production closes tickets.'],
    [[readProduction], '1 environment. It closes tickets.'],
    [[DEV, failing, PRODUCTION], '3 environments. 1 cannot be read.'],
    [[failing], '1 environment. It cannot be read.'],
    [[{ ...DEV, enabled: false }, readProduction], '2 environments. 1 is paused.'],
    [[{ ...PRODUCTION, enabled: false }], '1 environment. It is paused.'],
    [all.map((entry) => ({ ...entry, enabled: false })), '3 environments. All are paused.'],
    [
      [
        { ...DEV, enabled: false },
        { ...PRODUCTION, enabled: false },
      ],
      '2 environments. Both are paused.',
    ],
    [[failing, { ...failing, key: 'production' }], '2 environments. Neither can be read.'],
    [[DEV, STAGING, PRODUCTION], '3 environments. Production closes tickets.'],
    [[readDev, STAGING, readProduction], '3 environments. Production closes tickets.'],
    [[PRODUCTION], '1 environment. It closes tickets.'],
  ])('%#', (places, say) => {
    const said = environmentsSaid(places, true, NOW);

    expect(said.say).toBe(say);
    expect(brokenVoice(said.say)).toEqual([]);
  });

  test('warns about the first one that cannot be read', () => {
    expect(environmentsSaid([DEV, failing, PRODUCTION], true, NOW).warn).toEqual({
      key: 'staging',
      name: 'Staging',
      rest: ' could not be read for 3 h.',
    });
    expect(environmentsSaid([{ ...failing, lastGoodAt: null }], true, NOW).warn?.rest).toBe(' was never read.');
    expect(environmentsSaid(all, true, NOW).warn).toBeNull();
  });

  test('says that no release moves a ticket on a desk without the GitHub App', () => {
    expect(environmentsSaid(all, false, NOW)).toEqual({
      say: 'This desk reads nothing from GitHub.',
      sub: 'So no release moves a ticket. Whoever runs the desk sets up a GitHub App.',
      warn: null,
    });
  });

  test('a new one is said with its place in the way', () => {
    expect(newSaid('Online shop', THREE)).toEqual({
      say: 'Online shop gets an environment.',
      sub: 'A fix passes it before Production.',
    });
    expect(newSaid('Online shop', [DEV]).sub).toBe('It comes last.');
  });

  test.each([
    [{ ...STAGING, ...read }, 'Staging runs 1.0.0.', 'Read 1 min ago.'],
    [STAGING, 'Staging was not read yet.', 'That takes a minute.'],
    [{ ...STAGING, enabled: false }, 'Staging is paused.', 'Its tickets wait.'],
    [failing, 'Staging could not be read for 3 h.', 'No answer in time.'],
    [{ ...failing, lastGoodAt: null }, 'Staging was never read.', 'No answer in time.'],
    [{ ...failing, lastVersion: '1.0.0' }, 'Staging could not be read for 3 h.', 'No answer in time. It ran 1.0.0.'],
  ])('one environment: %#', (entry, say, sub) => {
    expect(oneSaid(entry, true, NOW)).toEqual({ say, sub });
    expect(brokenVoice(say)).toEqual([]);
  });
});

describe('rules the old editor held', () => {
  test('minutes are plain decimals that come back without drift', () => {
    for (const ms of [0, 1_000, 30_000, 90_000, 600_000, 86_400_000, 75_000]) {
      const shown = valuesOf(place('dev', { graceMs: ms })).grace;
      expect(builtPlace(DEV, { ...valuesOf(DEV), grace: shown }).graceMs).toBe(ms);
    }
    for (const text of ['', '-1', '1e3', '1.', '.5', 'ten', 'Infinity']) {
      expect(builtPlace(DEV, { ...valuesOf(DEV), grace: text }).graceMs).toBeNaN();
    }
    expect(builtPlace(DEV, { ...valuesOf(DEV), grace: ' 0.5 ' }).graceMs).toBe(30_000);
  });

  test('a paused environment needs no repository, one that is asked does', () => {
    expect(problems([place('dev', { repo: '', enabled: false })])).toEqual([]);
    expect(problems([place('dev', { repo: '', isClosing: true })])).toEqual([
      ['dev', 'repo', 'Choose the repository it runs.'],
    ]);
  });

  test('names another environment by its key while it has no name', () => {
    const unnamed = place('qa', { name: '' });
    const [first] = wrongs([unnamed, PRODUCTION], ['acme/shop'], GOALS);
    expect(first && problemWith([unnamed, PRODUCTION], 'production', first)).toBe(
      'qa: It needs a name of at most 64 characters.',
    );
  });

  test('an empty error code is no error', () => {
    const read = { ...inputOf(DEV), id: 'x', project: 'SHOP', position: 0, lastPollError: '', lastVersion: '1.0.0' };
    expect(placesOf([read])[0]?.lastPollError).toBeNull();
  });

  test('keeps every refusal of a save as a sentence', () => {
    const refused = (code: string) =>
      environmentRefusal({ kind: 'request_failed', status: 409, code }, 'Closed').message;
    expect(refused('invalid_release_environments')).toBe('The desk refused these environments.');
    expect(refused('repo_not_in_project')).toBe('A repository is not in this project.');
    expect(refused('project_changed')).toBe('Somebody else saved this first. Try again.');
    expect(refused('constructor')).toBe('The desk refused this.');
  });
});

describe('what a change says', () => {
  test('adds to the question who then closes no tickets', () => {
    expect(stoppedToo(null)).toBe('');
    expect(stoppedToo('Production')).toBe(' Production then closes no tickets.');
  });

  test.each([
    [
      goalSaid(THREE, lead(THREE, 'staging', CLOSES), 'staging', GOALS),
      'Staging closes tickets now. Production no longer does.',
    ],
    [goalSaid(THREE, lead(THREE, 'dev', ''), 'dev', GOALS), 'Dev moves no tickets.'],
    [
      goalSaid(THREE, lead(THREE, 'dev', 'ready-on-staging'), 'dev', GOALS),
      'Dev moves tickets to Ready on staging now.',
    ],
    [orderSaid('Staging', 1), 'Staging is number 1 now.'],
    [switchSaid('Staging', false, true), 'Staging is paused.'],
    [switchSaid('Staging', true, true), 'Staging is asked again.'],
    [switchSaid('Staging', true, false), 'Staging is on again.'],
    [addedSaid('Test', 0), 'Test is added.'],
    [addedSaid('Test', 2), 'Test is added. 2 tickets closed.'],
    [heldSaid('Staging', { count: 1, tickets: ['SHOP-7'] }), 'Staging has to stay. 1 ticket has a fix there: SHOP-7.'],
    [
      heldSaid('Staging', { count: 3, tickets: ['SHOP-7', 'SHOP-8', 'SHOP-9'] }),
      'Staging has to stay. 3 tickets have a fix there: SHOP-7, SHOP-8 and SHOP-9.',
    ],
    [heldSaid('Staging', undefined), 'Staging has to stay. Tickets have a fix there.'],
  ])('%s', (said, expected) => {
    expect(said).toBe(expected);
  });

  test('says each refusal of the server with its reason', () => {
    const refused = (code: string, detail: Extract<ApiError, { kind: 'request_failed' }>['detail'] = {}) =>
      environmentRefusal({ kind: 'request_failed', status: 400, code, detail }, 'Closed');
    const reasons = [
      'invalid_key',
      'duplicate_key',
      'invalid_url',
      'enabled_without_url',
      'invalid_repo',
      'invalid_grace',
      'invalid_interval',
      'closing_count',
      'closing_has_status',
      'status_not_deployed',
    ];
    for (const reason of reasons) {
      const said = refused('invalid_release_environments', { reason });
      expect(said.message).not.toContain(reason);
      expect(said.field).not.toBeNull();
      expect(brokenVoice(said.message)).toEqual([]);
    }
    expect(refused('invalid_release_environments', { reason: 'new_reason' }).message).toBe(
      'The desk refused these environments.',
    );
    expect(refused('repo_not_in_project', { repos: ['acme/web'] })).toEqual({
      field: 'repo',
      message: 'acme/web is not in this project.',
    });
    expect(refused('project_not_found').message).toBe('This project is gone.');
    expect(refused('invalid_request', { fields: ['environments.2.graceMs'] }).message).toBe(
      'The desk refused this change.',
    );
  });

  test('says what Read now found, or why it could not ask', () => {
    expect(readSaid({ ...STAGING, lastVersion: '1.0.0' })).toEqual({ ok: true, text: 'Staging runs 1.0.0.' });
    expect(readSaid({ ...STAGING, lastPollError: 'timeout' })).toEqual({
      ok: false,
      text: 'Staging: no answer in time.',
    });
    for (const code of [
      'read_in_progress',
      'environment_paused',
      'version_url_missing',
      'environment_changed',
      'read_not_configured',
      'environment_not_found',
    ]) {
      const text = readRefusal({ kind: 'request_failed', status: 409, code });
      expect(text).not.toContain(code);
      expect(brokenVoice(text)).toEqual([]);
    }
    expect(readRefusal({ kind: 'network' })).toBe('The desk does not answer.');
  });
});

describe('a project without environments', () => {
  const values = {
    production: 'https://shop.example.com/version',
    staging: '',
    dev: '',
    repo: 'acme/shop',
    field: 'v',
  };

  test('gets production from one address, and closes tickets there', () => {
    const places = startPlaces(values, GOALS);

    expect(places.map(inputOf)).toEqual([
      {
        key: 'production',
        name: 'Production',
        versionUrl: 'https://shop.example.com/version',
        versionField: 'v',
        repo: 'acme/shop',
        isClosing: true,
        statusKey: null,
        graceMs: 600_000,
        pollIntervalMs: 300_000,
        enabled: true,
      },
    ]);
    expect(startSaid(places, true)).toBe('Production is asked now.');
    expect(startSaid(places, false)).toBe('Production is added.');
  });

  test('takes staging and dev before it, with the status of their name', () => {
    const places = startPlaces(
      { ...values, dev: 'https://dev.example.com/v', staging: 'https://s.example.com/v' },
      GOALS,
    );

    expect(places.map((entry) => [entry.key, entry.statusKey, entry.isClosing])).toEqual([
      ['dev', 'ready-on-dev', false],
      ['staging', 'ready-on-staging', false],
      ['production', null, true],
    ]);
    expect(startSaid(places, true)).toBe('3 environments are asked now.');
  });

  test('keeps production even without an address, so that the refusal can say so', () => {
    expect(problems(startPlaces({ ...values, production: ' ' }, GOALS))).toEqual([
      ['production', 'url', 'The desk needs an address to ask.'],
    ]);
  });
});
