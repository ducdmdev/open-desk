import { createErrorSource, listErrorSources } from '@desk/domain/error-sources.ts';
import { createIgnoreRule, listIgnoreRules, setIgnoreRuleEnabled } from '@desk/domain/ignore-rules.ts';
import { createProject, getProject } from '@desk/domain/projects.ts';
import { listReleaseEnvironments, replaceReleaseEnvironments } from '@desk/domain/release-environments.ts';
import { type FileDesk, lines, withFileDesk } from '@tests/fixtures/project-file.ts';
import { describe, test } from 'vitest';

const PROJECTS_PER_BATCH = 40;
const BATCHES = [0, 1, 2, 3, 4, 5];

const WORDS = ['cart', 'checkout', 'Straße', 'żółć', '東京', '🙂', 'a  b', 'x\u2028y'];
const AWKWARD = [
  'null',
  'true',
  '~',
  '123',
  '1e3',
  '0x1F',
  '- item',
  '# comment',
  'a: b',
  'a #b',
  '{a: b}',
  '[1]',
  '*alias',
  '&anchor',
  '!tag',
  '|',
  '>',
  '%',
  '`',
  '"quoted"',
  "it's",
  '---',
  '...',
  '?',
  'trailing:',
];
const BREAKS = [' ', ' ', '\n', '\n\n', '\r\n', '\t', '\n  ', '  \n'];
const ENVIRONMENT_KEYS = ['dev', 'test', 'qa-1', 'staging', 'preview', 'production', 'null', '123', 'true'];

function seeded(seed: number) {
  let state = seed;
  const next = (): number => {
    state = (state + 0x6d2b79f5) | 0;
    let value = Math.imul(state ^ (state >>> 15), 1 | state);
    value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value;
    return ((value ^ (value >>> 14)) >>> 0) / 4_294_967_296;
  };
  const int = (min: number, max: number): number => min + Math.floor(next() * (max - min + 1));
  const pick = <T>(values: readonly T[]): T => {
    const value = values[int(0, values.length - 1)];
    if (value === undefined) throw new Error('nothing to pick from');
    return value;
  };
  const chance = (share: number): boolean => next() < share;
  const times = <T>(min: number, max: number, make: (at: number) => T): T[] =>
    Array.from({ length: int(min, max) }, (_, at) => make(at));
  const line = (): string => times(1, 4, () => (chance(0.5) ? pick(AWKWARD) : pick(WORDS))).join(' ');
  const block = (): string => times(1, 6, () => `${line()}${pick(BREAKS)}`).join('');
  return { int, pick, chance, times, line, block };
}

type Random = ReturnType<typeof seeded>;

function shuffled<T>(random: Random, values: readonly T[]): T[] {
  const rest = [...values];
  return Array.from({ length: rest.length }, () => rest.splice(random.int(0, rest.length - 1), 1)).flat();
}

function settingsFor(random: Random, kind: string): Record<string, unknown> {
  const maybe = <T>(value: T): T | null => (random.chance(0.6) ? value : null);
  const host = `${random.pick(['logs', 'traces', 'shop'])}.example.com`;
  if (kind === 'http' || kind === 'otlp') {
    return random.chance(0.3) ? {} : { origins: maybe(random.times(0, 3, (at) => `https://web${at}.example.com`)) };
  }
  if (kind === 'collector') {
    return {
      environmentTag: random.pick(['production', 'eu-1', '123', 'true']),
      payload: random.pick(['redacted', 'structured']),
      ...(random.chance(0.5) ? { tracesUiUrl: maybe(`https://${host}/ui?tab=1#top`) } : {}),
    };
  }
  return {
    environmentTag: random.pick(['production', 'eu-1', 'null']),
    logsUrl: `http://${host}:9428`,
    ...(random.chance(0.5) ? { tracesUrl: maybe(`http://${host}:10428`) } : {}),
    ...(random.chance(0.5) ? { tracesUiUrl: maybe(`https://${host}/traces`) } : {}),
    ...(random.chance(0.4)
      ? {
          grafana: maybe({
            url: 'https://grafana.example.com',
            logsDatasourceUid: 'logs-1',
            tracesDatasourceUid: '42',
          }),
        }
      : {}),
  };
}

