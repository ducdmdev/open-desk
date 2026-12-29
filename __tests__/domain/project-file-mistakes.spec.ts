import { lines, withFileDesk } from '@tests/fixtures/project-file.ts';
import { describe, test } from 'vitest';

const HEAD = ['version: 1', 'project:', '  key: SHOP', '  name: Online shop'];

function file(...more: string[]): string {
  return [...HEAD, ...more].join('\n');
}

const HTTP_SOURCE = [
  'sources:',
  '  - key: shop-web',
  '    name: Shop web',
  '    kind: http',
  '    environment: production',
];

const SECRET = `ghp_${'a1B2'.repeat(9)}`;

const MISTAKES: readonly (readonly [name: string, text: string, expected: readonly string[]])[] = [
  ['an empty file', '', [':- the file is empty']],
  [
    'YAML that does not parse',
    'version: 1\nproject: [a\n',
    [':3 the indentation does not fit here, or a bracket or quote above is not closed'],
  ],
  [
    'several documents',
    'version: 1\n---\nversion: 1\n',
    [':- the file holds several documents (---); one file is one project'],
  ],
  ['a key twice', file('  name: Again'), [':5 the same key appears twice in one block; keep one of them']],
  [
    'anchors that explode',
    [
      'a: &a [x, x, x, x, x, x, x, x, x]',
      'b: &b [*a, *a, *a, *a, *a, *a, *a, *a, *a]',
      'c: &c [*b, *b, *b, *b, *b, *b, *b, *b, *b]',
      'd: &d [*c, *c, *c, *c, *c, *c, *c, *c, *c]',
    ].join('\n'),
    [':- the file repeats anchors (&name / *name) too often to read'],
  ],
  ['a file over 256 KB', `# ${'x'.repeat(270_000)}`, [':- the file has 270002 bytes; at most 262144 are read']],
  ['a list at the top', '- a\n- b\n', [':1 the file must be a mapping with version and project at the top']],
  [
    'another version',
    file().replace('version: 1', 'version: 2'),
    ['version:1 this desk reads version 1; write version: 1'],
  ],
  [
    'a version in quotes',
    file().replace('version: 1', 'version: "1"'),
    ['version:1 this desk reads version 1; write version: 1 without quotes'],
  ],
  [
    'a pattern that starts with * without quotes',
    file('ignore:', '  - message: *timeout*', '    reason: Noise'),
    [':6 a value that starts with * is read as a reference (&name / *name); put it in quotes, like "*timeout*"'],
  ],
  [
    'a pattern of several words that starts with * without quotes',
    file('ignore:', '  - message: *ResizeObserver loop*', '    reason: Noise'),
    [':6 a value that starts with * is read as a reference (&name / *name); put it in quotes, like "*timeout*"'],
  ],
  [
    'a colon in a value without quotes',
    file('  description: Shop: the portal'),
    [':5 a value that holds ": " must be in quotes, or the line below is indented too far'],
  ],
  [
    'a line without its colon',
    'version: 1\nproject\n  key: SHOP\n',
    [':2 a colon is missing here, or the indentation does not fit'],
  ],
  ['no version', HEAD.slice(1).join('\n'), ['version:1 is missing; write version: 1']],
  ['no project', 'version: 1\n', ['project:1 is missing']],
  [
    'a misspelled key',
    file('enviroments: []'),
    ['enviroments:5 unknown key `enviroments`: did you mean `environments`?'],
  ],
  [
    'a misspelled field',
    file(...HTTP_SOURCE.slice(0, 4), '    enviroment: production'),
    ['sources[0].enviroment:9 unknown key `enviroment`: did you mean `environment`?'],
  ],
  [
    'a key with no near name',
    file('  colour: blue'),
    [
      'project.colour:5 unknown key `colour`; the keys here are key, name, description, default, privacy, repositories, issueLabels, areaLabels, workRules, agent',
    ],
  ],
  [
    'a number for text',
    file('  description: 12'),
    ['project.description:5 expected text, got a number; put it in quotes'],
  ],
  ['text for a list', file('  repositories: acme/shop'), ['project.repositories:5 expected a list, got text']],
  [
    'a word outside the choices',
    file('  privacy: strict'),
    ['project.privacy:5 expected one of off, standard, healthcare-de'],
  ],
  [
    'a key of the wrong shape',
    'version: 1\nproject:\n  key: shop\n  name: Shop\n',
    ['project.key:3 A project key is 2 to 10 capital letters and digits and starts with a letter, for example SHOP.'],
  ],
  [
    'a name that is too long',
    file().replace('Online shop', 'n'.repeat(65)),
    ['project.name:4 A project needs a name of at most 64 characters, on one line.'],
  ],
  [
    'a repository that is none',
    file('  repositories:', '    - acme/shop', '    - not-a-repo'),
    ['project.repositories[1]:7 A repository must be written as owner/name.'],
  ],
  [
    'a daily limit below zero',
    file('  agent:', '    dailyLimitUsd: -1'),
    [
      'project.agent.dailyLimitUsd:6 The daily limit of the AI agent is an amount in US dollars from 0 to 100000, written like 2.50, or null for none.',
    ],
  ],
  [
    'environment values outside the limits',
    file(
      'environments:',
      '  - key: Production',
      '    name: Production',
      '    version:',
      '      url: ftp://shop.example.com',
      '      everyMinutes: 0',
      '      graceMinutes: 2000',
      '    repository: shop',
    ),
    [
      'environments[0].key:6 An environment key may only use lowercase letters, digits and single dashes (for example "staging"), at most 64 characters.',
      'environments[0].version.url:9 A version URL must be a plain http or https address without a username or password.',
      'environments[0].version.everyMinutes:10 The poll interval must be between 1 minute and 24 hours.',
      'environments[0].version.graceMinutes:11 The grace period must be between 0 minutes and 24 hours.',
      'environments[0].repository:12 The repository must be written as owner/name.',
    ],
  ],
  [
    'two environments with one key',
    file('environments:', '  - key: a', '    name: A', '  - key: a', '    name: B'),
    ['environments[1].key:8 Two environments share a key. Keys must be unique.'],
  ],
  [
    'an enabled environment without an address',
    file('environments:', '  - key: a', '    name: A', '    closing: true', '    enabled: true'),
    [
      'environments[0].repository:6 An enabled environment needs a repository, written as owner/name.',
      'environments[0].enabled:9 An enabled environment needs a version URL to poll.',
    ],
  ],
  [
    'two closing environments',
    file(
      'environments:',
      '  - key: a',
      '    name: A',
      '    closing: true',
      '  - key: b',
      '    name: B',
      '    closing: true',
    ),
    [
      'environments[1].closing:11 Only one environment can be the closing one. While any environment is enabled, exactly one enabled environment must be marked closing.',
    ],
  ],
  [
    'a status the desk does not have',
    file('environments:', '  - key: a', '    name: A', '    status: Ready on stagin'),
    [
      'environments[0].status:8 this desk has no status "Ready on stagin"; choose one of Ready on dev, Ready on staging',
    ],
  ],
  [
    'a status that does not mean deployed',
    file('environments:', '  - key: a', '    name: A', '    status: in-review'),
    [
      'environments[0].status:8 In review does not mean Deployed, so tickets cannot move to it; choose one of Ready on dev, Ready on staging',
    ],
  ],
  [
    'a repository the project does not have',
    file('environments:', '  - key: a', '    name: A', '    repository: acme/other'),
    ['environments[0].repository:8 acme/other is not one of the repositories of the project'],
  ],
  [
    'a wrong status and repository beside another mistake of an environment',
    file(
      'environments:',
      '  - key: a',
      '    name: A',
      '    closng: true',
      '    status: Ready on stagin',
      '    repository: acme/other',
    ),
    [
      'environments[0].closng:8 unknown key `closng`: did you mean `closing`?',
      'environments[0].status:9 this desk has no status "Ready on stagin"; choose one of Ready on dev, Ready on staging',
      'environments[0].repository:10 acme/other is not one of the repositories of the project',
    ],
  ],
  [
    'a new environment without a name',
    file('environments:', '  - key: a'),
    ['environments[0].name:6 is needed for a new environment'],
  ],
  [
    'a source with values outside the limits',
    file(
      'sources:',
      '  - key: Shop Web',
      `    name: ${'n'.repeat(121)}`,
      '    kind: htp',
      '    environment: "pro duction"',
    ),
    [
      'sources[0].key:6 A key has lowercase letters, digits and dashes, starts with a letter or digit, and has at most 63.',
      'sources[0].name:7 A name has 1 to 120 characters.',
      'sources[0].kind:8 unknown kind `htp`: did you mean `http`?',
      'sources[0].environment:9 Letters, digits, dots, colons, dashes and underscores, starting with a letter or digit, at most 120.',
    ],
  ],
  [
    'a source that is listed twice',
    file(...HTTP_SOURCE, ...HTTP_SOURCE.slice(1)),
    ['sources[1].key:10 the source shop-web is listed twice'],
  ],
  [
    'a new source without what a source needs',
    file('sources:', '  - key: shop-web'),
    [
      'sources[0].name:6 is needed for a new source',
      'sources[0].kind:6 is needed for a new source',
      'sources[0].environment:6 is needed for a new source',
    ],
  ],
  [
    'a setting of the wrong form',
    file(
      'sources:',
      '  - key: logs',
      '    name: Logs',
      '    kind: victoria',
      '    environment: production',
      '    settings:',
      '      environmentTag: production',
      '      logsUrl: victoria:9428',
    ),
    [
      'sources[0].settings.logsUrl:12 An address starts with http:// or https://, and holds no password, query or fragment.',
    ],
  ],
  [
    'a setting the kind does not have',
    file(...HTTP_SOURCE, '    settings:', '      origin: [https://shop.example.com]'),
    ['sources[0].settings.origin:11 kind http has no setting "origin"; did you mean `origins`?'],
  ],
  [
    'settings that miss what the kind needs',
    file(
      'sources:',
      '  - key: logs',
      '    name: Logs',
      '    kind: victoria',
      '    environment: production',
      '    settings:',
      '      environmentTag: production',
    ),
    ['sources[0].settings.logsUrl:10 Give a VictoriaLogs address, a VictoriaTraces address, or both.'],
  ],
  [
    'an ignore rule with two patterns',
    file('ignore:', '  - message: a*', '    service: b', '    reason: noise'),
    ['ignore[0]:6 A rule has exactly one of service, operation, message or environment.'],
  ],
  [
    'an ignore rule that drops everything',
    file('ignore:', '  - message: "**"', '    reason: noise'),
    ['ignore[0].message:6 A pattern of only * would drop every error. Add some of the text it should match.'],
  ],
  [
    'an ignore rule without a reason',
    file('ignore:', '  - message: "*timeout*"'),
    ['ignore[0].reason:6 is needed for a new rule'],
  ],
  [
    'a pattern that holds what the profile hides',
    file('ignore:', '  - message: "*jane@example.com*"', '    reason: noise'),
    ['ignore[0].message:6 The pattern holds text the privacy profile hides. Write * in its place.'],
  ],
  [
    'a secret',
    file(`  workRules: "Use ${SECRET} to deploy"`),
    ['project.workRules:5 this looks like a secret (a password, a token or a key); a project file holds none'],
  ],
];

