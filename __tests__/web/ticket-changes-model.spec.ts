import { brokenVoice } from '@tests/fixtures/voice-rules.ts';
import type { ApiError } from '@web/api.ts';
import {
  agentAsk,
  changedBy,
  done,
  groupQuestion,
  groupRefusal,
  muteRefusal,
  overtakenBy,
  projectMoveWords,
  relationRefusal,
  trackingQuestion,
  wasFaster,
  whoWasFaster,
} from '@web/ticket-changes-model.ts';
import { describe, expect, test } from 'vitest';
import { entry, errorTicket, PEOPLE, statusOf, WORKFLOW } from './story-world.ts';

const failed = (status: number, code: string, under?: string): ApiError => ({
  kind: 'request_failed',
  status,
  code,
  ...(under === undefined ? {} : { detail: { under } }),
});

const to = { key: 'closed', name: 'Closed' };

describe('the question before a ticket moves to another project', () => {
  const asked = (move: Parameters<typeof projectMoveWords>[0]['move'], stricter = false) =>
    projectMoveWords({ move, stricter }, 'Back office');

  test('is asked only when something else changes, in the words of the preview', () => {
    expect(asked(null)).toBeNull();
    expect(asked({ to, reason: 'none_deploys', recorded: [] })).toBe(
      'In Back office it closes. Nothing there runs its fix.',
    );
    expect(asked({ to: { key: 'fix-merged', name: 'Fix merged' }, reason: 'not_recorded', recorded: [] })).toBe(
      'Its status changes to Fix merged.',
    );
    expect(asked(null, true)).toBe('Back office hides more. Texts from GitHub are cleaned for good.');
    expect(asked({ to, reason: 'recorded', recorded: ['Dev'] }, true)).toBe(
      'Its status changes to Closed. Texts from GitHub are cleaned for good.',
    );
  });

  test('says when the title is hidden in part', () => {
    const retitled = (move: Parameters<typeof projectMoveWords>[0]['move']) =>
      projectMoveWords({ move, stricter: true, retitled: true }, 'Back office');

    expect(retitled(null)).toBe(
      'Back office hides more. Texts from GitHub are cleaned for good. Its title is hidden in part.',
    );
    expect(retitled({ to, reason: 'none_deploys', recorded: [] })).toContain('Its title is hidden in part.');
    expect(brokenVoice(retitled(null) ?? '')).toEqual([]);
  });
});

describe('the question before release tracking closes a ticket', () => {
  const waiting = errorTicket({ status: statusOf('fix-merged') });

  test('is asked for Never on a ticket that waits for a release, and only then', () => {
    expect(trackingQuestion(waiting, WORKFLOW, 'untracked')).toBe('The desk then closes SHOP-1.');
    expect(trackingQuestion(waiting, WORKFLOW, 'tracked')).toBeNull();
    expect(trackingQuestion(errorTicket(), WORKFLOW, 'untracked')).toBeNull();
    const followed = errorTicket({
      status: statusOf('fix-merged'),
      releaseTracked: { tracked: false, by: 'override' },
    });
    expect(trackingQuestion(followed, WORKFLOW, 'untracked')).toBeNull();
  });
});

describe('asking the AI agent', () => {
  const ticket = (control: { running?: boolean; reason?: string; message?: string; lastProblem?: string | null }) =>
    errorTicket({
      analysisControl: {
        running: control.running ?? false,
        cannotStart:
          control.reason === undefined ? null : { reason: control.reason, message: control.message ?? 'it cannot.' },
        lastProblem: control.lastProblem ?? null,
      },
    });

  test('says before what a run costs, not what became of the last one', () => {
    expect(agentAsk(ticket({}))).toEqual({ kind: 'ask', say: "A run costs money and uses today's limit." });
    expect(agentAsk(ticket({ lastProblem: 'the last run hit its time limit.' }))).toEqual({
      kind: 'ask',
      say: "A run costs money and uses today's limit.",
    });
    expect(agentAsk(ticket({ running: true }))).toEqual({ kind: 'running' });
    expect(agentAsk(errorTicket())).toBeNull();
  });

  test.each([
    ['agent_off', 'The AI agent is off for Online shop.', 'project'],
    ['no_api_key', 'This desk has no key for the AI agent.', 'desk'],
    ['settings_unreadable', 'The settings of the AI agent cannot be read.', 'desk'],
    ['unknown_price', 'The model of the AI agent has no price.', 'desk'],
    ['daily_cap', "Today's limit is used up.", 'desk'],
    ['project_cap', "This project's limit is used up.", 'project'],
    ['daily_cap_too_low', 'A run costs more than the limit.', 'desk'],
    ['project_cap_too_low', 'A run costs more than the limit.', 'project'],
  ])('says why none can start: %s', (reason, say, settings) => {
    expect(agentAsk(ticket({ reason }))).toEqual({ kind: 'blocked', say, settings });
  });

  test('keeps the words of the desk for any other reason', () => {
    expect(agentAsk(ticket({ reason: 'no_occurrences', message: 'no occurrence is left.' }))).toEqual({
      kind: 'blocked',
      say: 'No occurrence is left.',
      settings: null,
    });
  });
});