async function generate(desk: FileDesk, random: Random, at: number): Promise<string> {
  const key = `P${at}`;
  const repos = random.times(0, 4, (n) => `org${at}/${random.pick(['shop', 'web.app', 'api_x', 'ci-tools'])}-${n}`);
  const created = await createProject(
    desk.deps,
    {
      key,
      name: `${random.line().slice(0, 40)} ${at}`,
      description: random.chance(0.3) ? null : random.block(),
      isDefault: random.chance(0.05),
      privacy: random.pick(['off', 'standard', 'healthcare-de']),
      repos: repos.map((repo) => ({ repo, issues: random.pick(['all', 'labelled', 'off'] as const) })),
      issueLabels: random.times(
        0,
        4,
        (n) => `${random.pick(['Kiosk', 'back office', 'null', 'true', '- later', 'a: b', '# x', '[1]'])} ${at}-${n}`,
      ),
      areaLabels: random.times(0, 5, () => random.pick(['cart', 'checkout', 'search', 'null', 'true', 'login-1'])),
      workRules: random.chance(0.3) ? null : random.block(),
      agentEnabled: random.chance(0.7),
      agentDailyUsdCap: random.chance(0.5) ? null : random.pick([0, 0.000001, 1, 2.5, 19.99, 1000]),
    },
    desk.actor,
  );
  if (created.status !== 'created') throw new Error(`${key}: ${JSON.stringify(created)}`);

  const keys = shuffled(random, ENVIRONMENT_KEYS).slice(0, random.int(0, 4));
  const closing = keys.length === 0 || random.chance(0.2) ? -1 : random.int(0, keys.length - 1);
  const mayEnable = closing >= 0 && repos.length > 0 && random.chance(0.6);
  const environments = keys.map((environmentKey, position) => {
    const enabled = mayEnable && (position === closing || random.chance(0.5));
    const url = enabled || random.chance(0.5) ? `https://${environmentKey}.example.com/version?at=${at}` : null;
    return {
      key: environmentKey,
      name: random.line().slice(0, 60),
      versionUrl: url,
      versionField: random.pick(['appVersion', 'version', 'build.commit', 'null']),
      repo: repos.length > 0 && (enabled || random.chance(0.7)) ? random.pick(repos) : '',
      isClosing: position === closing,
      statusKey: position === closing ? null : random.pick([null, 'ready-on-dev', 'ready-on-staging']),
      graceMs: random.pick([0, 1, 1_000, 90_000, 100_001, random.int(0, 86_400_000)]),
      pollIntervalMs: random.pick([60_000, 90_000, 100_001, 300_000, random.int(60_000, 86_400_000)]),
      enabled,
    };
  });
  if (environments.length > 0) {
    const replaced = await replaceReleaseEnvironments(desk.deps, {
      project: key,
      revision: created.project.revision,
      environments,
      actor: desk.admin,
      closeTickets: false,
    });
    if (replaced.status !== 'ok') throw new Error(`${key}: ${JSON.stringify(replaced)}`);
  }

  const sources = random.times(0, 3, (n) => `s${at}-${random.pick(['web', 'backend', 'null'])}-${n}`);
  for (const sourceKey of sources) {
    const kind = random.pick(['http', 'otlp', 'collector', 'victoria']);
    const source = await createErrorSource(
      { ...desk.deps, sourceKinds: desk.auth.sourceKinds },
      {
        project: key,
        input: {
          key: sourceKey,
          displayName: random.line().slice(0, 100),
          kind,
          environment: random.pick([...keys, 'production', 'load-test', 'eu:1']),
          services: random.chance(0.5) ? [] : random.times(1, 3, (n) => `${random.pick(['api', 'web', '7'])}-${n}`),
          enabled: random.chance(0.8),
          settings: settingsFor(random, kind),
        },
        actor: desk.admin,
      },
    );
    if (source.status !== 'created') throw new Error(`${sourceKey}: ${JSON.stringify(source)}`);
  }

  const patterns = random.times(0, 4, (n) => ({
    field: random.pick(['service', 'operation', 'message', 'environment'] as const),
    pattern: `*${random.pick(['timeout', 'ResizeObserver loop', 'a: b', '# x', '[1]', 'q|r', 'null'])} ${n}*`,
  }));
  for (const { field, pattern } of patterns) {
    const rule = await createIgnoreRule(
      desk.deps,
      key,
      { field, pattern, reason: random.pick(['noise', 'known: browser', '- later', 'true', 'two\nlines']) },
      desk.actor,
    );
    if (rule.status !== 'created') throw new Error(`${key} ${pattern}: ${JSON.stringify(rule)}`);
    if (random.chance(0.3)) {
      await setIgnoreRuleEnabled(desk.deps, { projectKey: key, id: rule.rule.id, enabled: false }, desk.actor);
    }
  }
  return key;
}

