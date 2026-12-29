import { brokenVoice as broken } from '@tests/fixtures/voice-rules.ts';
import { textsOfSource, type Written, webTexts } from '@tests/fixtures/web-texts.ts';
import * as say from '@web/say.ts';
import { beforeAll, describe, expect, test } from 'vitest';

const at = (year: number, month: number, date: number, hour = 12, minute = 0, second = 0) =>
  new Date(year, month - 1, date, hour, minute, second).toISOString();

const NOW = at(2026, 12, 25, 15, 0);
const minutesAgo = (minutes: number) => at(2026, 12, 25, 15, -minutes);

const SAMPLES: Record<string, () => string[]> = {
  number: () => [say.number(0), say.number(7), say.number(1204)],
  count: () => [
    say.count(0, 'error'),
    say.count(1, 'ticket'),
    say.count(3, 'ticket'),
    say.count(1204, 'reply', 'replies'),
  ],
  partOf: () =>
    [
      [1, 1],
      [1, 3],
      [2, 3],
      [2, 2],
      [3, 3],
    ].map(([part = 0, total = 0]) =>
      say.partOf(part, total, { one: 'is off', many: 'are off', both: 'Both are off', all: 'All are off' }),
    ),
  list: () => [say.list([]), say.list(['Bob']), say.list(['Bob', 'Dana']), say.list(['Bob', 'Dana', 'Emil'])],
  versionSaid: () => [say.versionSaid('2.14.1'), say.versionSaid('4f9c2a7d1e8b3c6f5a0d9e2b7c4a1f8e6d3b5c9a')],
  glue: () => [say.glue('Slow query over 5 s'), say.glue('Timed out after 2000 ms'), say.glue('1 sum of 2 h')],
  firstName: () => [say.firstName('Bob Miller'), say.firstName('dana')],
  besideTryAgain: () => [
    say.besideTryAgain('The desk made a mistake. Try again.'),
    say.besideTryAgain('The file store did not answer. Try again in a moment.'),
  ],
  actor: () => [
    say.actor('Bob Miller', 'mcp'),
    say.actor('Bob Miller', 'ui'),
    say.actor('Dana Fischer', null),
    say.actor('emil', undefined),
  ],
  askAdmins: () => [
    say.askAdmins([]),
    say.askAdmins(['Farah Khan']),
    say.askAdmins(['Alice Novak', 'Farah Khan']),
    say.askAdmins(['Alice', 'Farah', 'Emil', 'Dana']),
  ],
  ago: () => [0, 5, 60, 180, 35 * 60, 36 * 60, 72 * 60].map((minutes) => say.ago(minutesAgo(minutes), NOW)),
  lasts: () => [0, 20, 5 * 60, 72 * 60].map((minutes) => say.lasts(minutesAgo(minutes), NOW)),
  clock: () => [say.clock(at(2026, 12, 25, 14, 10))],
  day: () => [say.day(at(2026, 12, 12), NOW), say.day(at(2025, 12, 24), NOW)],
  exact: () => [say.exact(at(2026, 12, 12, 14, 10), NOW)],
  moment: () => [
    say.moment(at(2026, 12, 25, 14, 10), NOW),
    say.moment(at(2026, 12, 24, 23, 59), NOW),
    say.moment(at(2026, 12, 22), NOW),
    say.moment(at(2026, 12, 18), NOW),
  ],
  since: () => [say.since(at(2026, 12, 24), NOW), say.since(at(2026, 12, 12), NOW)],
  daysUntil: () =>
    [at(2026, 12, 25, 23, 59), at(2026, 12, 26, 0, 1), at(2027, 1, 1)].map((moment) =>
      String(say.daysUntil(moment, NOW)),
    ),
  until: () =>
    [at(2026, 12, 24), at(2026, 12, 25, 23, 59), at(2026, 12, 26, 0, 1), at(2027, 1, 1)].map((moment) =>
      say.until(moment, NOW),
    ),
};

describe('the voice of the desk', () => {
  test('every sentence function of say.ts has samples here', () => {
    const functions = Object.entries(say)
      .filter(([, value]) => typeof value === 'function')
      .map(([name]) => name);

    expect(functions.sort()).toEqual(Object.keys(SAMPLES).sort());
  });

  test('every sample is short, writes numbers as digits, has no dash and no exclamation mark', () => {
    const samples = Object.values(SAMPLES).flatMap((sample) => sample());

    expect(samples.length).toBeGreaterThan(25);
    expect(samples.flatMap(broken)).toEqual([]);
  });

  test('the check finds a sentence that breaks a rule', () => {
    const wrong = [
      'Three tickets are yours.',
      'This sentence has far more words than the desk ever allows.',
      'Fixed \u2014 ready to merge.',
      'Fixed - ready to merge.',
      'Saved!',
      '3 tickets are undefined.',
    ];

    expect(wrong.map((text) => broken(text).length)).toEqual(wrong.map(() => 1));
    expect(broken('1 ticket is yours. 2 are unassigned.')).toEqual([]);
  });
});

