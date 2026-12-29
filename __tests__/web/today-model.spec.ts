import { brokenVoice as broken } from '@tests/fixtures/voice-rules.ts';
import type { OverviewProject, Ticket, Workflow } from '@web/api.ts';
import type { StepReader } from '@web/next-step-model.ts';
import {
  headlineOf,
  needsPerson,
  onlyOn,
  openS1Of,
  peopleLine,
  pilesOf,
  projectStands,
  quietHeadline,
  readTodayAddress,
  reportsSomething,
  type Standing,
  sickSources,
  standingsOf,
  todaySearch,
  troubleOf,
  troubleText,
  waitingOf,
  worstOf,
  yoursBelow,
} from '@web/today-model.ts';
import { describe, expect, test } from 'vitest';

const NOW = '2026-12-25T12:00:00.000Z';
const hoursAgo = (hours: number) => new Date(Date.parse(NOW) - hours * 3_600_000).toISOString();
const ME: StepReader = { id: 'u-alice', seesGithub: true };

const WORKFLOW: Workflow = {
  statuses: (
    [
      ['backlog', 'open', null],
      ['in-progress', 'active', null],
      ['in-review', 'active', 'in_review'],
      ['fix-merged', 'active', 'fix_merged'],
      ['closed', 'done', null],
    ] as const
  ).map(([key, category, lifecycleRole], position) => ({
    id: `s-${key}`,
    key,
    name: key,
    position,
    category,
    color: '#64748b',
    isInitial: position === 0,
    isTerminal: category === 'done',
    lifecycleRole,
  })),
  transitions: [],
  revision: 'r1',
};

type Given = Partial<Ticket> & { in?: string };

function ticket(number: number, given: Given = {}): Ticket {
  const { in: statusKey = 'backlog', ...over } = given;
  const status = WORKFLOW.statuses.find((entry) => entry.key === statusKey);
  return {
    id: `t-${number}`,
    key: `SHOP-${number}`,
    number,
    title: `Ticket ${number}`,
    status: { key: statusKey, name: statusKey, category: status?.category ?? 'open', color: '#64748b' },
    assignees: [],
    environments: [],
    labels: [],
    source: 'desk',
    githubLabels: [],
    project: { key: 'SHOP', name: 'Online shop' },
    createdAt: hoursAgo(72),
    createdBy: 'u-bob',
    statusSince: hoursAgo(48),
    ...over,
  };
}

const mine = [{ id: 'u-alice', handle: 'alice' }];
const theirs = [{ id: 'u-bob', handle: 'bob' }];

const pullOfBob: Ticket['pullRequest'] = {
  url: 'https://github.com/acme/shop/pull/12',
  repo: 'acme/shop',
  number: 12,
  state: 'open',
  headSha: 'a'.repeat(40),
  author: { login: 'bob', person: { id: 'u-bob', name: 'Bob Miller' } },
  checks: { verdict: 'success', passed: 1, failed: 0, pending: 0 },
  reviews: { decision: 'none', approvals: 0, changesRequested: 0 },
  closingIssues: [],
};

const DESK = [
  ticket(1, { severity: 'S1' }),
  ticket(2, { severity: 'S2' }),
  ticket(3, { severity: 'S3', in: 'in-review', assignees: theirs, pullRequest: pullOfBob }),
  ticket(4, { severity: 'S1', in: 'in-review', assignees: mine, pullRequest: pullOfBob }),
  ticket(5, { in: 'fix-merged', assignees: mine }),
  ticket(6, { in: 'in-progress', assignees: theirs }),
  ticket(7, { in: 'in-progress', assignees: mine }),
  ticket(8, { in: 'closed', assignees: mine }),
  ticket(9, { assignees: mine, muted: true }),
  ticket(10, { assignees: mine, canonicalKey: 'SHOP-1' }),
];

const standings = (tickets: readonly Ticket[] = DESK) => standingsOf(tickets, ME, WORKFLOW, NOW);
const keys = (rows: readonly Standing[]) => rows.map((row) => row.ticket.key);