async function shownInSettings(desk: FileDesk, key: string) {
  const project = await getProject(desk.deps, key);
  const listed = await listIgnoreRules(desk.deps, key);
  const environments = (await listReleaseEnvironments(desk.deps)).filter((entry) => entry.project === key);
  const sources = await listErrorSources({ ...desk.deps, sourceKinds: desk.auth.sourceKinds }, { project: key });
  return {
    project: project === null ? null : { ...project, revision: 0 },
    environments: environments.map(
      ({ id, position, lastPolledAt, lastPollError, lastVersion, lastGoodAt, runningSince, ...settings }) => settings,
    ),
    sources: sources.map(({ key: sourceKey, displayName, kind, environment, services, enabled, settings }) => ({
      sourceKey,
      displayName,
      kind,
      environment,
      services,
      enabled,
      settings,
    })),
    ignore: (listed.status === 'ok' ? listed.rules : []).map(({ field, pattern, reason, enabled }) => ({
      field,
      pattern,
      reason,
      enabled,
    })),
  };
}

describe('export then apply', () => {
  test.concurrent.for(BATCHES)(
    'batch %i: 40 generated projects change nothing where they are, and are the same on an empty desk',
    { timeout: 240_000 },
    async (batch, { expect }) => {
      await withFileDesk(async (source) => {
        await withFileDesk(async (empty) => {
          const random = seeded(1_000 + batch);
          for (let n = 0; n < PROJECTS_PER_BATCH; n += 1) {
            const at = batch * PROJECTS_PER_BATCH + n;
            const key = await generate(source, random, at);
            const text = await source.exported(key);
            const before = await getProject(source.deps, key);
            const again = await source.apply(text, { prune: true });
            expect({ key, lines: lines(again), status: again.status, kept: again.kept }).toEqual({
              key,
              lines: [],
              status: 'unchanged',
              kept: [],
            });
            expect(await getProject(source.deps, key)).toEqual(before);

            const applied = await empty.apply(text);
            expect({ key, status: applied.status, problems: applied.problems }).toEqual({
              key,
              status: 'applied',
              problems: [],
            });
            expect(await empty.exported(key)).toBe(text);
            expect(await shownInSettings(empty, key)).toEqual(await shownInSettings(source, key));
            expect((await empty.apply(text, { prune: true })).status).toBe('unchanged');
          }
          const written = await source.snapshot();
          const lastKey = `P${batch * PROJECTS_PER_BATCH + PROJECTS_PER_BATCH - 1}`;
          await source.apply(await source.exported(lastKey), { prune: true });
          expect(await source.snapshot()).toBe(written);
        });
      });
    },
  );
});
