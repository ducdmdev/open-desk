import { SOURCE_KINDS } from '@desk/scan/adapters/kinds.ts';
import { brokenVoice } from '@tests/fixtures/voice-rules.ts';
import type { ErrorSourceScan, ListedErrorSource, SourceKindView, SourceTokenView } from '@web/api.ts';
import {
  describeScan,
  describeSourceError,
  endingSentence,
  hasRoomForToken,
  ignoringNow,
  isPublic,
  lateSentences,
  newSourcePath,
  readWhy,
  replacesSentence,
  sourcePath,
  sourceStanding,
  sourceStory,
  sourcesPanel,
  sourceTone,
  tokenSentence,
  tokenTerms,
  unusedToken,
} from '@web/error-sources-model.ts';
import { describe, expect, test } from 'vitest';

const NOW = '2026-11-13T10:00:00Z';

const KINDS: SourceKindView[] = SOURCE_KINDS.map(({ fields, open: _open, ...kind }) => ({
  ...kind,
  offer: kind.offer ?? null,
  offerHint: kind.offerHint ?? null,
  fields: fields.map(({ choices, ...field }) => ({ ...field, choices: choices === undefined ? null : [...choices] })),
}));

function kindView(name: string): SourceKindView {
  const found = KINDS.find((candidate) => candidate.kind === name);
  if (found === undefined) throw new Error(`no kind ${name}`);
  return found;
}

const VICTORIA = kindView('victoria');
const COLLECTOR = kindView('collector');
const HTTP = kindView('http');
const OTLP = kindView('otlp');

function source(fields: Partial<ListedErrorSource> = {}): ListedErrorSource {
  return {
    key: 'shop-web',
    project: 'SHOP',
    displayName: 'Shop web',
    kind: 'http',
    environment: 'production',
    services: [],
    settings: {},
    enabled: true,
    revision: 1,
    health: 'healthy',
    lastErrorAt: '2026-11-13T09:58:00Z',
    ...fields,
  };
}

const token = (fields: Partial<SourceTokenView> = {}): SourceTokenView => ({
  id: 'token-1',
  prefix: 'dsp_Ab12',
  createdAt: '2026-11-11T10:00:00Z',
  expiresAt: null,
  lastUsedAt: '2026-11-13T09:57:00Z',
  ...fields,
});

const since = '2026-11-13T08:00:00Z';
const refused = { code: 'victoria_connection_refused', stream: 'logs', since };

type Case = [string, ListedErrorSource, SourceKindView, string, 'calm' | 'warning' | 'danger'];