describe('the words around grouping and relations', () => {
  test('name what will happen before a group is made', () => {
    expect(groupQuestion('SHOP-9', 'SHOP-4', [])).toBe('SHOP-9 goes under SHOP-4. Each keeps its count.');
    expect(groupQuestion('SHOP-9', 'SHOP-4', ['SHOP-11'])).toBe('SHOP-9 goes under SHOP-4, and SHOP-11 with it.');
    expect(groupQuestion('SHOP-9', 'SHOP-4', ['SHOP-11', 'SHOP-12'])).toBe(
      'SHOP-9 goes under SHOP-4, and SHOP-11 and SHOP-12 with it.',
    );
  });

  test('say why muting is refused', () => {
    expect(muteRefusal(failed(409, 'ticket_has_no_fingerprint'))).toBe('There is no error behind it.');
    expect(muteRefusal({ kind: 'network' })).toContain('The desk does not answer.');
    expect(brokenVoice(muteRefusal(failed(409, 'ticket_has_no_fingerprint')))).toEqual([]);
  });

  test('say what a refusal means', () => {
    expect(relationRefusal(failed(409, 'relation_cycle'))).toBe('That would make a circle. Nothing was added.');
    expect(relationRefusal(failed(400, 'relation_self'))).toBe('A ticket cannot be related to itself.');
    expect(relationRefusal(failed(409, 'parent_exists'))).toBe('It is a part already. Take it out first.');
    expect(relationRefusal(failed(404, 'ticket_not_found'))).toBe('A ticket is gone. Check the key.');
    expect(relationRefusal({ kind: 'network' })).toContain('The desk does not answer.');
    expect(groupRefusal(failed(409, 'under_is_grouped', 'SHOP-2'), 'SHOP-9', 'SHOP-4')).toBe(
      'SHOP-4 is itself grouped under SHOP-2. Choose SHOP-2 instead.',
    );
    expect(groupRefusal(failed(409, 'already_grouped', 'SHOP-2'), 'SHOP-9', 'SHOP-4')).toContain('under SHOP-2');
    expect(groupRefusal(failed(409, 'different_project'), 'SHOP-9', 'SHOP-4')).toContain('another project');
  });

  test('keep every sentence about what was done within the voice', () => {
    const said = [
      done.severity('SHOP-1', 'S2'),
      done.severity('SHOP-1', null),
      done.priority('SHOP-1', null),
      done.people('SHOP-1', ['u-alice', 'u-bob'], 'u-alice', (id) => (id === 'u-bob' ? 'Bob' : null)),
      done.people('SHOP-1', ['u-alice'], 'u-alice', () => null),
      done.people('SHOP-1', [], 'u-alice', () => null),
      done.parent('SHOP-1', 'KIOSK-6'),
      done.parent('SHOP-1', null),
      done.blocker('SHOP-1', 'SHOP-9', true),
      done.blocker('SHOP-1', 'SHOP-9', false),
      done.group('SHOP-1', 'SHOP-4'),
      done.group('SHOP-1', null),
      done.tracking('SHOP-7', { closed: true, tracked: false }),
      done.tracking('SHOP-7', { closed: false, tracked: true }),
      done.tracking('SHOP-7', { closed: false, tracked: false }),
      done.project('SHOP-1', 'Back office'),
    ];

    expect(said).toEqual([
      'SHOP-1 is S2.',
      'SHOP-1 has no severity.',
      'SHOP-1 has no priority.',
      'SHOP-1 is with you and Bob.',
      'You have SHOP-1.',
      'SHOP-1 is unassigned.',
      'SHOP-1 is a part of KIOSK-6.',
      'SHOP-1 stands alone.',
      'SHOP-1 is blocked by SHOP-9.',
      'SHOP-9 does not block it any more.',
      'SHOP-1 is grouped under SHOP-4.',
      'SHOP-1 stands alone again.',
      'SHOP-7 is closed.',
      'Its release is followed.',
      'Its release is not followed.',
      'SHOP-1 is in Back office now. The key stays.',
    ]);
    expect(said.flatMap(brokenVoice)).toEqual([]);
  });
});

