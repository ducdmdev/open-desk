import { projectOfIssue } from '@desk/domain/repo-routing.ts';
import { brokenVoice } from '@tests/fixtures/voice-rules.ts';
import type { ApiError, ProjectView, RepoIssues, RepoSetting, RepoStatus } from '@web/api.ts';
import {
  either,
  ISSUE_CHOICES,
  issueLabelsOf,
  issuesRest,
  labelsRefusal,
  readingOf,
  removalQuestion,
  repoRefusal,
  repoSlug,
  repositoriesSaid,
  repositoryRefusal,
  runningSentence,
  sharedSentence,
  statusOfRepo,
  stopReadingQuestion,
  stopsReading,
  stopsTaking,
  stopTakingQuestion,
  takenBy,
  takesMore,
} from '@web/repositories-model.ts';
import { describe, expect, test } from 'vitest';

const NOW = '2026-11-25T08:00:00.000Z';
const REPO = 'acme/shop';

function project(key: string, name: string, fields: Partial<ProjectView> = {}): ProjectView {
  return {
    key,
    name,
    description: null,
    isDefault: false,
    repos: [],
    areaLabels: [],
    issueLabels: [],
    workRules: null,
    privacy: 'standard',
    agentEnabled: true,
    agentDailyUsdCap: null,
    revision: 1,
    ...fields,
  };
}

const uses = (issues: RepoIssues, repo = REPO): RepoSetting => ({ repo, issues });

function requestFailed(code: string, detail: Extract<ApiError, { kind: 'request_failed' }>['detail'] = {}): ApiError {
  return { kind: 'request_failed', status: 409, code, detail };
}