describe('the general words', () => {
  test('name a whole commit by its first 7 characters, and every other version whole', () => {
    expect(SAMPLES.versionSaid?.()).toEqual(['2.14.1', '4f9c2a7']);
    expect(say.versionSaid('4F9C2A7D1E8B3C6F5A0D9E2B7C4A1F8E6D3B5C9A')).toBe('4F9C2A7');
    expect(say.versionSaid('4f9c2a7d1e8b3c6f5a0d9e2b7c4a1f8e6d3b5c9a0')).toBe(
      '4f9c2a7d1e8b3c6f5a0d9e2b7c4a1f8e6d3b5c9a0',
    );
  });

  test('write numbers, counts and lists as people say them', () => {
    expect(SAMPLES.number?.()).toEqual(['0', '7', '1,204']);
    expect(SAMPLES.count?.()).toEqual(['0 errors', '1 ticket', '3 tickets', '1,204 replies']);
    expect(SAMPLES.list?.()).toEqual(['', 'Bob', 'Bob and Dana', 'Bob, Dana and Emil']);
    expect(SAMPLES.partOf?.()).toEqual(['It is off.', '1 is off.', '2 are off.', 'Both are off.', 'All are off.']);
  });

  test('keep a number and its unit on one line', () => {
    expect(SAMPLES.glue?.()).toEqual(['Slow query over 5\u00a0s', 'Timed out after 2000\u00a0ms', '1 sum of 2\u00a0h']);
  });

  test('name who did something, and an AI client as the person who has it', () => {
    expect(SAMPLES.actor?.()).toEqual(["Bob's AI", 'Bob Miller', 'Dana Fischer', 'emil']);
    expect(SAMPLES.askAdmins?.()).toEqual(['', 'Ask Farah.', 'Ask Alice or Farah.', 'Ask an admin, such as Alice.']);
  });

  test('write lengths of time in the largest unit that still says something', () => {
    expect(SAMPLES.ago?.()).toEqual(['just now', '5 min ago', '1 h ago', '3 h ago', '35 h ago', '2 d ago', '3 d ago']);
    expect(SAMPLES.lasts?.()).toEqual(['1 min', '20 min', '5 h', '3 d']);
  });

  test('write a moment as near to now as it is', () => {
    expect(SAMPLES.clock?.()).toEqual(['14:10']);
    expect(SAMPLES.day?.()).toEqual(['12 Dec', '24 Dec 2025']);
    expect(SAMPLES.exact?.()).toEqual(['12 Dec 14:10']);
    expect(SAMPLES.moment?.()).toEqual(['14:10', 'yesterday', 'Tuesday', '18 Dec']);
    expect(SAMPLES.since?.()).toEqual(['since yesterday', 'since 12 Dec']);
  });

  test('count the days that are left by the calendar, not by 24 hours', () => {
    expect(SAMPLES.daysUntil?.()).toEqual(['0', '1', '7']);
    expect(SAMPLES.until?.()).toEqual(['today', 'today', 'tomorrow', 'in 7 days']);
  });
});

const NOT_THE_DESK_SPEAKING: Readonly<Record<string, string>> = {
  'api.ts': 'the client of the API, with a warning for the console',
  'client-lines.ts': 'lines to copy into a terminal or a file',
  'source-lines-model.ts': 'code to paste into a program',
  'theme/mark.ts': 'the picture of the favicon',
  'theme/preview-document.ts': 'the stylesheet of a file preview',
  'routes/gallery.tsx': 'the parts at /ui, in development only',
};

const WRITTEN_FOR_AN_AI_CLIENT = 'prompt-model.ts';

const NEVER_SHOWN: ReadonlySet<string> = new Set([
  'python javascript node java go php curl http opentelemetry otlp victorialogs victoriatraces collector token',
  "default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'",
  'MCP client',
]);

const KEPT_AS_WRITTEN: Readonly<Record<string, string>> = {
  'One file for a whole team': 'docs/mcp.md quotes it; the documents task changes both',
  'Muted. Once closed, it stays closed.': 'T39, the next step of a muted ticket',
  'one more pull request': 'T41, the fold of the story',
  'One more pull request': 'T41, the fold of the story',
  'One more fix was merged': 'T41, a second fix',
  'One more fix of yours was merged': 'T41, a second fix',
  'One more fix of {} was merged': 'T41, a second fix',
};

