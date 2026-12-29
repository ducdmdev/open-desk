import { parseRepoSlug, repoSlug } from '@desk/domain/repo-routing.ts';
import type { BodySearchResult, IssueBodySearch } from '@desk/domain/ticket-context.ts';
import { createIssueBodySearch, type IssueBodySearchDeps } from '@desk/github/issue-body-search.ts';
import { createGithubAppTransports, type GithubAppTransports } from '@desk/resources/github-app-transport.ts';
import { dateUtility } from '@desk/utilities/date.ts';
import { redactUtility } from '@desk/utilities/redact.ts';
import { createScope } from '@pumped-fn/lite';
import { CORPUS_TEXTS } from '@tests/fixtures/external-prose.ts';
import { createFakeGithubApi, type FakeGithubApi } from '@tests/fixtures/fake-github-api.ts';
import { type LoggedLine, recordingLog } from '@tests/fixtures/log.ts';
import { type MutableClock, mutableClock } from '@tests/fixtures/mutable-clock.ts';
import { corpusHits } from '@tests/fixtures/phi-corpus.ts';
import { Temporal } from 'temporal-polyfill';
import { describe, expect, test } from 'vitest';

const START = Temporal.Instant.from('2026-11-13T10:00:00Z');
const BASE = 'http://fake-github.test';
const PRIMARY = 'acme/shop';
const KIOSK = 'acme/kiosk';
const PORTAL = 'acme/portal';
const WORDS = 'nightly export';
const SEED_BODY = `The ${WORDS} stalls`;

type Harness = {
  fake: FakeGithubApi;
  clock: MutableClock;
  transports: GithubAppTransports;
  lines: LoggedLine[];
  search: IssueBodySearch;
  searches(): number;
};

type HarnessOptions = {
  privacyOf?: IssueBodySearchDeps['privacyOf'];
  repos?: string[];
  deadline?: () => AbortSignal;
  intercept?: (url: string, init: RequestInit, searchNumber: number) => Promise<Response> | null;
};

function listing(slugs: readonly string[]) {
  return async () => slugs.flatMap((slug) => parseRepoSlug(slug) ?? []);
}

async function harness(options: HarnessOptions = {}): Promise<Harness> {
  const scope = createScope();
  const base = await scope.resolve(dateUtility);
  const redact = await scope.resolve(redactUtility);
  await scope.dispose();
  const clock = mutableClock(base, START);
  const slugs = options.repos ?? [PRIMARY, KIOSK];
  const fake = createFakeGithubApi(clock, { repos: slugs.filter((slug) => slug !== PRIMARY) });
  let searchNumber = 0;
  const transports = createGithubAppTransports(
    { apiBaseUrl: BASE, appId: '1', privateKey: fake.privateKeyPem },
    (url, init) => {
      if (new URL(url).pathname !== '/search/issues') return fake.request(url, init);
      searchNumber += 1;
      return options.intercept?.(url, init, searchNumber) ?? fake.request(url, init);
    },
    clock,
  );
  const { log, lines } = recordingLog();
  const search = createIssueBodySearch({
    privacyOf: options.privacyOf ?? (async () => 'healthcare-de'),
    transports,
    listRepos: listing(slugs),
    clock,
    redact,
    log,
    ...(options.deadline === undefined ? {} : { deadline: options.deadline }),
  });
  return { fake, clock, transports, lines, search, searches: () => searchNumber };
}

function throttle(seconds: number): Response {
  return Response.json(
    { message: 'secondary rate limit' },
    { status: 429, headers: { 'retry-after': String(seconds) } },
  );
}