describe('which issues of a repository become tickets', () => {
  test('is said as a sentence whose first words are the choice', () => {
    expect(Object.values(ISSUE_CHOICES).map((choice) => `${choice.name} ${choice.rest}`)).toEqual([
      'Every issue becomes a ticket.',
      'Issues with a label become tickets.',
      'No issue becomes a ticket.',
    ]);
  });

  const CHOICES: readonly RepoIssues[] = ['all', 'labelled', 'off'];
  const CASES = CHOICES.flatMap((own) =>
    CHOICES.flatMap((other) =>
      [[], ['shop']].flatMap((mine) => [[], ['kiosk', 'mobile']].map((theirs) => ({ own, other, mine, theirs }))),
    ),
  ).filter(({ own, other }) => !(own === 'all' && other === 'all'));

  test.each(CASES)(
    'says where issues go as the desk sends them: $own here with $mine, $other there with $theirs',
    ({ own, other, mine, theirs }) => {
      const shop = project('SHOP', 'Online shop', { repos: [uses(own)], issueLabels: mine });
      const kiosk = project('KIOSK', 'Kiosk', { repos: [uses(other)], issueLabels: theirs });
      const candidates = [shop, kiosk];
      const goesTo = (labels: string[]) => projectOfIssue(candidates, { repo: REPO, labels })?.key ?? null;
      const said = sharedSentence(candidates, shop, REPO) ?? '';
      const takesNone = own === 'off' || (own === 'labelled' && mine.length === 0);
      const every = takesNone ? 'Kiosk takes every issue.' : 'Kiosk takes every other issue.';

      if (said.includes(every)) expect(goesTo([])).toBe('KIOSK');
      if (own === 'all') expect(goesTo([])).toBe('SHOP');
      if (own !== 'off' && mine.length > 0) expect(goesTo(mine)).toBe('SHOP');
      if (own === 'off') expect([goesTo([]), goesTo(mine)]).not.toContain('SHOP');
      if (other === 'all') expect(said).toBe(every);
      else if (theirs.length > 0 && other === 'labelled') {
        expect(goesTo(theirs)).toBe('KIOSK');
        expect(said).toBe('Issues with kiosk or mobile go to Kiosk.');
      } else {
        expect(said).toBe('Kiosk uses it too.');
      }
      expect(brokenVoice(said)).toEqual([]);
    },
  );

  test('says nothing about sharing while no other project lists the repository', () => {
    const shop = project('SHOP', 'Online shop', { repos: [uses('all')] });

    expect(sharedSentence([shop], shop, REPO)).toBeNull();
  });

  test('names every project that shares it, in the order of their keys', () => {
    const shop = project('SHOP', 'Online shop', { repos: [uses('labelled')], issueLabels: ['cart'] });
    const candidates = [
      shop,
      project('PORTAL', 'Portal', { repos: [uses('labelled')], issueLabels: ['invoices'] }),
      project('DESK', 'Back office', { repos: [uses('all')] }),
    ];

    expect(sharedSentence(candidates, shop, REPO)).toBe(
      'Back office takes every other issue. Issues with invoices go to Portal.',
    );
  });

  test('goes by the project as it was just saved, not by the list of the frame', () => {
    const before = project('SHOP', 'Online shop', { repos: [uses('labelled')], issueLabels: ['cart'] });
    const kiosk = project('KIOSK', 'Kiosk', { repos: [uses('labelled')] });
    const after = { ...before, repos: [uses('off')] };
    const other = project('DESK', 'Back office', { repos: [uses('all')] });

    expect(sharedSentence([before, kiosk, other], after, REPO)).toBe(
      'Back office takes every issue. Kiosk uses it too.',
    );
  });

  test('keeps the choice the same for a project that hides more and one that hides less', () => {
    const strict = project('SHOP', 'Online shop', { repos: [uses('labelled')], privacy: 'healthcare-de' });
    const loose = project('KIOSK', 'Kiosk', { repos: [uses('all')], privacy: 'off' });
    const even = [{ ...strict, privacy: 'off' as const }, loose];

    expect(sharedSentence([strict, loose], strict, REPO)).toBe(sharedSentence(even, strict, REPO));
    expect(takenBy([strict, loose], 'SHOP', REPO)).toBe('Kiosk');
  });

  test('offers every issue only while no other project takes it', () => {
    const shop = project('SHOP', 'Online shop', { repos: [uses('all')] });

    expect(takenBy([shop], 'KIOSK', REPO)).toBe('Online shop');
    expect(takenBy([shop], 'SHOP', REPO)).toBeNull();
    expect(takenBy([shop], 'KIOSK', 'acme/web')).toBeNull();
  });

  test('knows when nobody would read the issues any more', () => {
    const shop = project('SHOP', 'Online shop', { repos: [uses('all')] });
    const kiosk = project('KIOSK', 'Kiosk', { repos: [uses('labelled')] });

    expect(stopsReading([shop], shop, [uses('off')], REPO)).toBe(true);
    expect(stopsReading([shop], shop, [], REPO)).toBe(true);
    expect(stopsReading([shop, kiosk], shop, [uses('off')], REPO)).toBe(false);
    expect(stopsReading([shop], shop, [uses('labelled')], REPO)).toBe(false);
    expect(stopsReading([shop], { ...shop, repos: [uses('off')] }, [], REPO)).toBe(false);
  });

  test('counts a project that takes labelled issues only once it has a label', () => {
    const shop = project('SHOP', 'Online shop', { repos: [uses('all')] });
    const bare = project('KIOSK', 'Kiosk', { repos: [uses('labelled')] });
    const named = { ...bare, issueLabels: ['kiosk'] };

    expect(stopsTaking([shop, bare], shop, [uses('off')], REPO)).toBe(true);
    expect(stopsTaking([shop, named], shop, [uses('off')], REPO)).toBe(false);
    expect(stopsTaking([shop], shop, [uses('off')], REPO)).toBe(true);
    expect(stopsTaking([shop], { ...shop, repos: [uses('labelled')] }, [uses('off')], REPO)).toBe(false);
    expect(stopsReading([shop, bare], shop, [uses('off')], REPO)).toBe(false);
  });

  test('says what becomes of tickets whose repository is still read', () => {
    expect(stopTakingQuestion()).toBe('No project you see takes new issues then. Their tickets still follow them.');
    expect(brokenVoice(stopTakingQuestion())).toEqual([]);
  });

  test('knows when a change takes more issues', () => {
    expect(takesMore('off', 'labelled')).toBe(true);
    expect(takesMore('labelled', 'all')).toBe(true);
    expect(takesMore('all', 'off')).toBe(false);
  });

  test('names at most 3 of many labels', () => {
    expect(either(['kiosk'])).toBe('kiosk');
    expect(either(['kiosk', 'mobile'])).toBe('kiosk or mobile');
    expect(either(['a', 'b', 'c', 'd'])).toBe('a, b, c or d');
    expect(either(['a', 'b', 'c', 'd', 'e'])).toBe('a, b, c or 2 more');
  });

  test('asks in words what is lost', () => {
    expect(stopReadingQuestion()).toBe(
      'No project you see takes these issues then. Their tickets no longer follow them.',
    );
    expect(removalQuestion(REPO, false)).toBe('Remove acme/shop? Its tickets stay.');
    expect(removalQuestion(REPO, true)).toBe('Remove acme/shop? Its tickets stay, but no longer follow their issue.');
    expect(runningSentence(REPO, ['Staging'])).toBe('Staging runs acme/shop. Give it another repository first.');
    expect(runningSentence(REPO, ['Staging', 'Production'])).toBe(
      'Staging and Production run acme/shop. Give them another repository first.',
    );
    expect(runningSentence(REPO, [])).toBe('An environment runs acme/shop. Give it another repository first.');
  });
});