describe('the piles', () => {
  test('put each open ticket on the pile of whose turn it is, and finished, muted and grouped ones on none', () => {
    const piles = pilesOf(standings(), ME.id);

    expect(keys(piles.review)).toEqual(['SHOP-4', 'SHOP-3']);
    expect(keys(piles.nobody)).toEqual(['SHOP-1', 'SHOP-2']);
    expect(keys(piles.others)).toEqual(['SHOP-6']);
    expect(keys(piles.way)).toEqual(['SHOP-5']);
  });

  test('count as yours every open ticket you are on, with the fixes on the way last', () => {
    const piles = pilesOf(standings(), ME.id);

    expect(keys(piles.you)).toEqual(['SHOP-4', 'SHOP-7', 'SHOP-5']);
  });

  test('need a person: S1 nobody has, then what needs a review', () => {
    const piles = pilesOf(standings(), ME.id);
    const needs = needsPerson(piles);

    expect(keys(needs)).toEqual(['SHOP-1', 'SHOP-4', 'SHOP-3']);
    expect(keys(yoursBelow(piles, needs))).toEqual(['SHOP-7', 'SHOP-5']);
  });

  test('need the reader first where an AI client asks them, also on a ticket of somebody else', () => {
    const asks = (number: number, to: string | null, given: Given = {}) =>
      ticket(number, {
        question: {
          id: `q-${number}`,
          text: 'May it retry?',
          textCut: false,
          by: { userId: 'u-bob', handle: 'bob', name: 'Bob Miller' },
          for: to === null ? null : { userId: to, handle: to.slice(2), name: to },
          at: hoursAgo(1),
        },
        openQuestions: 1,
        ...given,
      });
    const rows = standings([
      ...DESK,
      asks(11, ME.id, { assignees: theirs, severity: 'S3' }),
      asks(12, null, { assignees: mine, in: 'fix-merged', severity: 'S2' }),
      asks(13, 'u-dana', { assignees: theirs }),
      asks(14, null, { assignees: theirs }),
      asks(15, ME.id, { assignees: mine, muted: true }),
    ]);
    const piles = pilesOf(rows, ME.id);
    const needs = needsPerson(piles);

    expect(keys(needs)).toEqual(['SHOP-12', 'SHOP-11', 'SHOP-1', 'SHOP-4', 'SHOP-3']);
    expect(needs.map((row) => row.asks?.id ?? null)).toEqual(['q-12', 'q-11', null, null, null]);
    expect(keys(yoursBelow(piles, needs))).toEqual(['SHOP-7', 'SHOP-5']);
    expect(keys(piles.others).sort()).toEqual(['SHOP-13', 'SHOP-14', 'SHOP-6']);
    expect(rows.find((row) => row.ticket.key === 'SHOP-13')?.asks).toBeNull();
    expect(rows.find((row) => row.ticket.key === 'SHOP-15')?.asks).toBeNull();
    expect(waitingOf(needs)).toEqual({ openOnEach: [1, 1], only: null });
    expect(waitingOf(needs.slice(1))).toEqual({ openOnEach: [1], only: { key: 'SHOP-11', question: 'q-11' } });
    expect(waitingOf(needs.slice(2))).toBeNull();
  });
});

const errors = (now: number) => ({ errorsDay: { now, before: 0 } });

