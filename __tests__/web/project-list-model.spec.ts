import { brokenVoice } from '@tests/fixtures/voice-rules.ts';
import type { OverviewProject } from '@web/api.ts';
import { closingLine, faultsOf, projectsSaid, workingSummary } from '@web/project-list-model.ts';
import { describe, expect, test } from 'vitest';

const NOW = '2026-11-25T08:00:00.000Z';

type OverviewEnvironment = NonNullable<OverviewProject['environments']>[number];

type Source = OverviewProject['sources'][number];

function source(key: string, fields: Partial<Source> = {}): Source {
  return {
    key,
    displayName: key,
    kind: 'http',
    enabled: true,
    health: 'healthy',
    pulls: false,
    heartbeat: false,
    ...fields,
  };
}

function environment(key: string, fields: Partial<OverviewEnvironment> = {}): OverviewEnvironment {
  return {
    key,
    name: key.charAt(0).toUpperCase() + key.slice(1),
    closing: key === 'production',
    enabled: true,
    version: '2.14.1',
    runningSince: NOW,
    pollError: null,
    ...fields,
  };
}

function project(key: string, name: string, fields: Partial<OverviewProject> = {}): OverviewProject {
  return {
    key,
    name,
    isDefault: false,
    agentEnabled: true,
    openTickets: 0,
    sources: [source(`${key}-source`)],
    repositories: 0,
    repoStates: [],
    ...fields,
  };
}

const UNREAD = { lastReadAt: null, installUrl: null };

const failing = source('logs', {
  displayName: 'Shop logs',
  health: 'failing',
  pulls: true,
  problem: { code: 'victoria_network_error', stream: 'logs', since: '2026-11-25T06:00:00.000Z' },
});

describe('what needs a look in a project', () => {
  test('is every source that does not work, with the reason, and no source that is off or waiting', () => {
    const faults = faultsOf(
      project('SHOP', 'Online shop', {
        sources: [
          failing,
          source('web', { displayName: 'Shop web', health: 'no_token' }),
          source('old', { health: 'off', enabled: false }),
          source('new', { health: 'waiting' }),
          source('later', { health: 'unknown' }),
        ],
      }),
      NOW,
    );

    expect(faults).toEqual([
      {
        id: 'source:logs',
        name: 'Shop logs',
        why: 'Not read for 2 h: no connection.',
        page: 'sources',
      },
      {
        id: 'source:web',
        name: 'Shop web',
        why: 'Nothing can send to it yet.',
        page: 'sources',
      },
    ]);
  });

  test('is every repository the desk cannot read, and every environment whose version it cannot read', () => {
    const faults = faultsOf(
      project('SHOP', 'Online shop', {
        repositories: 3,
        repoStates: [
          { repo: 'acme/shop', state: 'connected', ...UNREAD },
          { repo: 'acme/web', state: 'app_not_installed', ...UNREAD },
          { repo: 'acme/api', state: 'rate_limited', until: NOW, ...UNREAD },
        ],
        environments: [
          environment('dev', { pollError: 'timeout' }),
          environment('staging', { enabled: false, pollError: 'timeout' }),
          environment('production'),
        ],
      }),
      NOW,
    );

    expect(faults).toEqual([
      {
        id: 'repository:acme/web',
        name: 'acme/web',
        why: 'Not seen by the GitHub App.',
        page: 'repositories',
      },
      { id: 'environment:dev', name: 'Dev', why: 'Not read: no answer in time.', page: 'environments' },
    ]);
  });

  test('says of a repository what its page says, and leads to GitHub where GitHub helps', () => {
    const installUrl = 'https://github.com/apps/desk/installations/new';
    const known = { lastReadAt: null, installUrl };
    const faults = faultsOf(
      project('SHOP', 'Online shop', {
        repositories: 5,
        repoStates: [
          { repo: 'acme/office', state: 'app_not_installed', ...known },
          { repo: 'acme/shop', state: 'permission_missing', permissions: ['issues'], ...known },
          { repo: 'acme/kiosk', state: 'not_found', ...known },
          { repo: 'acme/web', state: 'not_read_yet', ...known },
          { repo: 'acme/api', state: 'connected', ...known },
        ],
      }),
      NOW,
    );

    expect(faults.map(({ why, link }) => [why, link])).toEqual([
      ['Not seen by the GitHub App.', installUrl],
      ['The GitHub App may not read issues.', installUrl],
      ['Not found on GitHub.', installUrl],
    ]);
  });
});