describe('a repository somebody adds', () => {
  test('is read from what people paste', () => {
    expect(repoSlug(' Acme/Shop ')).toBe('acme/shop');
    expect(repoSlug('https://github.com/acme/shop.git')).toBe('acme/shop');
    expect(repoSlug('http://github.com/Acme/Shop/')).toBe('acme/shop');
  });

  test('is refused at its field in a wrong form, a second time or past 100', () => {
    const repos = [uses('all')];

    expect(repoRefusal(repos, 'not a repository')).toBe('Write it as owner/name, such as acme/shop.');
    expect(repoRefusal(repos, 'acme/../shop')).toBe('Write it as owner/name, such as acme/shop.');
    expect(repoRefusal(repos, 'ACME/shop')).toBe('acme/shop is already here.');
    expect(repoRefusal(repos, 'acme/web')).toBeNull();
    const full = Array.from({ length: 100 }, (_, index) => uses('all', `acme/r${index}`));
    expect(repoRefusal(full, 'acme/web')).toBe('A project has at most 100 repositories.');
  });
});

describe('the labels that bring issues here', () => {
  const others = [project('KIOSK', 'Kiosk', { issueLabels: ['kiosk'] })];

  test('are stored in lower case, once, in order', () => {
    expect(issueLabelsOf(' Web, shop ,web,')).toEqual(['shop', 'web']);
  });

  test('are refused at their field', () => {
    expect(labelsRefusal(others, 'SHOP', 'web, Kiosk')).toBe('kiosk belongs to Kiosk. A label belongs to 1 project.');
    expect(labelsRefusal(others, 'KIOSK', 'kiosk')).toBeNull();
    expect(labelsRefusal(others, 'SHOP', Array.from({ length: 31 }, (_, index) => `l${index}`).join(','))).toBe(
      'A project has at most 30 of these labels.',
    );
    for (const label of ['x'.repeat(51), 'order 123456', 'a\u0007b']) {
      expect(labelsRefusal(others, 'SHOP', label)).toBe(
        'At most 50 characters, no control character. No 6 digits in a row.',
      );
    }
  });
});