describe('the headline', () => {
  test('is the open S1 with the most errors in 24 hours', () => {
    const rows = standings([
      ticket(1, { severity: 'S1', ...errors(3) }),
      ticket(2, { severity: 'S1', ...errors(9) }),
      ticket(3, { severity: 'S2', ...errors(900) }),
      ticket(4, { severity: 'S1', in: 'closed', ...errors(99) }),
      ticket(5, { severity: 'S1' }),
    ]);

    expect(openS1Of(rows).map((row) => row.ticket.key)).toEqual(['SHOP-1', 'SHOP-2', 'SHOP-5']);
    expect(worstOf(openS1Of(rows))?.ticket.key).toBe('SHOP-2');
    expect(worstOf(openS1Of(standings([ticket(5, { severity: 'S1' })])))).toBeNull();
  });

  test('says what failed how often where the desk wrote the title, else the title', () => {
    const desk = ticket(1, {
      source: 'error',
      titleBy: 'desk',
      title: 'GET /checkout: CartError',
      headline: 'The basket could not be read',
      ...errors(138),
    });
    const person = ticket(2, { source: 'error', titleBy: 'person', headline: 'Guests cannot pay', ...errors(1) });

    expect(headlineOf(desk)).toEqual({ what: 'GET /checkout', rest: 'failed 138 times in 24 hours.' });
    expect(headlineOf(person)).toEqual({ what: 'Guests cannot pay', rest: null });
  });
});

type Source = OverviewProject['sources'][number];

function source(key: string, name: string, over: Partial<Source> = {}): Source {
  return {
    key,
    displayName: name,
    kind: 'victoria',
    enabled: true,
    health: 'healthy',
    lastErrorAt: hoursAgo(1),
    pulls: true,
    heartbeat: false,
    ...over,
  };
}

function project(key: string, name: string, sources: Source[], over: Partial<OverviewProject> = {}): OverviewProject {
  return {
    key,
    name,
    isDefault: false,
    agentEnabled: true,
    openTickets: 0,
    sources,
    environments: [],
    repositories: 0,
    repoStates: [],
    ...over,
  };
}

const readProblem = { code: 'victoria_network_error', stream: 'logs', since: hoursAgo(2) };

describe('an error source that was never read', () => {
  const since = hoursAgo(72);
  const unread = source('office', 'Office logs', {
    health: 'failing',
    createdAt: since,
    lastErrorAt: null,
    problem: { code: 'victoria_network_error', stream: 'logs', since },
  });
  const said = troubleText(troubleOf(sickSources([project('SHOP', 'Online shop', [unread])], null), NOW));

  test('is said to be never read, however old it is', () => {
    expect(said).toBe('Office logs was never read.');
    expect(broken(said)).toEqual([]);
  });
});

describe('error sources that take in nothing', () => {
  const overview = [
    project('SHOP', 'Online shop', [
      source('shop-web', 'Shop web', { health: 'broken' }),
      source('office', 'Office logs', { health: 'healthy', problem: readProblem }),
      source('off', 'Old one', { enabled: false, health: 'off', problem: readProblem }),
      source('new', 'New one', { health: 'waiting', lastErrorAt: null, pulls: false }),
      source('quiet', 'Kiosk app', { health: 'no_token', pulls: false }),
      source('fresh', 'Fresh push', { health: 'no_token', lastErrorAt: null, pulls: false }),
      source('full', 'Loud app', { health: 'limited' }),
    ]),
    project('KIOSK', 'Store kiosk', [
      source('kiosk', 'Kiosk till', { health: 'failing', heartbeat: true, pulls: false }),
    ]),
  ];
  const sickNames = (scope: string | null) => sickSources(overview, scope).map((entry) => entry.name);

  test('are those that cannot be read, stopped or are full, and that somebody wants to report', () => {
    expect(sickNames(null)).toEqual(['Shop web', 'Office logs', 'Kiosk app', 'Loud app', 'Kiosk till']);
    expect(sickNames('KIOSK')).toEqual(['Kiosk till']);
  });

  test('are said in one or two sentences with each name', () => {
    const say = (names: readonly string[]) =>
      troubleText(
        troubleOf(
          sickSources(overview, null).filter((entry) => names.includes(entry.name)),
          NOW,
        ),
      );

    expect(say(['Office logs'])).toBe('Office logs could not be read for 2 h.');
    expect(say(['Shop web'])).toBe('Shop web takes in no errors.');
    expect(say(['Shop web', 'Kiosk app'])).toBe('Shop web and Kiosk app take in no errors.');
    expect(say(['Loud app'])).toBe('Loud app reached its hourly ticket limit.');
    expect(say(['Shop web', 'Loud app'])).toBe(
      'Shop web takes in no errors. Loud app reached its hourly ticket limit.',
    );
    expect(say([])).toBe('');
    expect([say(['Office logs']), say(['Shop web', 'Loud app'])].flatMap(broken)).toEqual([]);
  });

  test('a project says something once a source that reads or receives has reported', () => {
    expect(reportsSomething(overview, null)).toBe(true);
    const quiet = [
      project('SHOP', 'Online shop', [source('new', 'New one', { health: 'waiting', lastErrorAt: null })]),
    ];
    expect(reportsSomething(quiet, null)).toBe(false);
    expect(reportsSomething([project('SHOP', 'Online shop', [])], null)).toBe(false);
  });
});