describe('a source whose last reads failed', () => {
  const since = '2026-11-25T06:00:00.000Z';
  const unread = source('logs', {
    displayName: 'Office logs',
    pulls: true,
    createdAt: '2026-11-20T08:00:00.000Z',
    problem: { code: 'victoria_connection_refused', stream: 'logs', since },
  });
  const web = source('web', { displayName: 'Shop web' });
  const shop = project('SHOP', 'Online shop', { sources: [web, unread] });

  test('needs a look as its own page says, and never counts as working', () => {
    expect(faultsOf(shop, NOW)).toEqual([
      { id: 'source:logs', name: 'Office logs', why: 'Not read for 2 h: connection refused.', page: 'sources' },
    ]);
    expect(workingSummary(shop.sources)).toBe('1 error source works.');
    expect(workingSummary([unread])).toBeNull();
    expect(projectsSaid({ githubApp: true, projects: [shop] }, NOW)).toEqual({
      say: '1 project.',
      warnings: ['Online shop needs a look.'],
    });
  });

  test('was never read, when it failed from the start', () => {
    const born = source('new', {
      pulls: true,
      health: 'waiting',
      createdAt: since,
      problem: { code: 'victoria_name_not_found', stream: 'logs', since },
    });

    expect(faultsOf(project('SHOP', 'Online shop', { sources: [born] }), NOW).map((fault) => fault.why)).toEqual([
      'Never read: name not found.',
    ]);
    expect(workingSummary([born])).toBeNull();
  });
});

describe('what the sources of a project do', () => {
  test.each([
    [['healthy'], 'Its error source works.'],
    [['healthy', 'healthy'], 'Both error sources work.'],
    [['healthy', 'healthy', 'healthy'], 'All 3 error sources work.'],
    [['healthy', 'off'], '1 error source works. 1 is off.'],
    [['off', 'off'], '2 error sources are off.'],
    [['healthy', 'healthy', 'waiting'], '2 error sources work. 1 waits for its first error.'],
    [['unknown'], '1 error source is not checked yet.'],
    [['healthy', 'failing'], '1 error source works.'],
    [['failing'], null],
  ] as const)('says %s as %s', (healths, said) => {
    const sources = healths.map((health, index) => source(`s${index}`, { health }));

    expect(workingSummary(sources)).toBe(said);
  });

  test('says what a source that waits for the first time waits for', () => {
    expect(workingSummary([source('a', { health: 'waiting', pulls: true })])).toBe(
      '1 error source waits for its first read.',
    );
    expect(workingSummary([source('a', { health: 'waiting', heartbeat: true })])).toBe(
      '1 error source waits for its collector.',
    );
    expect(workingSummary([])).toBeNull();
  });
});

describe('the closing environment of a project', () => {
  const closing = (fields: Partial<OverviewEnvironment>, githubApp = true) =>
    closingLine(project('SHOP', 'Online shop', { environments: [environment('production', fields)] }), githubApp);

  test('is named with its version', () => {
    expect(closing({})).toBe('Production 2.14.1');
  });

  test('is named with the first 7 characters of a whole commit', () => {
    expect(closing({ version: '4f9c2a7d1e8b3c6f5a0d9e2b7c4a1f8e6d3b5c9a' })).toBe('Production 4f9c2a7');
  });

  test('is said to be paused, or not read yet, but never given a version it does not have', () => {
    expect(closing({ enabled: false })).toBe('Production paused');
    expect(closing({ pollError: '' })).toBe('Production 2.14.1');
    expect(closing({ version: undefined, pollError: undefined })).toBe('Production not read yet');
    expect(closing({ version: null, runningSince: null })).toBe('Production not read yet');
    expect(closing({ version: null }, false)).toBeNull();
    expect(closing({ pollError: 'network' })).toBeNull();
  });

  test('is left out when the server sends none, and said to be missing when there is none', () => {
    expect(closingLine(project('SHOP', 'Online shop'), true)).toBeNull();
    expect(closingLine(project('SHOP', 'Online shop', { environments: [] }), true)).toBe('No environments');
    expect(closingLine(project('SHOP', 'Online shop', { environments: [environment('dev')] }), true)).toBeNull();
  });
});