const STANDING: Case[] = [
  ['last error', source(), HTTP, 'Last error 2 min ago.', 'calm'],
  ['no error yet', source({ lastErrorAt: null }), HTTP, 'It works. No error yet.', 'calm'],
  ['switched off', source({ health: 'off', problem: refused }), VICTORIA, 'Switched off. It takes no errors.', 'calm'],
  [
    'a store that fails',
    source({ health: 'failing', problem: refused }),
    VICTORIA,
    'Not read for 2 h: connection refused.',
    'danger',
  ],
  [
    'a read that failed while it still counts as healthy',
    source({ health: 'healthy', problem: refused }),
    VICTORIA,
    'Not read for 2 h: connection refused.',
    'danger',
  ],
  [
    'a store that was never read',
    source({ health: 'waiting', problem: refused, lastErrorAt: null }),
    VICTORIA,
    'Never read: connection refused.',
    'danger',
  ],
  [
    'a store that fails since it was added',
    source({ health: 'failing', problem: refused, createdAt: since, lastErrorAt: null }),
    VICTORIA,
    'Never read: connection refused.',
    'danger',
  ],
  [
    'a silent collector',
    source({ health: 'failing', problem: { code: 'collector_silent', stream: null, since } }),
    COLLECTOR,
    'Silent for 2 h.',
    'danger',
  ],
  [
    'a limit at a store',
    source({ health: 'limited' }),
    VICTORIA,
    '60 new tickets in 1 hour. New kinds of error wait.',
    'warning',
  ],
  [
    'a limit at a collector, which sends again',
    source({ health: 'limited' }),
    COLLECTOR,
    '60 new tickets in 1 hour. New kinds of error wait.',
    'warning',
  ],
  [
    'a limit at a program',
    source({ health: 'limited' }),
    HTTP,
    '60 new tickets in 1 hour. New kinds of error are refused.',
    'warning',
  ],
  [
    'reading switched off',
    source({ health: 'unknown' }),
    VICTORIA,
    'Nobody can tell. Whoever runs this desk switched reading off.',
    'warning',
  ],
  ['a new store', source({ health: 'waiting', lastErrorAt: null }), VICTORIA, 'Not read yet.', 'calm'],
  [
    'a new collector',
    source({ health: 'waiting', lastErrorAt: null }),
    COLLECTOR,
    'The collector has not reported yet.',
    'calm',
  ],
  ['a new program', source({ health: 'waiting', lastErrorAt: null }), OTLP, 'No error yet.', 'calm'],
  [
    'no token at a source nothing ever reached',
    source({ health: 'no_token', lastErrorAt: null, tokens: [] }),
    HTTP,
    'Nothing can send to it yet.',
    'warning',
  ],
  ['no token any more', source({ health: 'no_token', tokens: [] }), HTTP, 'Nothing can send to it.', 'danger'],
  [
    'a token that ended',
    source({ health: 'no_token', tokens: [token({ expiresAt: '2026-11-12T10:00:00Z' })] }),
    HTTP,
    'Nothing can send to it. Its token has ended.',
    'danger',
  ],
  [
    'a locked out collector',
    source({ health: 'no_token', tokens: [token({ prefix: 'dsk_Ab12' })] }),
    COLLECTOR,
    'Nothing can send to it. Its collector is locked out.',
    'danger',
  ],
  [
    'settings of a store that do not fit',
    source({ health: 'broken', issues: [{ path: ['settings', 'logsUrl'], code: 'needs_logs_or_traces_url' }] }),
    VICTORIA,
    'Nothing is read. Its VictoriaLogs address does not fit.',
    'danger',
  ],
  [
    'settings of a program source that do not fit',
    source({ health: 'broken', issues: [{ path: ['settings', 'origins'], code: 'not_a_web_origin' }] }),
    HTTP,
    'It takes no errors. Its Web pages that may send does not fit.',
    'danger',
  ],
  [
    'a kind the desk does not know',
    source({ health: 'broken', issues: [{ path: ['kind'], code: 'unknown_kind' }] }),
    VICTORIA,
    'Nothing is read. This desk does not know its kind.',
    'danger',
  ],
];

describe('one sentence about an error source', () => {
  test.each(STANDING)('says %s', (_name, listed, kind, text, tone) => {
    expect(sourceStanding(listed, kind, NOW)).toEqual({ text, tone });
  });

  test('keeps the tone of each state for the list of projects', () => {
    expect(
      (['healthy', 'off', 'waiting', 'unknown', 'no_token', 'failing', 'limited', 'broken'] as const).map(sourceTone),
    ).toEqual(['good', 'off', 'waiting', 'waiting', 'warning', 'problem', 'problem', 'problem']);
  });

  test('says what a source drops only when the newest report was dropped', () => {
    const ignored = { count: 12, lastAt: '2026-11-13T09:59:00Z', reason: 'ignore_rule' as const };

    expect(ignoringNow(source({ ignored }))).toEqual(ignored);
    expect(ignoringNow(source({ ignored, lastErrorAt: null }))).toEqual(ignored);
    expect(ignoringNow(source({ ignored, lastErrorAt: NOW }))).toBeNull();
    expect(ignoringNow(source({ ignored, health: 'failing' }))).toBeNull();
    expect(ignoringNow(source({ ignored, problem: refused }))).toBeNull();
    expect(ignoringNow(source())).toBeNull();
  });

  test('knows a token in a web page as public', () => {
    expect(isPublic(source({ settings: {} }))).toBe(false);
    expect(isPublic(source({ settings: { origins: [] } }))).toBe(false);
    expect(isPublic(source({ settings: { origins: ['https://shop.example.com'] } }))).toBe(true);
  });
});