describe('the headline without an open S1 that errs', () => {
  const quiet = project('SHOP', 'Online shop', [source('new', 'New one', { health: 'waiting', lastErrorAt: null })]);
  const reporting = project('SHOP', 'Online shop', [source('shop-web', 'Shop web')]);
  const bare = project('KIOSK', 'Store kiosk', []);
  const muted = standings([ticket(1, { severity: 'S1', muted: true, ...errors(5) })]);

  test('says first what the desk does not know, and only then that there is no error', () => {
    const said = [
      quietHeadline(null, null, []),
      quietHeadline([reporting, bare], 'KIOSK', []),
      quietHeadline([quiet], null, []),
      quietHeadline([reporting], null, muted),
      quietHeadline([reporting], null, []),
    ];

    expect(said).toEqual([
      'The error sources are unknown.',
      'No error source is connected.',
      'No error has arrived yet.',
      'No S1 ticket is open.',
      'No S1 errors in 24 hours.',
    ]);
    expect(said.flatMap(broken)).toEqual([]);
  });
});

describe('the headline over errors that nobody has rated', () => {
  const reporting = [project('SHOP', 'Online shop', [source('shop-web', 'Shop web')])];
  const said = (...tickets: Ticket[]) => quietHeadline(reporting, null, standings(tickets));

  test('says how many have no severity, instead of good news that nobody knows', () => {
    const one = ticket(1, { severity: null, ...errors(2) });
    const two = ticket(2, { severity: null, ...errors(1) });

    expect(said(one)).toBe('1 error has no severity.');
    expect(said(one, two, ticket(3, { severity: 'S2', ...errors(9) }))).toBe('2 errors have no severity.');
    expect([said(one), said(one, two)].flatMap(broken)).toEqual([]);
  });

  test('leaves out what is silent today, muted or closed', () => {
    expect(
      said(
        ticket(1, { severity: null, ...errors(0) }),
        ticket(2, { severity: null, muted: true, ...errors(5) }),
        ticket(3, { severity: null, in: 'closed', ...errors(5) }),
        ticket(4, { severity: null }),
      ),
    ).toBe('No S1 errors in 24 hours.');
  });
});

describe('the projects', () => {
  const environments = [
    {
      key: 'dev',
      name: 'Dev',
      closing: false,
      enabled: true,
      version: '2.15.0',
      runningSince: hoursAgo(5),
      pollError: null,
    },
    {
      key: 'production',
      name: 'Production',
      closing: true,
      enabled: true,
      version: '2.14.1',
      runningSince: '2026-12-22T09:00:00.000Z',
      pollError: null,
    },
  ];
  const overview = [
    project('KIOSK', 'Store kiosk', [], { openTickets: 7 }),
    project('SHOP', 'Online shop', [source('shop-web', 'Shop web')], { openTickets: 18, environments }),
  ];
  const rows = standings([
    ticket(1, { severity: 'S1', errorsDay: { now: 4, before: 1 } }),
    ticket(2, { severity: 'S3', errorsDay: { now: 3, before: 3 }, project: { key: 'SHOP', name: 'Online shop' } }),
    ticket(3, { project: { key: 'KIOSK', name: 'Store kiosk' }, errorsDay: { now: 1, before: 5 } }),
  ]);

  test('stand with S1 first, then errors, each with what it runs where it closes', () => {
    expect(projectStands(overview, rows, NOW)).toEqual([
      {
        key: 'SHOP',
        name: 'Online shop',
        open: 18,
        s1: 1,
        now: 7,
        before: 4,
        connected: true,
        trouble: [],
        last: { name: 'Production', version: '2.14.1', since: '2026-12-22T09:00:00.000Z' },
      },
      {
        key: 'KIOSK',
        name: 'Store kiosk',
        open: 7,
        s1: 0,
        now: 1,
        before: 5,
        connected: false,
        trouble: [],
        last: null,
      },
    ]);
  });
});