describe('what the panel of the projects says', () => {
  const overview = (projects: OverviewProject[], githubApp = true) => ({ githubApp, projects });
  const broken = (key: string, name: string) => project(key, name, { sources: [failing] });

  test('that everything works, when every project has a source and nothing needs a look', () => {
    const said = projectsSaid(overview([project('SHOP', 'Online shop'), project('KIOSK', 'Kiosk')]), NOW);

    expect(said).toEqual({ say: '2 projects. Everything works.', warnings: [] });
  });

  test('nothing more than the count, while a project has no source, or a source is not known to work', () => {
    const bare = projectsSaid(overview([project('SHOP', 'Online shop', { sources: [] })]), NOW);
    const unknown = projectsSaid(
      overview([project('SHOP', 'Online shop', { sources: [source('a', { health: 'unknown' })] })]),
      NOW,
    );
    const unread = projectsSaid(
      overview([project('SHOP', 'Online shop', { environments: [environment('production', { version: null })] })]),
      NOW,
    );

    expect([bare.say, unknown.say, unread.say]).toEqual(['1 project.', '1 project.', '1 project.']);
    expect([...bare.warnings, ...unknown.warnings, ...unread.warnings]).toEqual([]);
  });

  test('which projects need a look, and only how many once naming them is too long', () => {
    const one = projectsSaid(overview([broken('SHOP', 'Online shop'), project('KIOSK', 'Kiosk')]), NOW);
    const two = projectsSaid(overview([broken('SHOP', 'Online shop'), broken('KIOSK', 'Kiosk')]), NOW);
    const three = projectsSaid(
      overview([broken('A', 'Back office'), broken('B', 'Customer portal'), broken('C', 'Store kiosk')]),
      NOW,
    );
    const long = projectsSaid(overview([broken('A', 'The warehouse system of the north and south region')]), NOW);

    expect(one).toEqual({ say: '2 projects.', warnings: ['Online shop needs a look.'] });
    expect(two.warnings).toEqual(['Online shop and Kiosk need a look.']);
    expect(three).toEqual({ say: '3 projects.', warnings: ['3 projects need a look.'] });
    expect(long.warnings).toEqual(['1 project needs a look.']);
  });

  test('that the desk reads nothing from GitHub, only while a project has a repository', () => {
    const listed = project('SHOP', 'Online shop', { repositories: 1 });
    const without = projectsSaid(overview([listed], false), NOW);
    const none = projectsSaid(overview([project('SHOP', 'Online shop')], false), NOW);

    expect(without).toEqual({ say: '1 project.', warnings: ['This desk reads nothing from GitHub.'] });
    expect(none).toEqual({ say: '1 project. Everything works.', warnings: [] });
  });

  test('that there is no project, to somebody who sees none', () => {
    expect(projectsSaid(overview([]), NOW)).toEqual({ say: 'No project yet.', warnings: [] });
  });

  test('in the voice of the desk', () => {
    const said = [
      projectsSaid(overview([broken('SHOP', 'Online shop'), broken('KIOSK', 'Kiosk')], false), NOW),
      projectsSaid(overview([project('SHOP', 'Online shop')]), NOW),
    ];
    const texts = said.flatMap((entry) => [entry.say, ...entry.warnings]);
    const healths: Source['health'][] = ['healthy', 'off', 'waiting', 'unknown'];
    const summaries = healths.map((health) => workingSummary([source('a'), source('b', { health })]));

    expect([...texts, ...summaries.map(String)].flatMap(brokenVoice)).toEqual([]);
  });
});

describe('an environment whose version has no field', () => {
  test('is said as on its own page, with the fields there are', () => {
    const faults = faultsOf(
      project('SHOP', 'Online shop', {
        environments: [
          environment('staging', {
            pollError: 'field_missing',
            pollMissing: { field: 'appVersion', present: false, found: ['version', 'build', 'commit'], more: false },
          }),
        ],
      }),
      NOW,
    );

    expect(faults.map(({ why }) => why)).toEqual([
      'Not read. It has no field appVersion. It has version, build and commit.',
    ]);
  });
});