const ending = token({ expiresAt: '2026-11-18T09:00:00Z' });

describe('the tokens of a source', () => {
  test('warn from 14 days before the end, and say when it has passed', () => {
    const said = (expiresAt: string) => endingSentence([token({ expiresAt })], NOW);

    expect(said('2026-11-27T11:00:00Z')).toBeNull();
    expect(said('2026-11-27T10:00:00Z')).toBe('Its token ends in 14 days.');
    expect(said('2026-11-15T09:00:00Z')).toBe('Its token ends in 2 days.');
    expect(said('2026-11-14T10:00:00Z')).toBe('Its token ends in 1 day.');
    expect(said('2026-11-14T09:00:00Z')).toBe('Its token ends in 23 h.');
    expect(said('2026-11-13T11:00:00Z')).toBe('Its token ends in 1 h.');
    expect(said('2026-11-13T10:40:00Z')).toBe('Its token ends in 40 min.');
    expect(said('2026-11-13T10:00:05Z')).toBe('Its token ends in 1 min.');
    expect(said('2026-11-13T10:00:00Z')).toBe('Its token has ended.');
    expect(endingSentence([token()], NOW)).toBeNull();
    expect(endingSentence([token(), token({ id: 'two', prefix: 'dsp_Cd34', expiresAt: NOW })], NOW)).toBe(
      'dsp_Cd34 has ended.',
    );
  });

  test('say when each was used and made, and when it ends', () => {
    expect(tokenSentence(token(), NOW)).toBe('Used 3 min ago. Made 11 Nov.');
    expect(tokenSentence(token({ lastUsedAt: null, expiresAt: '2027-03-12T12:00:00Z' }), NOW)).toBe(
      'Never used. Made 11 Nov. Ends 12 Mar 2027.',
    );
    expect(tokenSentence(ending, NOW)).toBe('Used 3 min ago. Made 11 Nov.');
    expect(lateSentences(ending, NOW)).toEqual(['It ends in 5 days.', 'Give your program a new token before then.']);
    expect(lateSentences(token({ expiresAt: NOW }), NOW)).toEqual([
      'It has ended.',
      'Errors sent with it are refused.',
    ]);
    expect(lateSentences(token(), NOW)).toBeNull();
  });

  test('leave room for 2 that work, and a new one replaces one that nobody used', () => {
    const unused = token({ id: 'fresh', prefix: 'dsp_Cd34', lastUsedAt: null });
    const ended = token({ id: 'old', lastUsedAt: null, expiresAt: '2026-11-12T10:00:00Z' });

    expect(hasRoomForToken([token(), ended], NOW)).toBe(true);
    expect(hasRoomForToken([token(), token({ id: 'two' })], NOW)).toBe(false);
    expect(hasRoomForToken([token(), unused], NOW)).toBe(true);
    expect(unusedToken([ended, token()], NOW)).toBeNull();
    expect(unusedToken([token(), unused], NOW)?.prefix).toBe('dsp_Cd34');
    expect(replacesSentence(unused)).toBe('It replaces dsp_Cd34, which nobody used, and works');
    expect(replacesSentence(null)).toBe('It works');
  });

  test('work for 30 days, 90 days, 1 year, or until revoked, and a collector never for ever', () => {
    expect(tokenTerms(true, NOW)).toEqual([
      { days: null, name: 'Until you revoke it' },
      { days: 30, name: '30 days, until 13 Dec' },
      { days: 90, name: '90 days, until 11 Feb 2027' },
      { days: 365, name: '1 year, until 13 Nov 2027' },
    ]);
    expect(tokenTerms(false, NOW).map((term) => term.days)).toEqual([30, 90, 365]);
  });
});

