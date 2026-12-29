import { brokenVoice } from '@tests/fixtures/voice-rules.ts';
import {
  labelChoices,
  menuEntries,
  peopleChange,
  peopleChoices,
  SEVERITY_HINTS,
  showsSeverity,
  toggledLabels,
} from '@web/ticket-choices-model.ts';
import { describe, expect, test } from 'vitest';
import { errorTicket, filedTicket, PEOPLE, statusOf } from './story-world.ts';

const person = (name: keyof typeof PEOPLE) => ({ id: PEOPLE[name].id, handle: PEOPLE[name].handle });
const desk = Object.values(PEOPLE).map(({ id, handle, name }) => ({ id, handle, displayName: name }));

const choices = (over: Partial<Parameters<typeof peopleChoices>[0]> = {}) =>
  peopleChoices({ people: desk, assignees: [], chosen: [], lockedOut: [], meId: 'u-alice', ...over });

const shown = (list: ReturnType<typeof choices>) =>
  list.map((choice) => [choice.name, choice.chosen, choice.off, choice.hint]);

describe('the people a ticket can be given to', () => {
  test('are you first, then everybody by name, ticked where they are on it', () => {
    expect(shown(choices({ assignees: [person('bob')], chosen: ['u-bob'] }))).toEqual([
      ['You', false, false, null],
      ['Bob Miller', true, false, null],
      ['Dana Fischer', false, false, null],
      ['Jonas Weber', false, false, null],
    ]);
    expect(choices()[0]?.face).toBe('Alice Novak');
  });

  test('keep somebody locked out or removed on the list only while they are on the ticket', () => {
    const gone = { id: 'u-gone', handle: 'gone' };
    const locked = { id: 'u-emil', handle: 'emil' };
    const list = choices({
      assignees: [gone, locked],
      chosen: ['u-gone'],
      lockedOut: [{ id: 'u-emil', name: 'Emil Hoffmann' }],
    });

    expect(shown(list).slice(0, 2)).toEqual([
      ['gone', true, false, 'Removed from the desk'],
      ['Emil Hoffmann', false, false, 'Locked out'],
    ]);
    expect(choices({ chosen: ['u-gone'] }).map((choice) => choice.id)).not.toContain('u-gone');
  });

  test('offer nobody who is locked out, and keep them by name where they are on it', () => {
    const emil = { id: 'u-emil', handle: 'emil', displayName: 'Emil Hoffmann', lockedOut: true };
    const people = [...desk, emil];

    expect(shown(choices({ people })).map(([name]) => name)).not.toContain('Emil Hoffmann');
    const list = choices({ people, assignees: [{ id: 'u-emil', handle: 'emil' }], chosen: ['u-emil'] });
    expect(shown(list).slice(0, 2)).toEqual([
      ['Emil Hoffmann', true, false, 'Locked out'],
      ['You', false, false, null],
    ]);
  });

  test('take no eleventh person', () => {
    const many = Array.from({ length: 11 }, (_, index) => ({ id: `u-${index}`, handle: `p${index}` }));
    const chosen = many.slice(0, 10).map((entry) => entry.id);
    const list = choices({ people: many, chosen });

    expect(list.filter((choice) => choice.off).map((choice) => choice.id)).toEqual(['u-10']);
  });

  test('are saved as who came and who went', () => {
    expect(peopleChange(['u-bob', 'u-dana'], ['u-dana', 'u-alice'])).toEqual({
      add: ['u-alice'],
      remove: ['u-bob'],
    });
    expect(peopleChange(['u-bob'], ['u-bob'])).toEqual({ add: [], remove: [] });
  });
});

describe('severity and labels', () => {
  test('errors and bugs always say their severity, other work once somebody set it', () => {
    expect(showsSeverity(errorTicket({ severity: null }))).toBe(true);
    expect(showsSeverity(filedTicket({ type: 'bug', severity: null }))).toBe(true);
    expect(showsSeverity(filedTicket({ type: 'task', severity: null }))).toBe(false);
    expect(showsSeverity(filedTicket({ type: 'task', severity: 'S3' }))).toBe(true);
    expect(Object.values(SEVERITY_HINTS).flatMap(brokenVoice)).toEqual([]);
    expect(SEVERITY_HINTS.S1).toBe('Outage or data loss');
  });

  test('the ticks offer the labels of the project and of the ticket, once each', () => {
    expect(labelChoices(['docs', 'cart'], ['release', 'cart'])).toEqual([
      { name: 'cart', on: true },
      { name: 'docs', on: false },
      { name: 'release', on: true },
    ]);
    expect(labelChoices(null, [])).toEqual([]);
    expect(toggledLabels(['cart'], 'docs', true)).toEqual(['cart', 'docs']);
    expect(toggledLabels(['cart', 'docs'], 'cart', false)).toEqual(['docs']);
    expect(toggledLabels(['cart'], 'cart', true)).toEqual(['cart']);
  });
});

const PROJECTS = [
  { key: 'SHOP', name: 'Online shop' },
  { key: 'DESK', name: 'Back office' },
];

const running = { running: false, cannotStart: null, lastProblem: null };

const tracked = { tracked: true, by: 'default' as const };

function entries(ticket: Parameters<typeof menuEntries>[0]['ticket'], admin = true) {
  return menuEntries({ ticket, meId: 'u-alice', admin, projects: PROJECTS });
}

describe('the entries of the menu', () => {
  const error = errorTicket({ fingerprintId: 'f-1', analysisControl: running, releaseTracked: tracked });

  test('stand each only where they work', () => {
    expect(entries(error)).toEqual({
      take: 'take',
      severity: false,
      sameFailure: true,
      blocker: true,
      tracking: 'auto',
      move: [{ key: 'DESK', name: 'Back office' }],
      agent: 'ask',
      mute: 'mute',
      ignore: true,
    });
    expect(entries(filedTicket({ type: 'task', severity: null }))).toEqual({
      take: 'take',
      severity: true,
      sameFailure: false,
      blocker: true,
      tracking: null,
      move: [{ key: 'DESK', name: 'Back office' }],
      agent: null,
      mute: null,
      ignore: false,
    });
  });

  test('change with whose it is, what became of it and who looks', () => {
    expect(entries(errorTicket({ ...error, assignees: [person('alice')] })).take).toBe('stepBack');
    const full = Array.from({ length: 10 }, (_, index) => ({ id: `u-${index}`, handle: `p${index}` }));
    expect(entries(errorTicket({ ...error, assignees: full })).take).toBeNull();
    expect(entries(error, false).ignore).toBe(false);
    expect(entries(errorTicket({ ...error, muted: true })).mute).toBe('unmute');
    expect(entries(errorTicket({ ...error, canonicalKey: 'SHOP-4' }))).toMatchObject({
      sameFailure: false,
      agent: null,
    });
    expect(entries(errorTicket({ ...error, status: statusOf('closed') }))).toMatchObject({
      blocker: false,
      agent: null,
    });
    expect(entries(errorTicket({ ...error, triageModel: 'model-a' })).agent).toBe('again');
    expect(entries(errorTicket({ ...error, analysisControl: { ...running, running: true } })).agent).toBeNull();
    expect(entries(errorTicket({ ...error, releaseTracking: 'untracked' })).tracking).toBe('untracked');
  });
});