describe('what a person sees for a mistake in a project file', () => {
  test.concurrent.for(MISTAKES)('%s', async ([, text, expected], { expect }) => {
    await withFileDesk(async (desk) => {
      const before = await desk.snapshot();
      const report = await desk.apply(text);
      expect(report.status).toBe('refused');
      expect(lines(report)).toEqual(expected);
      expect(await desk.snapshot()).toBe(before);
    });
  });

  test.concurrent('every mistake is reported at once, those only the desk can see with them', async ({ expect }) => {
    await withFileDesk(async (desk) => {
      const before = await desk.snapshot();
      const report = await desk.apply(
        file(
          '  privacy: strict',
          'environments:',
          '  - key: a',
          '    name: A',
          '    status: nowhere',
          'sources:',
          '  - key: one',
          '    name: One',
          '    kind: http',
          '    environment: production',
          '  - key: two',
          '    nmae: Two',
          '    kind: http',
          '    environment: production',
          'ignore:',
          '  - message: "*x*"',
        ),
      );
      expect(lines(report).map((line) => line.split(':')[0])).toEqual([
        'project.privacy',
        'environments[0].status',
        'sources[1].nmae',
        'ignore[0].reason',
      ]);
      expect(await desk.snapshot()).toBe(before);
    });
  });

  test.concurrent('a mistake in the last source changes nothing', async ({ expect }) => {
    await withFileDesk(async (desk) => {
      const before = await desk.snapshot();
      const report = await desk.apply(
        file(
          '  repositories: [acme/shop]',
          'environments:',
          '  - key: production',
          '    name: Production',
          '    closing: true',
          ...HTTP_SOURCE,
          '  - key: logs',
          '    name: Logs',
          '    kind: victoria',
          '    environment: production',
          'ignore:',
          '  - message: "*x*"',
          '    reason: noise',
        ),
      );
      expect(lines(report)).toEqual([
        'sources[1].settings.environmentTag:15 is needed for kind victoria. Letters, digits, dots, colons, dashes and underscores, starting with a letter or digit, at most 120.',
      ]);
      expect(await desk.snapshot()).toBe(before);
    });
  });
});
