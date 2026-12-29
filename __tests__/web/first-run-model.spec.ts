import { brokenVoice } from '@tests/fixtures/voice-rules.ts';
import type { SourceTokenView } from '@web/api.ts';
import {
  canStillAdd,
  forgetQuestion,
  guideSteps,
  headline,
  lineOffer,
  type Reach,
  reachOf,
  type Stage,
  stageOf,
  stillToAdd,
} from '@web/first-run-model.ts';
import { canConnect } from '@web/today-words.ts';
import { describe, expect, test } from 'vitest';

const NOW = '2026-12-25T09:00:00.000Z';
const LATER = '2027-03-01T09:00:00.000Z';

const facts = (fields: Partial<Parameters<typeof stageOf>[0]> = {}) => ({
  project: false,
  source: false,
  arrived: false,
  aiClientUsed: false,
  ...fields,
});

describe('where somebody stands in the guide', () => {
  test('goes on from what is there, never from a stored flag', () => {
    expect(stageOf(facts())).toBe('project');
    expect(stageOf(facts({ project: true }))).toBe('program');
    expect(stageOf(facts({ project: true, source: true }))).toBe('error');
    expect(stageOf(facts({ project: true, source: true, arrived: true }))).toBe('client');
    expect(stageOf(facts({ project: true, source: true, arrived: true, aiClientUsed: true }))).toBe('done');
  });

  test('takes a source for the project it reports to, and an error for the program that sent it', () => {
    expect(stageOf(facts({ source: true }))).toBe('error');
    expect(stageOf(facts({ arrived: true }))).toBe('client');
  });

  test('waits for the first error before the AI client counts', () => {
    expect(stageOf(facts({ project: true, aiClientUsed: true }))).toBe('program');
  });
});

describe('what the panel says', () => {
  const said: readonly [Stage, Reach, string][] = [
    ['project', 'works', 'What is your product called?'],
    ['program', 'works', 'How do its errors get here?'],
    ['error', 'works', 'The first error opens a ticket here.'],
    ['error', 'testing', 'The desk reads your logs now.'],
    ['error', 'fails', 'The desk cannot reach it.'],
    ['error', 'stopped', 'Nothing comes in from it now.'],
    ['client', 'works', 'Your first error is in.'],
    ['done', 'works', 'Your first error is in.'],
  ];

  test.each(said)('at the step %s while the source %s', (stage, reach, sentence) => {
    expect(headline(stage, reach)).toBe(sentence);
    expect(brokenVoice(sentence)).toEqual([]);
  });
});

const PROJECT = { key: 'SHOP', name: 'Online shop' };
const SOURCE = { project: 'SHOP', key: 'shop-production', name: 'Online shop production' };
const TICKET = { key: 'SHOP-1' };

const stepsAt = (stage: Stage, reach: Reach = 'works') =>
  guideSteps({
    stage,
    reach,
    project: stage === 'project' ? null : PROJECT,
    source: stage === 'project' || stage === 'program' ? null : SOURCE,
    ticket: stage === 'client' || stage === 'done' ? TICKET : null,
  });

describe('the 4 steps of the panel', () => {
  test('name what is done, and lead there', () => {
    expect(stepsAt('project')).toEqual([
      { number: 1, label: 'Name your project', to: null, state: 'now' },
      { number: 2, label: 'Connect a program', to: null, state: 'later' },
      { number: 3, label: 'See the first error', to: null, state: 'later' },
      { number: 4, label: 'Connect your AI client', to: null, state: 'later' },
    ]);
    expect(stepsAt('error')).toEqual([
      { number: 1, label: 'Online shop', to: '/settings/projects/SHOP', state: 'done' },
      {
        number: 2,
        label: 'Online shop production',
        to: '/settings/projects/SHOP/sources?source=shop-production',
        state: 'done',
      },
      { number: 3, label: 'See the first error', to: null, state: 'now' },
      { number: 4, label: 'Connect your AI client', to: null, state: 'later' },
    ]);
    expect(stepsAt('client').map((step) => [step.label, step.state])).toEqual([
      ['Online shop', 'done'],
      ['Online shop production', 'done'],
      ['The first error', 'done'],
      ['Connect your AI client', 'now'],
    ]);
    expect(stepsAt('client')[2]?.to).toBe('/tickets/SHOP-1?at=new');
    expect(stepsAt('done').map((step) => step.state)).toEqual(['done', 'done', 'done', 'done']);
  });

  test('stay at the program while the desk does not reach it', () => {
    expect(stepsAt('error', 'testing')[1]).toEqual({ number: 2, label: 'Connect a program', to: null, state: 'now' });
    expect(stepsAt('error', 'fails')[1]).toEqual({ number: 2, label: 'Connect a program', to: null, state: 'failing' });
    expect(stepsAt('error', 'fails')[2]?.state).toBe('later');
  });

  test('keep a program that is connected while nothing comes in from it', () => {
    expect(stepsAt('error', 'stopped').map((step) => step.state)).toEqual(['done', 'done', 'now', 'later']);
  });
});