describe('who was faster', () => {
  const people = (id: string) => Object.values(PEOPLE).find((person) => person.id === id)?.name ?? null;
  const history = [
    entry('severity', { by: 'bob', createdAt: '2026-12-24T13:00:00Z' }),
    entry('severity', { by: 'dana', createdAt: '2026-12-24T13:30:00Z' }),
    entry('priority', { by: 'jonas', createdAt: '2026-12-24T13:40:00Z' }),
    entry('severity', { by: 'alice', createdAt: '2026-12-24T13:50:00Z' }),
  ];

  test('is the latest other person who changed the same thing', () => {
    expect(changedBy(history, ['severity'], 'u-alice', people)).toBe('Dana');
    expect(changedBy(history, ['title'], 'u-alice', people)).toBeNull();
    expect(changedBy([entry('status', { by: 'desk' })], ['status'], 'u-alice', people)).toBe('The desk');
  });

  test('is whoever made the last change, the reader only through their AI client', () => {
    const last = (fields: Parameters<typeof entry>[1]) => [
      entry('status', { by: 'dana', createdAt: '2026-12-24T13:00:00Z' }),
      entry('status', { createdAt: '2026-12-24T14:00:00Z', ...fields }),
    ];
    const who = (found: ReturnType<typeof last>) => whoWasFaster(found, ['status'], 'u-alice', people);

    expect(who(last({ by: 'alice', via: 'ui' }))).toBeNull();
    expect(who(last({ by: 'alice', via: 'api' }))).toBeNull();
    expect(who(last({ by: 'alice', via: 'mcp' }))).toBe('Your AI');
    expect(who(last({ by: 'jonas', via: 'mcp' }))).toBe('Jonas');
    expect(who(last({ by: 'desk' }))).toBe('The desk');
    expect(whoWasFaster([], ['status'], 'u-alice', people)).toBe('Somebody');
  });

  test('was there first when my change met another value than the one I saw', () => {
    const known = new Set(history.map((found) => found.id));
    const mine = (from: string) =>
      entry('severity', { by: 'alice', from, to: 'S1', createdAt: '2026-12-24T13:55:00Z' });
    const theirs = entry('severity', { by: 'jonas', from: 'S3', to: 'S2', createdAt: '2026-12-24T13:52:00Z' });
    const asked = (added: ReturnType<typeof entry>[], seen: unknown) =>
      overtakenBy([...history, ...added], known, { field: 'severity', seen }, 'u-alice', people);

    expect(asked([mine('S3')], 'S3')).toBeNull();
    expect(asked([theirs, mine('S2')], 'S3')).toBe('Jonas');
    expect(asked([theirs], 'S3')).toBe('Jonas');
    expect(asked([], 'S3')).toBeNull();
    expect(asked([mine('S3')], null)).toBe('Somebody');
    const elsewhere = entry('severity', { by: 'alice', from: 'S3', to: 'S4', createdAt: '2026-12-24T13:52:00Z' });
    expect(asked([elsewhere, mine('S4')], 'S3')).toBeNull();
    expect(asked([theirs, elsewhere, mine('S4')], 'S3')).toBeNull();
  });

  test('says so, and only what is so where the reader did it', () => {
    expect(wasFaster('Dana', 'It stays as it is.')).toBe('Dana was faster. It stays as it is.');
    expect(wasFaster('Somebody', 'It stays as it is.')).toBe('Somebody was faster. It stays as it is.');
    expect(wasFaster(null, 'It stays as it is.')).toBe('It stays as it is.');
  });
});