describe('the environment of a ticket', () => {
  const environments = [
    { key: 'dev', name: 'Dev', closing: false, enabled: true },
    { key: 'production', name: 'Production', closing: true, enabled: true },
  ].map((entry) => ({ ...entry, version: null, runningSince: null, pollError: null }));
  const reported = { occurrences: { count: 3, firstSeenAt: hoursAgo(9), lastSeenAt: hoursAgo(1) } };

  test('is said only when the closing environment never had the error', () => {
    expect(onlyOn(ticket(1, { environments: ['dev'], ...reported }), environments)).toBe('Only on Dev');
    expect(onlyOn(ticket(1, { environments: ['Production'], ...reported }), environments)).toBeNull();
    expect(onlyOn(ticket(1, { environments: ['dev', 'test'], ...reported }), environments)).toBeNull();
    expect(onlyOn(ticket(1, { environments: ['test'], ...reported }), environments)).toBe('Only on test');
    expect(onlyOn(ticket(1, { environments: ['dev'] }), environments)).toBeNull();
    expect(onlyOn(ticket(1, { environments: ['dev'], ...reported }), [])).toBeNull();
  });

  test('knows the closing environment under its tags too', () => {
    const tagged = environments.map((entry) => ({ ...entry, tags: entry.closing ? ['prod'] : ['develop'] }));

    expect(onlyOn(ticket(1, { environments: ['prod'], ...reported }), tagged)).toBeNull();
    expect(onlyOn(ticket(1, { environments: ['develop'], ...reported }), tagged)).toBe('Only on Dev');
  });
});

describe('the people of a ticket', () => {
  test('are you first, then the first names', () => {
    const names = new Map([['u-bob', 'Bob Miller']]);
    const line = peopleLine(
      [
        { id: 'u-bob', handle: 'bob' },
        { id: 'u-alice', handle: 'alice' },
        { id: 'u-dana', handle: 'dana' },
      ],
      ME.id,
      names,
    );

    expect(line).toBe('You, Bob and dana');
  });
});

describe('the address of Today', () => {
  test('keeps what is open, and an unknown value is the overview', () => {
    expect(readTodayAddress('?project=all&show=you')).toEqual({ show: 'you', by: null, since: 'visit' });
    expect(readTodayAddress('?show=news&by=clients&since=week')).toEqual({
      show: 'news',
      by: 'clients',
      since: 'week',
    });
    expect(readTodayAddress('?show=everything&since=year')).toEqual({ show: null, by: null, since: 'visit' });
    expect(readTodayAddress('')).toEqual({ show: null, by: null, since: 'visit' });
  });

  test('writes only what differs from the overview and keeps the project', () => {
    expect(todaySearch('?project=SHOP', { show: 'you' })).toBe('?project=SHOP&show=you');
    expect(todaySearch('?project=SHOP&show=you', { show: null })).toBe('?project=SHOP');
    expect(todaySearch('?project=all', { show: 'news', by: 'u-bob', since: 'today' })).toBe(
      '?project=all&show=news&by=u-bob&since=today',
    );
    expect(todaySearch('?show=news&by=u-bob&since=today', { show: null })).toBe('');
    expect(todaySearch('?show=news&since=today', { by: 'clients' })).toBe('?show=news&by=clients&since=today');
  });
});