describe('what the panel says about the sources of a project', () => {
  const panel = (...sources: ListedErrorSource[]) => sourcesPanel(sources, KINDS, NOW);
  const failing = source({
    key: 'shop-logs',
    displayName: 'Shop logs',
    kind: 'victoria',
    health: 'failing',
    problem: refused,
  });

  test('that all work, when they do', () => {
    expect(panel(source())).toEqual({ say: '1 error source. It works.', warn: null });
    expect(panel(source(), source({ key: 'b' }))).toEqual({ say: '2 error sources. Both work.', warn: null });
    expect(panel(source(), source({ key: 'b' }), source({ key: 'c' }))).toEqual({
      say: '3 error sources. All work.',
      warn: null,
    });
  });

  test('the worst of them: how many do not work, and why the first one', () => {
    expect(panel(source(), failing)).toEqual({
      say: '2 error sources. 1 does not work.',
      warn: { about: 'source', before: '', key: 'shop-logs', name: 'Shop logs', after: ' could not be read for 2 h.' },
    });
    expect(panel(failing)).toMatchObject({ say: '1 error source. It does not work.' });
    expect(panel(failing, { ...failing, key: 'b' })).toMatchObject({ say: '2 error sources. Neither works.' });
    expect(panel(failing, { ...failing, key: 'b' }, { ...failing, key: 'c' })).toMatchObject({
      say: '3 error sources. None works.',
    });
  });

  test.each([
    [
      source({ health: 'broken', issues: [{ path: ['settings', 'origins'], code: 'not_a_web_origin' }] }),
      ' has a setting that does not fit.',
    ],
    [
      source({ health: 'failing', kind: 'collector', problem: { code: 'collector_silent', stream: null, since } }),
      ' has been silent for 2 h.',
    ],
    [source({ health: 'waiting', kind: 'victoria', problem: refused, lastErrorAt: null }), ' was never read.'],
    [source({ health: 'failing', kind: 'victoria', problem: refused, createdAt: since }), ' was never read.'],
  ])('why it does not work', (sad, after) => {
    expect(panel(sad).warn).toMatchObject({ after });
  });

  test('a limit before anything else, with what happens to new errors', () => {
    const loud = source({ health: 'limited', displayName: 'Shop web' });

    expect(panel(failing, loud)).toEqual({
      say: 'Shop web opened 60 tickets in 1 hour.',
      warn: { about: 'limit', waits: false },
    });
    expect(panel({ ...loud, kind: 'victoria' }).warn).toEqual({ about: 'limit', waits: true });
  });

  test('nothing that reads like good news while it is not known', () => {
    expect(panel(source(), source({ key: 'b', kind: 'victoria', health: 'unknown' }))).toEqual({
      say: '2 error sources. 1 is not read now.',
      warn: { about: 'reading' },
    });
    expect(panel(source({ health: 'no_token', tokens: [] }))).toMatchObject({
      say: '1 error source. It has no token.',
    });
    expect(
      panel(source(), source({ key: 'b', health: 'no_token', tokens: [token({ expiresAt: NOW })] })),
    ).toMatchObject({ say: '2 error sources. 1 has no working token.' });
    expect(panel(source(), source({ key: 'b', health: 'waiting' }), source({ key: 'c', health: 'waiting' }))).toEqual({
      say: '3 error sources. 2 wait for the first error.',
      warn: null,
    });
    expect(panel(source({ health: 'off' }), source({ key: 'b' }))).toMatchObject({
      say: '2 error sources. 1 is off.',
    });
  });

  test('which token ends soon', () => {
    const soon = source({ tokens: [ending] });

    expect(panel(soon).warn).toEqual({
      about: 'source',
      before: 'The token of ',
      key: 'shop-web',
      name: 'Shop web',
      after: ' ends in 5 days.',
    });
    expect(panel(source({ tokens: [token(), ending] })).warn).toMatchObject({ before: 'A token of ' });
    expect(panel({ ...soon, health: 'off' }).warn).toBeNull();
  });
});

