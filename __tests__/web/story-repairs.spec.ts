import { brokenVoice } from '@tests/fixtures/voice-rules.ts';
import type { HistoryEntry } from '@web/api.ts';
import type { Beat } from '@web/story-beat.ts';
import { storyOf } from '@web/story-model.ts';
import { describe, expect, test } from 'vitest';
import {
  comment,
  entry,
  environment,
  errorTicket,
  file,
  filedTicket,
  hoursAgo,
  input,
  lifecycle,
  statusOf,
} from './story-world.ts';

const beatsOf = (over: Parameters<typeof input>[0] = {}) => storyOf(input(over));

const told = (beat: Beat) => (beat.moved === null ? beat.title : `${beat.title} → ${beat.moved.name}`);

const linesOf = (over: Parameters<typeof input>[0] = {}) => beatsOf(over).map(told);

const titled = (beats: Beat[], title: string) => beats.find((beat) => beat.title === title);

const sighting = (
  environmentKey: string,
  version: string,
  ago: number,
  place?: { name: string; project: string | null; closing: boolean },
): HistoryEntry => ({
  ...entry('environment_state', {
    by: 'desk',
    to: { environment: environmentKey, version },
    createdAt: hoursAgo(ago),
  }),
  ...(place === undefined ? {} : { place }),
});

const closed = statusOf('closed');

describe('a ticket that moved to another project', () => {
  const moved = errorTicket({ project: { key: 'KIOSK', name: 'Store kiosk' } });
  const kiosk = lifecycle({ environments: [environment('production', { name: 'Stores' })] });

  test('keeps what was seen on the environments of the project it had, by their names', () => {
    const history = [
      sighting('dev', '2.15.0-rc.2', 30, { name: 'Dev', project: 'Online shop', closing: false }),
      sighting('dev', '2.15.0-rc.2', 30, { name: 'Dev', project: 'Online shop', closing: false }),
      sighting('production', '2.15.0', 20, { name: 'Production', project: 'Online shop', closing: true }),
    ];

    expect(linesOf({ ticket: moved, lifecycle: kiosk, history })).toEqual([
      'First error',
      'Fix on Dev, with 2.15.0-rc.2, in Online shop',
      'Fix live in Production, with 2.15.0, in Online shop',
    ]);
  });

  test('keeps a line of an environment its project removed, without the project', () => {
    const history = [sighting('qa', '3.1.0', 30, { name: 'QA', project: null, closing: false })];

    expect(linesOf({ history, lifecycle: lifecycle() })).toEqual(['First error', 'Fix on QA, with 3.1.0']);
  });

  test('tells only once that it closed, by the move that closed it', () => {
    const ticket = errorTicket({ status: closed, closedAt: hoursAgo(10) });
    const history = [entry('status', { by: 'desk', from: 'fix-merged', to: 'closed', createdAt: hoursAgo(1) })];

    expect(linesOf({ ticket, history })).toEqual(['First error', 'The desk moved it to Closed']);
    expect(linesOf({ ticket })).toEqual(['First error', 'Closed']);
  });
});

describe('a ticket whose environments are switched off', () => {
  test('keeps the release lines of what happened on them', () => {
    const off = lifecycle({
      environments: [
        environment('production', {
          enabled: false,
          fixed: { version: '2.15.0', deployedAt: hoursAgo(5), prNumber: null },
        }),
      ],
    });

    expect(linesOf({ lifecycle: off })).toEqual(['First error', 'Fix live in Production, with 2.15.0']);
  });
});

describe('a ticket that nothing follows any more', () => {
  const at = hoursAgo(2);
  const close = (by: 'alice' | 'desk', how: 'override' | 'rule') => [
    entry('status', { by, from: 'fix-merged', to: 'closed', forced: true, createdAt: at }),
    entry('release_tracking_close', {
      by,
      from: 'fix-merged',
      to: { status: 'closed', by: how, rulePosition: how === 'rule' ? 1 : null },
      createdAt: at,
    }),
  ];
  const ticket = (body: string, by: 'alice' | 'desk' = 'desk') =>
    errorTicket({ status: closed, closedAt: at, comments: [comment('why', { by, body, createdAt: at })] });
  const never = entry('releaseTracking', { by: 'alice', from: 'auto', to: 'untracked', createdAt: at });

  test('says each fact once, in the words of the desk', () => {
    const body = 'Nothing follows its release any more: Alice Novak turned it off. Closed.';
    const beats = beatsOf({ ticket: ticket(body), history: [never, ...close('alice', 'override')] });

    expect(beats.map(told)).toEqual(['First error', 'The desk']);
  });

  test('keeps the change that made a rule take it', () => {
    const body = 'Nothing follows its release any more: screens ship with the next release. Closed.';
    const labelled = entry('labels', { by: 'alice', from: [], to: ['docs'], createdAt: at });

    expect(linesOf({ ticket: ticket(body), history: [labelled, ...close('alice', 'rule')] })).toEqual([
      'First error',
      'You added the label docs',
      'The desk',
    ]);
  });

  test.each([
    'Not release-tracked (override by alice): moved to Closed.',
    'Not release-tracked (rule 1: label docs): moved to Closed.',
  ])('shows the old sentence "%s" as the desk’s, without Edit', (body) => {
    const beats = beatsOf({ ticket: ticket(body, 'alice'), history: [never, ...close('alice', 'override')] });
    const said = titled(beats, 'The desk');

    expect(beats.map(told)).toEqual(['First error', 'The desk']);
    expect(said?.parts).toMatchObject([{ kind: 'speech', editable: false }]);
    expect(said?.writer).toBe('desk');
  });

  test('leaves a comment of a person that only sounds like it', () => {
    const body = 'Not release-tracked (override by alice): moved to Closed. Is that right?';

    expect(linesOf({ ticket: ticket(body, 'alice') })).toContain('You');
  });
});