describe('the store the desk reads', () => {
  const store = (fields: Partial<Parameters<typeof reachOf>[0]>) =>
    reachOf({ pulls: true, health: 'waiting', failed: null, reading: false, holding: false, ...fields });

  test('is being read until it answered once', () => {
    expect(store({})).toBe('testing');
    expect(store({ reading: true })).toBe('testing');
    expect(store({ failed: false })).toBe('works');
    expect(store({ failed: true })).toBe('fails');
  });

  test('works or fails as its last read says', () => {
    expect(store({ health: 'healthy' })).toBe('works');
    expect(store({ health: 'healthy', reading: true })).toBe('works');
    expect(store({ health: 'healthy', failed: true })).toBe('works');
    expect(store({ health: 'failing' })).toBe('fails');
    expect(store({ health: 'failing', reading: true })).toBe('fails');
    expect(store({ health: 'failing', failed: false })).toBe('fails');
    expect(store({ health: 'limited', failed: false })).toBe('works');
  });

  test('brings nothing in while it is off, broken or nobody reads', () => {
    expect(store({ health: 'off' })).toBe('stopped');
    expect(store({ health: 'broken' })).toBe('stopped');
    expect(store({ health: 'unknown', failed: true })).toBe('stopped');
  });
});

describe('a program that sends', () => {
  const sender = (fields: Partial<Parameters<typeof reachOf>[0]>) =>
    reachOf({ pulls: false, health: 'waiting', failed: null, reading: false, holding: false, ...fields });

  test('needs no read', () => {
    expect(sender({})).toBe('works');
    expect(sender({ health: 'healthy' })).toBe('works');
  });

  test('brings nothing in without a token, unless a new one is on the screen', () => {
    expect(sender({ health: 'no_token' })).toBe('stopped');
    expect(sender({ health: 'no_token', holding: true })).toBe('works');
  });

  test('brings nothing in while it is off, broken or silent', () => {
    expect(sender({ health: 'off', holding: true })).toBe('stopped');
    expect(sender({ health: 'broken' })).toBe('stopped');
    expect(sender({ health: 'failing' })).toBe('stopped');
  });
});

const token = (id: string, fields: Partial<SourceTokenView> = {}): SourceTokenView => ({
  id,
  prefix: `dsp_${id}`,
  createdAt: NOW,
  expiresAt: null,
  lastUsedAt: null,
  ...fields,
});

describe('new lines for a token that was shown once', () => {
  test('end the token nobody used, and say so', () => {
    expect(lineOffer([token('a')], NOW)).toEqual({
      say: 'The token cannot be shown again. A new token ends it.',
      room: true,
    });
  });

  test('leave a used token working', () => {
    expect(lineOffer([token('a', { lastUsedAt: NOW })], NOW)).toEqual({
      say: 'The token cannot be shown again. It keeps working.',
      room: true,
    });
  });

  test('are not offered while 2 used tokens work', () => {
    const used = [token('a', { lastUsedAt: NOW }), token('b', { lastUsedAt: NOW })];
    expect(lineOffer(used, NOW)).toEqual({ say: 'Revoke a token to make another.', room: false });
  });

  test('say nothing about old tokens when none works', () => {
    expect(lineOffer([], NOW)).toEqual({ say: null, room: true });
    expect(lineOffer([token('a', { expiresAt: NOW })], LATER)).toEqual({ say: null, room: true });
  });

  test('keep the voice of the desk', () => {
    const sentences = [
      lineOffer([token('a')], NOW).say,
      lineOffer([token('a', { lastUsedAt: NOW })], NOW).say,
      lineOffer([token('a', { lastUsedAt: NOW }), token('b', { lastUsedAt: NOW })], NOW).say,
    ];
    expect(sentences.flatMap((sentence) => brokenVoice(sentence ?? ''))).toEqual([]);
  });
});