describe('whether the desk can read a repository', () => {
  const READ = '2026-11-25T07:58:00.000Z';
  const known = { repo: REPO, lastReadAt: READ, installUrl: null };
  const installUrl = 'https://github.com/organizations/acme/settings/installations';

  test('says when it was read, or that it was not read yet', () => {
    expect(readingOf({ ...known, state: 'connected' }, NOW)).toEqual({
      tone: 'calm',
      text: 'Read 2 min ago',
      advice: null,
      link: null,
      last: null,
    });
    expect(readingOf({ ...known, lastReadAt: null, state: 'not_read_yet' }, NOW).text).toBe('Not read yet');
  });

  const PROBLEMS: readonly [RepoStatus, 'warn' | 'bad', string, string, string | null][] = [
    [
      { ...known, state: 'app_not_installed', installUrl },
      'bad',
      'Not seen by the GitHub App.',
      'Install it there, or add this repository to it.',
      installUrl,
    ],
    [
      { ...known, state: 'permission_missing', permissions: ['checks'] },
      'bad',
      'The GitHub App may not read checks.',
      'Give it that right, then accept it for acme.',
      null,
    ],
    [
      { ...known, state: 'permission_missing', permissions: ['pull_requests', 'statuses'] },
      'bad',
      'The GitHub App lacks 2 read rights.',
      'Give it pull requests and commit statuses. Then accept them for acme.',
      null,
    ],
    [
      { ...known, state: 'rate_limited', until: '2026-11-25T08:30:00.000Z' },
      'warn',
      expect.stringMatching(/^GitHub lets the desk wait until \d\d:30\.$/),
      'Then it reads on.',
      null,
    ],
    [
      { ...known, state: 'not_found', installUrl },
      'bad',
      'Not found on GitHub.',
      'Check the name and what the app reads.',
      installUrl,
    ],
  ];

  test.each(PROBLEMS)('says what is wrong and what to do: %o', (status, tone, text, advice, link) => {
    const reading = readingOf(status, NOW);

    expect(reading).toEqual({ tone, text, advice, link, last: 'Last read 2 min ago' });
    for (const line of [reading.text, reading.advice ?? '']) expect(brokenVoice(line)).toEqual([]);
  });

  test('keeps silent about a last read that never happened', () => {
    expect(readingOf({ ...known, lastReadAt: null, state: 'not_found' }, NOW).last).toBeNull();
  });
});

describe('what the page says first', () => {
  const states = (...kinds: RepoStatus['state'][]): RepoStatus[] =>
    kinds.map((state, index): RepoStatus => {
      const base = { repo: `acme/r${index}`, lastReadAt: null, installUrl: null };
      if (state === 'permission_missing') return { ...base, state, permissions: ['checks'] };
      if (state === 'rate_limited') return { ...base, state, until: NOW };
      return { ...base, state };
    });
  const repos = (count: number) => Array.from({ length: count }, (_, index) => uses('all', `acme/r${index}`));

  test.each([
    [['connected'], '1 repository. The desk reads it.', null],
    [['connected', 'connected'], '2 repositories. The desk reads both.', null],
    [['connected', 'connected', 'connected'], '3 repositories. The desk reads all.', null],
    [['not_read_yet'], '1 repository.', null],
    [['connected', 'not_read_yet'], '2 repositories.', null],
    [['not_read_yet', 'not_read_yet', 'connected'], '3 repositories.', null],
    [['not_read_yet', 'not_read_yet'], '2 repositories.', null],
    [['not_read_yet', 'not_read_yet', 'not_read_yet'], '3 repositories.', null],
    [['rate_limited', 'connected'], '2 repositories. GitHub lets the desk wait.', null],
    [['not_found'], '1 repository. It cannot be read.', 'GitHub does not find acme/r0.'],
    [['not_found', 'not_found'], '2 repositories. Neither can be read.', 'GitHub does not find acme/r0.'],
    [
      ['app_not_installed', 'not_found', 'connected'],
      '3 repositories. 2 cannot be read.',
      'The GitHub App does not see acme/r0.',
    ],
  ] as const)('%j', (kinds, say, warn) => {
    const said = repositoriesSaid(repos(kinds.length), states(...kinds), NOW);

    expect(said).toEqual({ say, sub: null, warn });
    expect(brokenVoice(said.say)).toEqual([]);
  });

  test('counts what the project lists, also before the desk knows about each', () => {
    const known = states('connected');

    expect(repositoriesSaid(repos(2), known, NOW).say).toBe('2 repositories.');
    expect(repositoriesSaid(repos(1), states('connected', 'not_found'), NOW)).toEqual({
      say: '1 repository. The desk reads it.',
      sub: null,
      warn: null,
    });
    expect(statusOfRepo(known, 'acme/r1')).toEqual({
      repo: 'acme/r1',
      state: 'not_read_yet',
      lastReadAt: null,
      installUrl: null,
    });
    expect(statusOfRepo(null, 'acme/r1')).toBeUndefined();
  });

  test('says that a project without one moves no ticket by a pull request', () => {
    expect(repositoriesSaid([], [], NOW)).toEqual({
      say: 'This project has no repository.',
      sub: 'So no pull request moves its tickets.',
      warn: null,
    });
  });

  test('says that the desk reads nothing from GitHub, and who sets that up', () => {
    const said = repositoriesSaid(repos(1), null, NOW);

    expect(said).toEqual({
      say: 'This desk reads nothing from GitHub.',
      sub: 'No issue becomes a ticket. No pull request or release moves a ticket. Whoever runs the desk sets up a GitHub App.',
      warn: null,
    });
    expect(brokenVoice(said.sub ?? '')).toEqual([]);
  });

  test('says what is chosen without a promise, while the desk reads nothing', () => {
    expect(
      (['all', 'labelled', 'off'] as const).map(
        (issues) => `${ISSUE_CHOICES[issues].name} ${issuesRest(issues, false)}`,
      ),
    ).toEqual(['Every issue is chosen.', 'Issues with a label are chosen.', 'No issue becomes a ticket.']);
    expect(issuesRest('all', true)).toBe('becomes a ticket.');
    const kiosk = project('KIOSK', 'Kiosk', { repos: [uses('all')] });
    const shop = project('SHOP', 'Online shop', { repos: [uses('labelled')], issueLabels: ['shop'] });

    expect(sharedSentence([shop, kiosk], shop, REPO, false)).toBe('Kiosk uses it too.');
    expect(sharedSentence([shop, kiosk], kiosk, REPO, false)).toBe('Online shop uses it too.');
  });
});