describe('files', () => {
  const png = { id: 'f-9', contentType: 'image/png', sizeBytes: 2048 };

  test('name the file that was added', () => {
    expect(linesOf({ files: [file('f-1')] })).toEqual(['First error', 'Dana added basket-old-price.png']);
  });

  test('that were removed say what they were, as the desk forgets their names', () => {
    const history = [
      entry('attachment_added', { by: 'dana', to: png, createdAt: hoursAgo(3) }),
      entry('attachment_removed', { by: 'alice', from: png, createdAt: hoursAgo(1) }),
      entry('attachment_added', {
        by: 'jonas',
        to: { id: 'f-8', contentType: 'text/html', sizeBytes: 3 },
        createdAt: hoursAgo(0.5),
      }),
    ];

    expect(linesOf({ history })).toEqual([
      'First error',
      'Dana added a PNG image',
      'You removed a PNG image',
      'Jonas added an HTML document',
    ]);
  });
});

describe('the AI guess', () => {
  const finished = hoursAgo(230);
  const analysed = errorTicket({
    analysis: { model: 'model-a', finishedAt: finished, confidenceReason: 'The same frame each time.' },
    triageModel: 'model-a',
    suspectedRootCause: 'The basket is read before it is loaded.',
    suggestedFix: 'Load the basket again.',
    summary: 'Guests cannot pay.',
    confidence: 'high',
  });
  const noted = (body: string) => ({
    ...analysed,
    comments: [comment('c-agent', { by: 'agent', body, createdAt: finished })],
  });
  const noteOf = (body: string) => {
    const [, guess] = beatsOf({ ticket: noted(body) });
    const part = guess?.parts[0];
    return part?.kind === 'guess' ? part.guess.note : 'no guess';
  };

  test('shows of its comment only what the guess does not already show', () => {
    const body = [
      'Triage agent run (model model-a).',
      '',
      'Severity S1: Guests cannot pay at all.',
      'Confidence high: The same frame each time.',
      'Likely cause: The basket is read before it is loaded.',
      '',
      'Usage: 900 input, 100 output tokens; cost $0.001000; 2.0 s.',
    ].join('\n');

    expect(noteOf(body)).toBe(
      'Severity S1: Guests cannot pay at all.\n\nUsage: 900 input, 100 output tokens; cost $0.001000; 2.0 s.',
    );
    expect(noteOf('Likely cause: The basket is read before it is loaded.\n\nA guess, not a finding.')).toBeNull();
    expect(noteOf(body.replace('Triage agent run', 'AI agent run'))).toBe(noteOf(body));
  });

  test('says that the agent renamed the ticket, in its details', () => {
    const history = [
      entry('title', { by: 'agent', from: 'POST /checkout: TypeError', to: 'Basket total', createdAt: finished }),
    ];
    const [, guess] = beatsOf({ ticket: analysed, history });

    expect(guess?.details).toEqual(['The AI agent renamed the ticket.', 'Before: POST /checkout: TypeError']);
  });
});

describe('a run of the AI agent without a guess', () => {
  const run = (end: string, code: string, ago = 1) => ({
    running: false,
    cannotStart: null,
    lastProblem: null,
    lastRun: { end, code, at: hoursAgo(ago) },
  });
  const line = (end: string, admin = false) =>
    beatsOf({
      ticket: errorTicket({ analysisControl: run(end, 'the_code') as never }),
      me: { id: 'u-alice', seesGithub: true, admin },
    }).at(-1);

  test.each([
    ['daily_cap', "The AI agent skipped it. The day's limit was used up."],
    ['project_cap', "The AI agent skipped it. This project's limit was used up."],
    ['cap_too_low', 'The AI agent skipped it. A run costs more than the limit.'],
    ['off', 'The AI agent was off.'],
    ['no_price', 'The AI agent skipped it. Its model has no price.'],
    ['unreadable', 'The AI agent skipped it. Its settings cannot be read.'],
    ['stopped', 'The AI agent stopped. The limit was used up.'],
    ['failed', 'The AI agent failed.'],
    ['too_long', 'The AI agent took too long.'],
  ])('says it in a small line: %s', (end, said) => {
    const found = line(end);

    expect(found).toMatchObject({ title: said, look: 'small', at: hoursAgo(1), details: [] });
    expect(brokenVoice(said)).toEqual([]);
  });

  test('shows an admin the code on a click', () => {
    expect(line('failed', true)?.details).toEqual(['the_code']);
  });

  test('says nothing while a run is going, or when the guess is from a later run', () => {
    const going = { ...run('failed', 'x'), running: true };
    const later = errorTicket({
      analysisControl: run('failed', 'x', 240) as never,
      analysis: { model: 'model-a', finishedAt: hoursAgo(230), confidenceReason: null },
      suspectedRootCause: 'Cause.',
    });

    expect(linesOf({ ticket: errorTicket({ analysisControl: going as never }) })).toEqual(['First error']);
    expect(linesOf({ ticket: later })).toEqual(['First error', 'AI guess']);
  });
});

describe('the places a ticket was seen', () => {
  const places = [
    { key: 'production', name: 'Production', tags: ['prod'] },
    { key: 'dev', name: 'Dev', tags: ['development'] },
  ];

  test('are named as the project names them, by key or tag', () => {
    const ticket = filedTicket({ environments: ['development', 'Production', 'staging'] });
    const [first] = beatsOf({ ticket, template: null, places });
    const part = first?.parts.find((found) => found.kind === 'told');

    expect(part).toMatchObject({ seen: 'Seen on Dev, Production and staging.' });
  });
});