const HAVE_NOTHING = { repositories: [], people: false };

describe('still to add', () => {
  test('lists only what is missing, the own AI client first', () => {
    expect(stillToAdd({ project: 'SHOP', connected: true, have: HAVE_NOTHING, aiClientUsed: false })).toEqual([
      { name: 'Your AI client', why: 'It works on the tickets for you.', deed: 'Connect it', to: '/connect' },
      {
        name: 'Repositories',
        why: 'Issues and pull requests reach the tickets.',
        deed: 'Add repository',
        to: '/settings/projects/SHOP/repositories',
      },
      { name: 'People', why: 'They see the tickets and take some.', deed: 'Invite person', to: '/settings/people' },
    ]);
    const have = { repositories: ['SHOP'], people: true };
    expect(stillToAdd({ project: 'SHOP', connected: true, have, aiClientUsed: true })).toEqual([]);
  });

  test('asks for a program first while no error source is there', () => {
    const [first] = stillToAdd({ project: 'SHOP', connected: false, have: HAVE_NOTHING, aiClientUsed: false });
    const nowhere = stillToAdd({ project: null, connected: false, have: HAVE_NOTHING, aiClientUsed: null });

    expect(first).toEqual({
      name: 'Connect a program',
      why: 'Its errors open tickets here.',
      deed: 'Add error source',
      to: '/settings/projects/SHOP/sources?add',
    });
    expect(nowhere[0]?.to).toBe('/settings/projects');
    expect(brokenVoice(`${first?.name}. ${first?.why}`)).toEqual([]);
  });

  test('offers no repositories without a project, and no client it knows nothing about', () => {
    const names = stillToAdd({ project: null, connected: true, have: HAVE_NOTHING, aiClientUsed: null }).map(
      (entry) => entry.name,
    );
    expect(names).toEqual(['People']);
  });

  test('keeps the voice of the desk', () => {
    const words = stillToAdd({ project: 'SHOP', connected: true, have: HAVE_NOTHING, aiClientUsed: false });
    expect(words.flatMap((entry) => brokenVoice(`${entry.name}. ${entry.why}`))).toEqual([]);
  });

  test('counts what can still be added', () => {
    expect(canStillAdd(1)).toBe('1 thing can still be added.');
    expect(canStillAdd(2)).toBe('2 things can still be added.');
    expect(brokenVoice(canStillAdd(2))).toEqual([]);
  });
});

describe('putting the guide away', () => {
  test('says that it holds for every admin, and that a shown token is lost with it', () => {
    expect(forgetQuestion(false)).toBe('Close this for every admin?');
    expect(forgetQuestion(true)).toBe('Close this for every admin? You never see this token again.');
    expect([true, false].flatMap((held) => brokenVoice(forgetQuestion(held)))).toEqual([]);
  });
});

describe('whom somebody else asks', () => {
  test.each([
    [['Farah Khan'], 'Farah can connect a program.'],
    [['Alice Novak', 'Farah Khan'], 'Alice and Farah can connect a program.'],
    [['Alice', 'Bob', 'Carol', 'Dan'], 'An admin, such as Alice, can connect a program.'],
    [[], 'An admin can connect a program.'],
  ])('%o', (admins, sentence) => {
    expect(canConnect(admins, 'connect a program')).toBe(sentence);
    expect(brokenVoice(sentence)).toEqual([]);
  });

  test('keeps the sentence Today says', () => {
    expect(canConnect(['Farah Khan'])).toBe('Farah can do that.');
  });
});