function holdSearches(count: number) {
  const slots = Array.from({ length: count }, () => ({
    arrived: Promise.withResolvers<{ url: string; init: RequestInit }>(),
    reply: Promise.withResolvers<Response>(),
  }));
  const slotOf = (call: number) => {
    const slot = slots[call - 1];
    if (slot === undefined) throw new Error(`no held search ${call}`);
    return slot;
  };
  return {
    intercept: (url: string, init: RequestInit, searchNumber: number): Promise<Response> | null => {
      const slot = slots[searchNumber - 1];
      if (slot === undefined) return null;
      slot.arrived.resolve({ url, init });
      return slot.reply.promise;
    },
    async arrived(...calls: number[]): Promise<void> {
      await Promise.all(calls.map((call) => slotOf(call).arrived.promise));
    },
    reply(call: number, response: Response): void {
      slotOf(call).reply.resolve(response);
    },
    async forward(call: number, to: Pick<FakeGithubApi, 'request'>): Promise<void> {
      const slot = slotOf(call);
      const { url, init } = await slot.arrived.promise;
      slot.reply.resolve(to.request(url, init));
    },
  };
}

function queriesOf(fake: FakeGithubApi): (string | null)[] {
  return fake.calls
    .filter((call) => call.path === '/search/issues')
    .map((call) => new URLSearchParams(call.search).get('q'));
}