const PRONOUN_ONE = /\b(this|that|another|other|which|each|the|new|older|finished|have|choose|add|connect) one\b/gi;

const ONE_WORD: readonly (readonly [RegExp, string])[] = [
  [/\bRetry\b/, 'Try again'],
  [/\bnotifications?\b/i, 'notice'],
  [/(?<!\bAI[ \u00a0])\bagents?\b/i, 'AI agent'],
  [/(?<!\bAI[ \u00a0])\bclients?\b/i, 'AI client'],
  [/\bsession has ended\b/i, 'You are signed out.'],
  [/\bemail\b/i, 'e-mail'],
  [/(?<!\bMCP )\bservers?\b/i, 'desk'],
  [/\b(release[- ]tracked|lifecycle|canonical|triage|bulk|ingest)\b/i, 'a word of the code'],
  [/\bassignees?\b/i, 'who has it'],
  [/\bsomeone\b/i, 'somebody'],
  [/\bno longer (exists|there)\b/i, 'is gone'],
  [/\breject(s|ed)?\b/i, 'refused'],
  [/\bunknown version\b/i, 'Version unknown'],
];

function isClassList(text: string): boolean {
  const tokens = text.trim().split(/\s+/);
  const classes = tokens.every((token) => /^!?-?[a-z0-9[\]\-:/_.%&>*()=,'#!@{}|~^+]+$/.test(token));
  return classes && tokens.some((token) => /[-:[]/.test(token));
}

function isCode(text: string): boolean {
  return NEVER_SHOWN.has(text) || isClassList(text) || /\[(role|data-|aria-|contenteditable)|^<[!a-z]/.test(text);
}

const isSentence = (text: string): boolean => /\p{L}\S*\s+\S*\p{L}|\{\}\s+\S*\p{L}|\p{L}\S*\s+\{\}/u.test(text);

function voiceOf({ file, text }: Written): string[] {
  const found = broken(text.replaceAll('{}', 'X').replace(PRONOUN_ONE, '$1 X'));
  const kept = file === WRITTEN_FOR_AN_AI_CLIENT ? found.filter((entry) => !entry.startsWith('more than')) : found;
  return kept.map((entry) => `${file}: ${entry}`);
}

function namedTwiceOf({ file, text }: Written): string[] {
  if (!isSentence(text) && !/^\p{Lu}/u.test(text)) return [];
  return ONE_WORD.filter(([word]) => word.test(text)).map(([, instead]) => `${file}: say ${instead}: ${text}`);
}

describe('every text written in the web', () => {
  let written: Written[] = [];
  let spoken: Written[] = [];

  beforeAll(async () => {
    written = await webTexts();
    spoken = written.filter(({ file, text }) => NOT_THE_DESK_SPEAKING[file] === undefined && !isCode(text));
  }, 60_000);

  test('keeps the voice, in every model, component and page', () => {
    const sentences = spoken.filter(({ text }) => isSentence(text) && KEPT_AS_WRITTEN[text] === undefined);

    expect(sentences.length).toBeGreaterThan(700);
    expect(sentences.flatMap(voiceOf)).toEqual([]);
  });

  test('names one thing with one word', () => {
    expect(spoken.flatMap(namedTwiceOf)).toEqual([]);
  });

  test('keeps only exceptions that are still written', () => {
    const texts = new Set(written.map(({ text }) => text));

    expect([...Object.keys(KEPT_AS_WRITTEN), ...NEVER_SHOWN].filter((text) => !texts.has(text))).toEqual([]);
    const files = new Set(written.map(({ file }) => file));
    expect(Object.keys(NOT_THE_DESK_SPEAKING).filter((file) => !files.has(file))).toEqual([]);
  });

  test('is read from the source, also where elements break a sentence', async ({ expect }) => {
    const source = 'export const a = <p title="Retry now">Three of them <b>{a}</b> are yours. <i /></p>;';
    const texts = (await textsOfSource(source, 'sample.tsx')).map((text) => ({ file: 'sample.tsx', text }));

    expect(texts.map(({ text }) => text)).toContain('Three of them {} are yours.');
    expect(texts.flatMap(voiceOf)).toContain('sample.tsx: a number written as a word: Three of them X are yours.');
    expect(texts.flatMap(namedTwiceOf)).toEqual(['sample.tsx: say Try again: Retry now']);
  });
});