describe('a refusal of the desk', () => {
  const projects = [project('KIOSK', 'Kiosk'), project('SHOP', 'Online shop')];
  const environments = [
    { key: 'staging', name: 'Staging' },
    { key: 'production', name: 'Production' },
  ];
  const refusal = (error: ApiError) => repositoryRefusal(error, projects, environments);

  test('says who has every issue or a label, and which environments run a repository', () => {
    expect(
      refusal(requestFailed('repo_issues_taken', { projectConflicts: [{ value: 'acme/kiosk', key: 'KIOSK' }] })),
    ).toEqual({ field: 'repo', message: 'Kiosk takes every issue of acme/kiosk.' });
    expect(
      refusal(requestFailed('label_in_other_project', { projectConflicts: [{ value: 'shop', key: 'SHOP' }] })),
    ).toEqual({ field: 'labels', message: 'shop belongs to Online shop. A label belongs to 1 project.' });
    expect(
      refusal(
        requestFailed('repo_in_use', {
          projectConflicts: [
            { value: 'acme/shop', key: 'staging' },
            { value: 'acme/shop', key: 'production' },
          ],
        }),
      ),
    ).toEqual({ field: null, message: 'Staging and Production run acme/shop. Give them another repository first.' });
  });

  test.each([
    [{ field: 'repos', code: 'invalid' }, 'repo', 'Write it as owner/name, such as acme/shop.'],
    [{ field: 'repos', code: 'twice' }, 'repo', 'A repository is listed 2 times, differently.'],
    [{ field: 'repos', code: 'too_many' }, 'repo', 'A project has at most 100 repositories.'],
    [{ field: 'issueLabels', code: 'too_many' }, 'labels', 'A project has at most 30 of these labels.'],
    [
      { field: 'issueLabels', code: 'invalid' },
      'labels',
      'At most 50 characters, no control character. No 6 digits in a row.',
    ],
  ] as const)('puts %o at its field', (problem, field, message) => {
    expect(refusal(requestFailed('invalid_project', { projectProblems: [problem] }))).toEqual({ field, message });
    expect(brokenVoice(message)).toEqual([]);
  });

  test('says what is left in the words of the project pages', () => {
    expect(refusal(requestFailed('project_not_found')).message).toBe('This project is gone. Nothing was saved.');
    expect(refusal({ kind: 'network' }).message).toBe('The desk does not answer.');
  });
});