describe('what the panel says about one source', () => {
  const story = (listed: ListedErrorSource, kind: SourceKindView, reading = false) =>
    sourceStory(listed, kind, NOW, reading);

  test('its state, one more fact, and what ends soon', () => {
    expect(story(source({ tokens: [ending] }), HTTP)).toEqual({
      say: 'Shop web works.',
      sub: 'Last error 2 min ago.',
      dropped: null,
      limit: false,
      ending: 'Its token ends in 5 days.',
    });
    expect(story(source({ health: 'off' }), HTTP)).toMatchObject({
      say: 'Shop web is off.',
      sub: 'It takes no errors.',
    });
    expect(story(source({ health: 'waiting', lastErrorAt: null }), HTTP)).toMatchObject({
      say: 'Waiting for the first error.',
      sub: 'Its ticket appears here.',
    });
    expect(story(source({ health: 'waiting', lastErrorAt: null }), COLLECTOR)).toMatchObject({
      say: 'Waiting for the collector.',
      sub: 'It reports as soon as it runs.',
    });
    expect(story(source({ health: 'waiting', lastErrorAt: null }), VICTORIA)).toMatchObject({
      say: 'It was not read yet.',
      sub: null,
    });
    expect(story(source({ health: 'waiting', lastErrorAt: null }), VICTORIA, true)).toMatchObject({
      say: 'The desk reads it now.',
    });
  });

  test('why it fails', () => {
    expect(story(source({ health: 'failing', problem: refused }), VICTORIA)).toMatchObject({
      say: 'Shop web could not be read for 2 h.',
      sub: 'Connection refused.',
    });
    expect(story(source({ health: 'failing', problem: refused, createdAt: since }), VICTORIA)).toMatchObject({
      say: 'Shop web was never read.',
    });
    expect(
      story(source({ health: 'failing', problem: { code: 'collector_silent', stream: null, since } }), COLLECTOR),
    ).toMatchObject({ say: 'Shop web has been silent for 2 h.', sub: 'The log of the collector says why.' });
    expect(
      story(
        source({ health: 'broken', issues: [{ path: ['settings', 'logsUrl'], code: 'needs_logs_or_traces_url' }] }),
        VICTORIA,
      ),
    ).toMatchObject({ say: 'Nothing is read from Shop web.', sub: 'Its VictoriaLogs address does not fit.' });
    expect(story(source({ health: 'limited' }), HTTP)).toMatchObject({
      say: 'Shop web opened 60 tickets in 1 hour.',
      sub: 'New kinds of error are refused.',
      limit: true,
    });
    expect(story(source({ health: 'unknown' }), VICTORIA)).toMatchObject({
      say: 'Nobody can tell whether Shop web works.',
      sub: 'This desk reads no stores now.',
    });
    expect(story(source({ health: 'no_token', lastErrorAt: null, tokens: [] }), HTTP)).toMatchObject({
      say: 'Nothing can send to Shop web yet.',
      sub: 'It has no token.',
    });
  });
});

const READ: ErrorSourceScan['sources'][number] = {
  source: 'logs',
  status: 'ok',
  read: 0,
  accepted: 0,
  ignored: 0,
  rejected: 0,
  failed: 0,
  truncated: false,
  error: null,
};