describe('createIssueBodySearch', () => {
  test.concurrent('finds an issue whose body holds every word, wherever it stands', async () => {
    const { fake, search } = await harness({ repos: [PRIMARY], privacyOf: async () => 'standard' });
    const issue = fake.seedIssue({ title: 'Stalls', body: SEED_BODY });
    fake.seedIssue({ title: 'Other', body: 'The nightly backup stalls' });

    const found = await search.search({ text: 'export nightly', repos: [PRIMARY] });

    expect(found).toEqual({
      coverage: 'complete',
      hits: [{ repo: PRIMARY, number: issue.number, nodeId: `I_fake_${issue.number}` }],
    });
    expect(queriesOf(fake)).toEqual([`"export" "nightly" repo:${PRIMARY} is:issue in:body`]);
  });

  test.concurrent('keeps a quoted part as one phrase and leaves small words out', async () => {
    const { fake, search } = await harness({ repos: [PRIMARY], privacyOf: async () => 'standard' });
    const issue = fake.seedIssue({ title: 'Phrase', body: SEED_BODY });
    fake.seedIssue({ title: 'Apart', body: 'The export stalls every nightly run' });

    const found = await search.search({ text: 'the "nightly export" in stalls', repos: [PRIMARY] });

    expect(found.hits.map((hit) => hit.number)).toEqual([issue.number]);
    expect(queriesOf(fake)).toEqual([`"nightly export" "stalls" repo:${PRIMARY} is:issue in:body`]);
  });

  test.concurrent('asks for at most six words, the ones with letters first, and says partial', async () => {
    const { fake, search } = await harness({ repos: [PRIMARY], privacyOf: async () => 'standard' });

    const found = await search.search({ text: '500 alpha bravo carol delta echo golf', repos: [PRIMARY] });

    expect(found.coverage).toBe('partial');
    expect(queriesOf(fake)).toEqual([`"alpha" "bravo" "carol" "delta" "echo" "golf" repo:${PRIMARY} is:issue in:body`]);
  });

  test.concurrent('says unavailable when the GitHub App is not configured', async () => {
    const { clock, fake } = await harness();
    const { log } = recordingLog();
    const scope = createScope();
    const redact = await scope.resolve(redactUtility);
    await scope.dispose();
    const noApp = createIssueBodySearch({
      transports: null,
      listRepos: listing([PRIMARY]),
      privacyOf: async () => 'healthcare-de',
      clock,
      redact,
      log,
    });

    expect(await noApp.search({ text: WORDS, repos: [PRIMARY] })).toEqual({ coverage: 'unavailable', hits: [] });
    expect(fake.calls).toHaveLength(0);
  });

  test.concurrent.each([
    'repo:elsewhere/project',
    'label:bug nightly',
    'nightly export is:pr',
    '"nightly-export"',
    '12345',
    'a'.repeat(201),
  ])('sends nothing and says skipped for %j, which is not plain words', async (text) => {
    const { fake, search } = await harness();

    expect(await search.search({ text, repos: [PRIMARY, KIOSK] })).toEqual({ coverage: 'skipped', hits: [] });
    expect(fake.calls).toHaveLength(0);
  });

  test.concurrent.each(['Erika Mustermann', 'Diabetes mellitus Typ 2', '10115 Berlin', 'A1234"56789 stalls'])(
    'sends nothing and says skipped for %j, which the outbound text gate refuses',
    async (text) => {
      const { fake, lines, search } = await harness();

      expect(await search.search({ text, repos: [PRIMARY, KIOSK] })).toEqual({ coverage: 'skipped', hits: [] });
      expect(fake.calls).toHaveLength(0);
      expect(lines).toEqual([]);
    },
  );

  test.concurrent(
    'finds the identity of the issues whose body holds the words, in every wanted repository',
    async () => {
      const { fake, lines, search } = await harness();
      const primary = fake.seedIssue({ title: 'Export is slow', body: SEED_BODY });
      fake.seedIssue({ title: 'Unrelated', body: 'Nothing to see' });
      const kiosk = fake.repo(KIOSK).seedIssue({ title: 'Kiosk export', body: `${SEED_BODY} on the kiosk` });
      fake.repo(KIOSK).seedIssue({ title: 'Kiosk other', body: 'Nothing here either' });

      const found = await search.search({ text: '  nightly   export  ', repos: [PRIMARY, KIOSK] });

      expect(found).toEqual({
        coverage: 'complete',
        hits: [
          { repo: PRIMARY, number: primary.number, nodeId: `I_fake_${primary.number}` },
          { repo: KIOSK, number: kiosk.number, nodeId: `I_fake_acme_kiosk_${kiosk.number}` },
        ],
      });
      expect(lines).toEqual([]);
    },
  );

  test.concurrent('asks a repository only when the privacy profile of its project accepts the words', async () => {
    const { fake, search } = await harness({
      privacyOf: async (repo) => (repoSlug(repo) === KIOSK ? 'standard' : 'healthcare-de'),
    });
    fake.seedIssue({ title: 'Primary', body: 'the basket of Erika Mustermann' });
    const kiosk = fake.repo(KIOSK).seedIssue({ title: 'Kiosk', body: 'the basket of Erika Mustermann' });

    const found = await search.search({ text: 'Erika Mustermann', repos: [PRIMARY, KIOSK] });

    expect(found.coverage).toBe('partial');
    expect(found.hits.map((hit) => hit.number)).toEqual([kiosk.number]);
    expect(fake.calls.filter((call) => call.path === '/search/issues')).toHaveLength(1);
  });

  test.concurrent('keeps the issue number of each repository apart: the same number in two repositories', async () => {
    const { fake, search } = await harness();
    const primary = fake.seedIssue({ title: 'One', body: SEED_BODY });
    const kiosk = fake.repo(KIOSK).seedIssue({ title: 'Two', body: SEED_BODY });

    const found = await search.search({ text: WORDS, repos: [PRIMARY, KIOSK] });

    expect(primary.number).toBe(kiosk.number);
    expect(found.hits.map((hit) => `${hit.repo}#${hit.number}`)).toEqual([
      `${PRIMARY}#${primary.number}`,
      `${KIOSK}#${kiosk.number}`,
    ]);
  });

  test.concurrent('asks only the repositories the caller wants, whatever their case', async () => {
    const { fake, search } = await harness();
    fake.seedIssue({ title: 'Export is slow', body: SEED_BODY });
    const kiosk = fake.repo(KIOSK).seedIssue({ title: 'Kiosk export', body: SEED_BODY });

    const found = await search.search({ text: WORDS, repos: ['Acme/Kiosk', 'elsewhere/unknown'] });

    expect(found.coverage).toBe('complete');
    expect(found.hits.map((hit) => hit.number)).toEqual([kiosk.number]);
    expect(queriesOf(fake)).toEqual([`"nightly" "export" repo:${KIOSK} is:issue in:body`]);
  });

  test.concurrent('with no repository to ask it is complete and sends nothing', async () => {
    const { fake, search } = await harness();

    expect(await search.search({ text: WORDS, repos: [] })).toEqual({ coverage: 'complete', hits: [] });
    expect(await search.search({ text: WORDS, repos: ['elsewhere/unknown'] })).toEqual({
      coverage: 'complete',
      hits: [],
    });
    expect(fake.calls).toHaveLength(0);
  });

  test.concurrent(
    'asks at most four repositories, in the order of the projects, and says the rest was not searched',
    async () => {
      const repos = [PRIMARY, KIOSK, PORTAL, 'acme/legacy', 'acme/docs'];
      const { fake, search, searches } = await harness({ repos });
      for (const slug of repos) {
        (slug === PRIMARY ? fake : fake.repo(slug)).seedIssue({ title: slug, body: SEED_BODY });
      }

      const found = await search.search({ text: WORDS, repos });

      expect(searches()).toBe(4);
      expect(found.coverage).toBe('partial');
      expect(found.hits.map((hit) => hit.repo)).toEqual(repos.slice(0, 4));
    },
  );

  test.concurrent(
    'says partial when GitHub reports an incomplete page, and keeps the other repository hits',
    async () => {
      const { fake, search } = await harness();
      fake.seedIssue({ title: 'Export is slow', body: SEED_BODY });
      const kiosk = fake.repo(KIOSK).seedIssue({ title: 'Kiosk export', body: SEED_BODY });
      fake.searchIncompleteNext(1);

      const found = await search.search({ text: WORDS, repos: [PRIMARY, KIOSK] });

      expect(found.coverage).toBe('partial');
      expect(found.hits.map((hit) => `${hit.repo}#${hit.number}`)).toEqual([`${KIOSK}#${kiosk.number}`]);
    },
  );

  test.concurrent(
    'one repository that cannot be read makes the answer partial and logs only its name and status',
    async () => {
      const { fake, lines, search } = await harness({
        intercept: (_url, _init, searchNumber) =>
          searchNumber === 1
            ? Promise.resolve(Response.json({ message: 'boom Erika Mustermann' }, { status: 502 }))
            : null,
      });
      fake.seedIssue({ title: 'Export is slow', body: SEED_BODY });
      const kiosk = fake.repo(KIOSK).seedIssue({ title: 'Kiosk export', body: SEED_BODY });

      const found = await search.search({ text: WORDS, repos: [PRIMARY, KIOSK] });

      expect(found.coverage).toBe('partial');
      expect(found.hits.map((hit) => `${hit.repo}#${hit.number}`)).toEqual([`${KIOSK}#${kiosk.number}`]);
      expect(lines).toEqual([
        {
          level: 'warn',
          msg: 'desk body search could not read a repository',
          attributes: { repo: PRIMARY, code: 'http_502' },
        },
      ]);
      expect(corpusHits(JSON.stringify(lines))).toEqual([]);
    },
  );

  test.concurrent('says unavailable when no repository could be read', async () => {
    const { fake, search } = await harness({
      intercept: () => Promise.resolve(Response.json({ message: 'down' }, { status: 503 })),
    });
    fake.seedIssue({ title: 'Export is slow', body: SEED_BODY });

    expect(await search.search({ text: WORDS, repos: [PRIMARY, KIOSK] })).toEqual({
      coverage: 'unavailable',
      hits: [],
    });
  });

  test.concurrent(
    'a rate limit keeps the hits so far, and holds the next reads back until its wait is over',
    async () => {
      const { fake, clock, lines, search, searches } = await harness({
        intercept: (_url, _init, searchNumber) =>
          searchNumber === 2
            ? Promise.resolve(
                Response.json({ message: 'secondary rate limit' }, { status: 429, headers: { 'retry-after': '30' } }),
              )
            : null,
      });
      const primary = fake.seedIssue({ title: 'Export is slow', body: SEED_BODY });
      const kiosk = fake.repo(KIOSK).seedIssue({ title: 'Kiosk export', body: SEED_BODY });

      const limited = await search.search({ text: WORDS, repos: [PRIMARY, KIOSK] });
      const readsBefore = searches();
      clock.advance(29_000);
      const held = await search.search({ text: WORDS, repos: [PRIMARY, KIOSK] });
      const readsWhileHeld = searches();
      clock.advance(2_000);
      const resumed = await search.search({ text: WORDS, repos: [PRIMARY, KIOSK] });

      expect(limited).toEqual({
        coverage: 'rate_limited',
        hits: [{ repo: PRIMARY, number: primary.number, nodeId: `I_fake_${primary.number}` }],
      });
      expect(held).toEqual({ coverage: 'rate_limited', hits: [] });
      expect(readsWhileHeld).toBe(readsBefore);
      expect(resumed.coverage).toBe('complete');
      expect(resumed.hits.map((hit) => `${hit.repo}#${hit.number}`)).toEqual([
        `${PRIMARY}#${primary.number}`,
        `${KIOSK}#${kiosk.number}`,
      ]);
      expect(lines).toEqual([
        { level: 'warn', msg: 'desk body search is rate limited', attributes: { repo: KIOSK, code: 'rate_limited' } },
      ]);
    },
  );

  test.concurrent.each(['longer', 'shorter'])(
    'two searches in flight keep the longest retry window, whichever answers first (the %s one first)',
    async (answeredFirst) => {
      const held = holdSearches(2);
      const { fake, clock, search, searches } = await harness({ repos: [PRIMARY], intercept: held.intercept });
      const issue = fake.seedIssue({ title: 'Export is slow', body: SEED_BODY });
      const ask = () => search.search({ text: WORDS, repos: [PRIMARY] });

      const longer = ask();
      const shorter = ask();
      await held.arrived(1, 2);
      const limited: BodySearchResult[] = [];
      if (answeredFirst === 'longer') {
        held.reply(1, throttle(60));
        limited.push(await longer);
        held.reply(2, throttle(1));
        limited.push(await shorter);
      } else {
        held.reply(2, throttle(1));
        limited.push(await shorter);
        held.reply(1, throttle(60));
        limited.push(await longer);
      }
      const readsWhenLimited = searches();
      clock.advance(2_000);
      const afterShorterWindow = await ask();
      clock.advance(57_000);
      const justBeforeLongerWindow = await ask();
      const readsWhileHeld = searches();
      clock.advance(2_000);
      const resumed = await ask();

      expect(limited).toEqual([
        { coverage: 'rate_limited', hits: [] },
        { coverage: 'rate_limited', hits: [] },
      ]);
      expect(readsWhenLimited).toBe(2);
      expect(afterShorterWindow).toEqual({ coverage: 'rate_limited', hits: [] });
      expect(justBeforeLongerWindow).toEqual({ coverage: 'rate_limited', hits: [] });
      expect(readsWhileHeld).toBe(2);
      expect(resumed).toEqual({
        coverage: 'complete',
        hits: [{ repo: PRIMARY, number: issue.number, nodeId: `I_fake_${issue.number}` }],
      });
      expect(searches()).toBe(3);
    },
  );

  test.concurrent(
    'a search whose page was read after another search was rate limited keeps that page and asks no further repository',
    async () => {
      const held = holdSearches(2);
      const { fake, clock, search, searches } = await harness({ intercept: held.intercept });
      const primary = fake.seedIssue({ title: 'Export is slow', body: SEED_BODY });
      const kiosk = fake.repo(KIOSK).seedIssue({ title: 'Kiosk export', body: SEED_BODY });
      const ask = () => search.search({ text: WORDS, repos: [PRIMARY, KIOSK] });

      const throttled = ask();
      const reading = ask();
      await held.arrived(1, 2);
      held.reply(1, throttle(60));
      const limited = await throttled;
      await held.forward(2, fake);
      const blocked = await reading;
      const readsWhenLimited = searches();
      clock.advance(59_000);
      const whileHeld = await ask();
      const readsWhileHeld = searches();
      clock.advance(2_000);
      const resumed = await ask();

      expect(limited).toEqual({ coverage: 'rate_limited', hits: [] });
      expect(blocked).toEqual({
        coverage: 'rate_limited',
        hits: [{ repo: PRIMARY, number: primary.number, nodeId: `I_fake_${primary.number}` }],
      });
      expect(readsWhenLimited).toBe(2);
      expect(whileHeld).toEqual({ coverage: 'rate_limited', hits: [] });
      expect(readsWhileHeld).toBe(2);
      expect(resumed.coverage).toBe('complete');
      expect(resumed.hits.map((hit) => `${hit.repo}#${hit.number}`)).toEqual([
        `${PRIMARY}#${primary.number}`,
        `${KIOSK}#${kiosk.number}`,
      ]);
      expect(searches()).toBe(4);
    },
  );

  test.concurrent('a deadline that has already passed reads nothing and says unavailable', async () => {
    const { search, searches } = await harness({ deadline: () => AbortSignal.abort() });

    expect(await search.search({ text: WORDS, repos: [PRIMARY, KIOSK] })).toEqual({
      coverage: 'unavailable',
      hits: [],
    });
    expect(searches()).toBe(0);
  });

  test.concurrent('a deadline that passes while a repository is being read keeps what was read before', async () => {
    const controller = new AbortController();
    const waiting = Promise.withResolvers<void>();
    const { fake, search } = await harness({
      deadline: () => controller.signal,
      intercept: (_url, init, searchNumber) => {
        if (searchNumber !== 2) return null;
        waiting.resolve();
        return new Promise<Response>((_, reject) => {
          init.signal?.addEventListener('abort', () => reject(new Error('aborted')));
        });
      },
    });
    const primary = fake.seedIssue({ title: 'Export is slow', body: SEED_BODY });
    fake.repo(KIOSK).seedIssue({ title: 'Kiosk export', body: SEED_BODY });

    const pending = search.search({ text: WORDS, repos: [PRIMARY, KIOSK] });
    await waiting.promise;
    controller.abort();
    const found = await pending;

    expect(found).toEqual({
      coverage: 'partial',
      hits: [{ repo: PRIMARY, number: primary.number, nodeId: `I_fake_${primary.number}` }],
    });
  });

  test.concurrent(
    'returns identities and a coverage word only: no body text reaches the result or the log',
    async () => {
      const { fake, lines, search } = await harness({
        intercept: (_url, _init, searchNumber) =>
          searchNumber === 3
            ? Promise.resolve(Response.json({ message: CORPUS_TEXTS.join(' ') }, { status: 500 }))
            : null,
      });
      for (const text of CORPUS_TEXTS) {
        fake.seedIssue({ title: 'Billing', body: `${SEED_BODY}. ${text}` });
        fake.repo(KIOSK).seedIssue({ title: 'Billing kiosk', body: `${SEED_BODY}. ${text}` });
      }

      const first = await search.search({ text: WORDS, repos: [PRIMARY, KIOSK] });
      const second = await search.search({ text: WORDS, repos: [PRIMARY, KIOSK] });

      expect(first.hits.length).toBeGreaterThan(0);
      expect(second.coverage).toBe('partial');
      expect(Object.keys(first.hits[0] ?? {}).sort()).toEqual(['nodeId', 'number', 'repo']);
      expect(corpusHits(JSON.stringify({ first, second, lines }))).toEqual([]);
      expect(JSON.stringify({ first, second, lines })).not.toContain('stalls');
    },
  );
});