describe('why a read failed', () => {
  test('is a few words in a row, and a sentence under the address', () => {
    expect(readWhy('victoria_connection_refused')).toEqual({
      words: 'connection refused',
      sentence: 'Nothing accepts connections at this address.',
    });
    expect(readWhy('victoria_name_not_found').sentence).toBe('Check the host name in the address.');
    expect(readWhy('outbox_table_missing')).toEqual({
      words: 'outbox table missing',
      sentence: 'Outbox table missing.',
    });
    expect(readWhy('sink_failed').words).toBe('storing failed');
  });

  test('keeps the voice of the desk, for every reason the reads give', () => {
    const codes = [
      'connection_refused',
      'name_not_found',
      'certificate_invalid',
      'network_error',
      'scan_timeout',
      'timeout',
      'invalid_response',
      'http_error_401',
      'http_error_403',
      'http_error_404',
      'http_error_502',
      'traces_window_saturated',
      'read_stale',
      'scan_exception',
      'error_source_not_found',
      'sink_failed',
    ];
    const said = codes.flatMap((code) => {
      const why = readWhy(`victoria_${code}`);
      return [why.words, why.sentence];
    });

    expect(said.flatMap(brokenVoice)).toEqual([]);
  });
});

describe('what "Read now" answers', () => {
  test('says for each store what it read, or why it failed', () => {
    expect(describeScan({ sources: [{ ...READ, read: 14, accepted: 12, ignored: 2 }] })).toEqual({
      failed: false,
      lines: ['Logs: 14 errors read. 2 dropped by a rule.'],
    });
    expect(
      describeScan({
        sources: [READ, { ...READ, source: 'traces', status: 'error', error: 'victoria_connection_refused' }],
      }),
    ).toEqual({ failed: true, lines: ['Logs: nothing new.', 'Traces: connection refused.'] });
    expect(
      describeScan({ sources: [{ ...READ, read: 1, rejected: 1, failed: 1, truncated: true, limited: true }] }),
    ).toEqual({
      failed: true,
      lines: ['Logs: 1 error read. 1 refused. 1 not stored. There is more to read. New kinds of error wait.'],
    });
    expect(describeScan({ sources: [] })).toEqual({ failed: true, lines: ['Nothing was read. It has no store.'] });
  });
});

describe('what the desk refuses to do with a source', () => {
  const failed = (code: string, detail?: Record<string, unknown>) =>
    describeSourceError({ kind: 'request_failed', status: 409, code, ...(detail === undefined ? {} : { detail }) });

  test('is said in a sentence', () => {
    expect(
      describeSourceError({
        kind: 'request_failed',
        status: 409,
        code: 'error_source_key_taken',
        detail: { reason: 'retired' },
      }),
    ).toBe('This key was used before. It is never free again.');
    expect(failed('error_source_key_taken')).toBe(
      'This key is already used by an error source. A key is unique in the whole desk.',
    );
    expect(failed('too_many_source_tokens')).toBe('It has 2 tokens. Revoke a token to make another.');
    expect(failed('invalid_request', { fields: ['displayName'] })).toBe('The desk refused this change.');
    expect(describeSourceError({ kind: 'request_failed', status: 500, code: 'internal_error' })).toBe(
      'The desk made a mistake. Try again.',
    );
    expect(describeSourceError({ kind: 'network' })).toBe('The desk does not answer.');
  });
});

describe('the addresses of the page', () => {
  test('name the source and the kind to add', () => {
    expect(sourcePath('SHOP', 'shop-web')).toBe('/settings/projects/SHOP/sources?source=shop-web');
    expect(newSourcePath('SHOP')).toBe('/settings/projects/SHOP/sources?add');
    expect(newSourcePath('SHOP', 'victoria')).toBe('/settings/projects/SHOP/sources?add=victoria');
  });
});

describe('the words of the page', () => {
  test('keep the voice of the desk', () => {
    const sentences = [
      ...STANDING.map(([, listed, kind]) => sourceStanding(listed, kind, NOW).text),
      ...[
        'error_source_key_taken',
        'error_source_not_found',
        'project_not_found',
        'error_source_disabled',
        'error_source_broken',
        'not_supported',
        'scan_in_progress',
        'scan_not_configured',
        'too_many_source_tokens',
        'token_not_found',
        'error_source_changed',
        'collector_unavailable',
      ].map((code) => describeSourceError({ kind: 'request_failed', status: 409, code })),
    ];

    expect(sentences.flatMap(brokenVoice)).toEqual([]);
  });
});
