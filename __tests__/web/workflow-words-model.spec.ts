import { brokenVoice } from '@tests/fixtures/voice-rules.ts';
import type { ApiError, Workflow } from '@web/api.ts';
import {
  addStatus,
  changed,
  type Draft,
  draftOf,
  type Facts,
  meaningsOf,
  moveTo,
  PLACES,
  removeNew,
  setCounted,
  setEnd,
  setEverywhere,
  setMeaning,
  setMove,
  setRow,
  setStart,
  shift,
  statusOf,
  update,
} from '@web/workflow-model.ts';
import {
  brokenWords,
  closingReasons,
  colorName,
  conflictSay,
  deletedSaid,
  deleteLines,
  deleteRefusal,
  effectsOf,
  lonelySay,
  lostWords,
  refusalWords,
  rowWords,
  serverRefusal,
  statusesSay,
  toldSay,
  UNSAVED,
  usedBy,
} from '@web/workflow-words-model.ts';
import { describe, expect, test } from 'vitest';
import { FACTS, SEEDED, status, USES, use, workflow } from './workflow-world.ts';

const base = () => draftOf(SEEDED);
const free: Facts = { ...FACTS, uses: {} };

type Known = Parameters<typeof effectsOf>[2];

const KNOWN: Known = { tickets: { ready: 6, 'in-progress': 3, closed: 1, archived: 0 }, untracked: {}, gone: [] };

function done(edit: ReturnType<typeof moveTo>): Draft {
  if (!edit.ok) throw new Error(`refused: ${edit.refusal.rule}`);
  return edit.draft;
}

function added(draft: Draft, place: Parameters<typeof addStatus>[1], name: string) {
  const result = addStatus(draft, place, FACTS);
  if (!result.ok) throw new Error(`refused: ${result.refusal.rule}`);
  return { draft: update(result.draft, result.key, { name }), key: result.key };
}

const effects = (draft: Draft, known: Known = KNOWN) => effectsOf(base(), draft, known);

describe('what a row says', () => {
  test.concurrent('only what a status is for, and where tickets start and end', () => {
    const said = (key: string, draft = base()) => {
      const found = statusOf(draft, key);
      return found === undefined ? undefined : rowWords(found, draft, USES);
    };

    expect(
      ['backlog', 'ready', 'in-review', 'fix-merged', 'ready-on-dev', 'closed', 'archived'].map((key) => said(key)),
    ).toEqual([
      'New tickets start here',
      null,
      'When a pull request opens',
      'When a fix is merged',
      'When Dev runs the fix',
      'When the fix is live',
      null,
    ]);
    const live = done(
      setMeaning(done(moveTo(base(), 'in-progress', 'archive', null, FACTS)), 'in-progress', 'released', FACTS),
    );
    expect(said('closed', live)).toBe('When a ticket closes without a release');
    expect(said('in-progress', live)).toBe('When the fix is live');
    const bare = done(setMeaning(base(), 'ready-on-dev', 'fix_merged', free));
    expect(said('closed', done(setMeaning(bare, 'ready-on-dev', 'deployed', free)))).toBe('When a fix is merged');
  });

  test.concurrent('names the environments, and says when none uses a status', () => {
    const dev = statusOf(base(), 'ready-on-dev');
    if (dev === undefined) throw new Error('no status');
    const said = (uses: Facts['uses'] | null) => rowWords(dev, base(), uses);

    const three = [use('Shop', 'Dev'), use('Shop', 'Test'), use('Kiosk', 'Lab'), use('Kiosk', 'Dev')];

    expect(said({})).toBe('No environment uses it');
    expect(said(null)).toBeNull();
    expect(said({ 'ready-on-dev': three })).toBe('When Dev, Test or Lab runs the fix');
    expect(said({ 'ready-on-dev': [...three, use('Shop', 'Beta')] })).toBe('When 1 of 4 environments runs the fix');
  });

  test.concurrent('names the environments by project where the status is open', () => {
    expect(usedBy([use('Shop', 'Dev'), use('Shop', 'Test'), use('Kiosk', 'Lab')])).toBe('Shop: Dev, Test. Kiosk: Lab.');
    expect(usedBy([use('Shop', 'Dev'), use('Kiosk', 'Lab'), use('Back office', 'Dev')])).toBe(
      '3 environments of 3 projects.',
    );
  });

  test.concurrent('what closes a ticket, with and without a status for live fixes', () => {
    expect(closingReasons(base())).toEqual([
      'the environment that closes tickets runs its fix',
      'nothing follows its release and the fix is merged',
      'its issue on GitHub is closed without a fix',
    ]);
    const live = done(setMeaning(done(moveTo(base(), 'ready', 'archive', null, FACTS)), 'ready', 'released', FACTS));
    expect(closingReasons(live)).toEqual([
      'nothing follows its release and the fix is merged',
      'its issue on GitHub is closed without a fix',
    ]);
    const unmerged = done(setMeaning(base(), 'fix-merged', 'deployed', free));
    expect(closingReasons(unmerged)).toEqual(['its fix is merged', 'its issue on GitHub is closed without a fix']);
  });
});

describe('what saving does', () => {
  test.concurrent('says each effect with its number of tickets', () => {
    const renamed = update(base(), 'ready', { name: 'Queue' });
    const colored = update(base(), 'ready', { color: '#ec4899' });
    const closed = done(moveTo(base(), 'ready', 'done', null, FACTS));
    const shelved = done(moveTo(base(), 'ready', 'archive', null, FACTS));
    const working = done(moveTo(base(), 'ready', 'work', null, FACTS));
    const back = setCounted(base(), 'archived', false, FACTS);
    const review = done(setMeaning(base(), 'in-progress', 'in_review', FACTS));
    const unreviewed = done(setMeaning(base(), 'in-review', null, FACTS));
    const unmerged = done(setMeaning(base(), 'fix-merged', 'deployed', free));
    const ordered = done(moveTo(base(), 'ready', 'waiting', 'backlog', FACTS));

    expect(effects(renamed)).toEqual(['To do becomes Queue.']);
    expect(effects(update(base(), 'ready', { name: 'To   do' }))).toEqual([]);
    expect(effects(colored)).toEqual(['To do turns pink.']);
    expect(effects(closed)).toEqual(['6 tickets in To do count as closed.']);
    expect(effects(shelved)).toEqual(['6 tickets in To do count as closed.', '6 tickets in To do leave the board.']);
    expect(effects(working)).toEqual(['To do moves to In work.']);
    expect(effects(back)).toEqual(['Archived counts as open.']);
    expect(effects(review)).toEqual(['An open pull request brings tickets to In progress.']);
    expect(effects(unreviewed)).toEqual(['An open pull request moves no ticket any more.']);
    expect(effects(unmerged)).toEqual([
      'Environments can bring tickets to Fix merged.',
      'A merged fix closes its ticket.',
    ]);
    const nowhere: Draft = {
      statuses: base().statuses.map((each) => ({
        ...each,
        role: null,
        visibility: each.key === 'closed' ? 'archive' : each.visibility,
      })),
      moves: base().moves,
    };
    expect(effects(nowhere)).toContain('A merged fix moves no ticket any more.');
    expect(effects(nowhere)).toContain('No status takes closed tickets any more.');
    expect(effects(ordered)).toEqual(['Waiting has a new order.']);
    expect(effects(closed, { ...KNOWN, tickets: {} })).toEqual([
      'Tickets in To do count as closed.',
      'To do moves to Done.',
    ]);
  });

  test.concurrent('new statuses, the start, the closing status and the moves', () => {
    const own = added(base(), 'waiting', 'Triage');
    const started = setStart(own.draft, own.key);
    const second = added(base(), 'done', 'Declined');
    const closer = setEnd(second.draft, second.key);
    const moved = setMove(
      setMove(setMove(base(), 'ready', 'closed', false), 'backlog', 'ready', false),
      'ready',
      'backlog',
      false,
    );
    const gone = { ...KNOWN, gone: [{ key: 'triage', name: 'Triage' }] };

    expect(effects(added(base(), 'way', '').draft)).toEqual([
      'On the way gets a new status.',
      'Environments can bring tickets to New status.',
    ]);
    expect(effects(started)).toEqual(['Triage is new.', 'New tickets start in Triage.']);
    expect(effects(own.draft, gone)).toEqual(['Triage comes back, with its history.']);
    expect(effects(closer)).toEqual(['Declined is new.', 'The desk closes tickets into Declined.']);
    expect(effects(moved)).toEqual([
      'The move from Backlog to To do ends.',
      'The move from To do to Backlog ends.',
      'The move from To do to Closed ends.',
    ]);
    expect(effects(setMove(moved, 'closed', 'backlog', false))).toEqual(['4 moves end.']);
    expect(effects(setMove(base(), 'backlog', 'closed', true))).toEqual(['The move from Backlog to Closed is new.']);
    const added4 = ['in-progress', 'in-review', 'fix-merged', 'closed'].reduce(
      (draft, to) => setMove(draft, 'backlog', to, true),
      base(),
    );
    expect(effects(added4)).toEqual(['4 new moves.']);
    expect(effects(setEverywhere(base(), true, base()))).toEqual(['Members can move tickets anywhere.']);
    expect(effects({ ...base(), moves: [] })).toEqual(['Members can move no ticket.']);
    expect(effects(added(base(), 'archive', '').draft)).toEqual(['The archive gets a new status.']);
  });

  test.concurrent('counts the tickets the sweep closes once a status to close into is there', () => {
    const open: Workflow = workflow([
      status('backlog', { category: 'open', isInitial: true }),
      status('merged', { name: 'Merged', lifecycleRole: 'fix_merged' }),
    ]);
    const before = draftOf(open);
    const facts: Facts = { ...FACTS, base: before };
    const closing = addStatus(before, 'done', facts);
    if (!closing.ok) throw new Error('refused');
    const named = update(closing.draft, closing.key, { name: 'Closed' });
    const line = (untracked: Known['untracked']) => effectsOf(before, named, { ...KNOWN, untracked }).at(-1);

    expect(line({ merged: ['SHOP-1', 'SHOP-2'] })).toBe('2 tickets waiting for a release close.');
    expect(line({ merged: ['SHOP-1'] })).toBe('1 ticket waiting for a release closes.');
    expect(line({ merged: [] })).toBe('The desk closes tickets into Closed.');
    expect(line(null)).toBe('Tickets waiting for a release may close.');
  });

  test.concurrent('every difference has its sentence, and no difference has none', () => {
    const short = draftOf(
      workflow(
        [
          status('backlog', { category: 'open', isInitial: true }),
          status('queue', { category: 'open' }),
          status('doing'),
          status('review', { lifecycleRole: 'in_review' }),
          status('merged', { lifecycleRole: 'fix_merged' }),
          status('dev', { lifecycleRole: 'deployed' }),
          status('closed', { category: 'done', isTerminal: true }),
          status('shelf', { category: 'done', boardVisibility: 'archive' }),
        ],
        ['backlog>queue', 'queue>doing', 'doing>closed'],
      ),
    );
    const facts: Facts = { base: short, tickets: { queue: 2, closed: 1 }, untracked: {}, uses: {} };
    const known: Known = { tickets: facts.tickets, untracked: {}, gone: [] };
    let seed = 7;
    const random = (limit: number) => {
      seed = (seed * 48_271) % 2_147_483_647;
      return seed % limit;
    };
    const any = <T>(list: readonly T[]): T => {
      const found = list[random(list.length)];
      if (found === undefined) throw new Error('nothing to pick');
      return found;
    };
    const operations: ((draft: Draft) => Draft)[] = [
      (draft) => update(draft, any(draft.statuses).key, { name: any(['Backlog', 'Queue', 'Ready', '']) }),
      (draft) => update(draft, any(draft.statuses).key, { color: any(['#64748b', '#ec4899']) }),
      (draft) => {
        const edit = moveTo(draft, any(draft.statuses).key, any(PLACES).key, any([null, 'queue', 'closed']), facts);
        return edit.ok ? edit.draft : draft;
      },
      (draft) => {
        const edit = shift(draft, any(draft.statuses).key, any([-1, 1] as const), facts);
        return edit.ok ? edit.draft : draft;
      },
      (draft) => {
        const found = any(draft.statuses);
        const edit = setMeaning(draft, found.key, any([...meaningsOf(found), found.role]), facts);
        return edit.ok ? edit.draft : draft;
      },
      (draft) => setStart(draft, any(draft.statuses).key),
      (draft) => setEnd(draft, any(draft.statuses).key),
      (draft) => setCounted(draft, any(draft.statuses).key, any([true, false]), facts),
      (draft) => setMove(draft, any(draft.statuses).key, any(draft.statuses).key, any([true, false])),
      (draft) => setRow(draft, any(draft.statuses).key, any([true, false])),
      (draft) => setEverywhere(draft, any([true, false]), short),
      (draft) => {
        const result = addStatus(draft, any(PLACES).key, facts);
        return result.ok ? update(result.draft, result.key, { name: any(['Alpha', 'Beta', '']) }) : draft;
      },
      (draft) => {
        const edit = removeNew(draft, any(draft.statuses).key, facts);
        return edit.ok ? edit.draft : draft;
      },
    ];
    const silent: unknown[] = [];
    const sentences = new Set<string>();

    for (let round = 0; round < 3_000; round += 1) {
      let draft = short;
      for (let step = 0; step <= round % 4; step += 1) draft = any(operations)(draft);
      const lines = effectsOf(short, draft, known);
      if (changed(short, draft) !== lines.length > 0) silent.push({ draft, lines });
      for (const line of lines) sentences.add(line);
    }

    expect(silent.slice(0, 2)).toEqual([]);
    expect([...sentences].flatMap(brokenVoice)).toEqual([]);
    expect(sentences.size).toBeGreaterThan(40);
  });
});

describe('what a refusal says', () => {
  test.concurrent('a rule says why at its status, in the voice of the desk', () => {
    const said = [
      refusalWords({ rule: 'initial' }),
      refusalWords({ rule: 'environments', uses: [use('Online shop', 'Staging')] }),
      refusalWords({ rule: 'environments', uses: [use('Shop', 'Dev'), use('Shop', 'Staging')] }),
      refusalWords({ rule: 'environments', uses: [use('Shop', 'Dev'), use('Kiosk', 'Dev')] }),
      refusalWords({ rule: 'untracked', tickets: ['KIOSK-6'] }),
      refusalWords({ rule: 'untracked', tickets: ['KIOSK-6', 'KIOSK-7', 'KIOSK-9'] }),
      refusalWords({ rule: 'occupied', count: 1 }),
      refusalWords({ rule: 'occupied', count: 0 }),
      refusalWords({ rule: 'close_target' }),
      refusalWords({ rule: 'no_close_target' }),
      refusalWords({ rule: 'too_many' }),
    ];

    expect(said).toEqual([
      'New tickets start here. Choose another start first.',
      'Staging of Online shop uses it. Give the environment another status first.',
      'Dev and Staging of Shop use it. Give them another status first.',
      '2 environments use it. Give them another status first.',
      'KIOSK-6 is here. Its release is not followed. Close it first.',
      'KIOSK-6 and 2 more are here. Their releases are not followed. Close them first.',
      'Only an empty status can take these. 1 ticket is here.',
      'Only an empty status can take these.',
      'Closed tickets need it. First add another Done status.',
      'Closed tickets need a status. First add a Done status.',
      'A desk has at most 50 statuses.',
    ]);
    expect(said.flatMap(brokenVoice)).toEqual([]);
  });

  test.concurrent('every rule of the server has its words', () => {
    const rules = [
      'name_missing',
      'name_long',
      'name_unspelled',
      'too_many',
      'empty',
      'initial_count',
      'released_not_done',
      'lifecycle_on_done',
      'fix_merged_count',
      'in_review_count',
      'released_count',
      'initial_invalid',
      'released_must_archive',
      'close_target_missing',
      'duplicate_key',
      'invalid_key',
      'self_transition',
      'duplicate_transition',
      'duplicate_name',
    ];

    const said = rules.map((rule) => brokenWords(rule));

    expect(new Set(said).size).toBeGreaterThan(15);
    expect(said).not.toContain('The desk refused the workflow.');
    expect(brokenWords('something_new')).toBe('The desk refused the workflow.');
    expect(said.flatMap(brokenVoice)).toEqual([]);
  });

  test.concurrent('what the server refuses stands at its status', () => {
    const refused = (code: string, detail: Extract<ApiError, { kind: 'request_failed' }>['detail'] = {}) =>
      serverRefusal({ kind: 'request_failed', status: 409, code, detail }, merged, facts);
    const merged = done(setMeaning(base(), 'ready-on-staging', 'fix_merged', free));
    const facts: Facts = { ...FACTS, tickets: { archived: 2 }, untracked: { 'ready-on-staging': ['SHOP-3'] } };

    expect(
      refused('status_in_use', { uses: [{ status: 'ready-on-dev', project: 'SHOP', environment: 'dev' }] }),
    ).toEqual({
      key: 'ready-on-dev',
      field: null,
      text: 'Dev of Online shop uses it. Give the environment another status first.',
      ticket: null,
      projects: [{ key: 'SHOP', name: 'Online shop' }],
    });
    expect(
      refused('status_in_use', {
        uses: [
          {
            status: 'ready-on-dev',
            project: 'BACK',
            environment: 'qa',
            projectName: 'Back office',
            environmentName: 'Quality',
          },
        ],
      }),
    ).toMatchObject({
      text: 'Quality of Back office uses it. Give the environment another status first.',
      projects: [{ key: 'BACK', name: 'Back office' }],
    });
    expect(refused('role_on_untracked_tickets', { keys: ['SHOP-3'] })).toMatchObject({
      key: 'ready-on-staging',
      text: 'SHOP-3 is here. Its release is not followed. Close it first.',
      ticket: 'SHOP-3',
    });
    expect(refused('role_on_occupied_status', { keys: ['archived'] })).toMatchObject({
      key: 'archived',
      text: 'Only an empty status can take these. 2 tickets are here.',
    });
    expect(refused('invalid_workflow', { reason: 'fix_merged_count' })).toMatchObject({
      text: 'Only 1 status takes merged fixes.',
    });
    expect(refused('invalid_request', { fields: ['statuses.1.name'] })).toMatchObject({
      key: 'ready',
      field: 'name',
      text: 'The desk refused this name.',
    });
    expect(refused('invalid_request')).toMatchObject({ key: null, text: 'The desk refused the workflow.' });
    for (const code of ['unknown_status', 'status_removed']) {
      expect(refused(code)).toMatchObject({ key: null, text: 'The workflow changed meanwhile. Reload the page.' });
    }
    expect(refused('forbidden')).toMatchObject({ text: 'Only admins change the workflow.' });
    expect(refused('something_else')).toBeNull();
    expect(serverRefusal({ kind: 'network' }, merged, facts)).toBeNull();
    expect(serverRefusal({ kind: 'request_failed', status: 500, code: 'internal' }, merged, facts)).toBeNull();
  });

  test.concurrent('a delete the server refuses says why at the status', () => {
    const refused = (code: string) =>
      deleteRefusal({ kind: 'request_failed', status: 409, code }, 'ready', FACTS)?.text ?? null;

    expect(refused('initial_status')).toBe('New tickets start here. Choose another start first.');
    expect(refused('close_target_required')).toBe('Closed tickets need it. First add another Done status.');
    expect(refused('move_target_has_role')).toBe('Choose another status for its tickets.');
    expect(refused('move_target_invalid')).toBe('Choose another status for its tickets.');
    expect(refused('status_not_found')).toBe('Somebody already deleted it.');
    expect(refused('something_else')).toBeNull();
    expect(
      deleteRefusal(
        {
          kind: 'request_failed',
          status: 409,
          code: 'status_in_use',
          detail: { uses: [{ status: 'ready', project: 'KIOSK', environment: 'lab' }] },
        },
        'ready',
        FACTS,
      ),
    ).toMatchObject({
      text: 'lab of KIOSK uses it. Give the environment another status first.',
      projects: [{ key: 'KIOSK', name: 'KIOSK' }],
    });
  });
});

describe('the other words', () => {
  test.concurrent('the panel, the position and a status no move leads to', () => {
    const own = added(base(), 'work', 'Testing');

    expect([statusesSay(1), statusesSay(9)]).toEqual(['1 status.', '9 statuses.']);
    expect(UNSAVED).toBe('The workflow is not saved.');
    expect(lonelySay(base())).toBeNull();
    expect(lonelySay(own.draft)).toBe('No move leads to Testing yet.');
    expect(lonelySay(setMove(own.draft, 'ready', own.key, true))).toBeNull();
    expect(lonelySay(added(base(), 'work', '').draft)).toBeNull();
    const saved = draftOf(workflow([...SEEDED.statuses, status('testing'), status('staging')], []));
    expect(lonelySay(saved)).toBe('No move leads to 5 statuses yet.');
    const three = ['ready', 'in-progress', 'archived'].reduce(
      (draft, to) => SEEDED.statuses.reduce((each, from) => setMove(each, from.key, to, false), draft),
      base(),
    );
    expect(lonelySay(three)).toBe('No move leads to To do, In progress or Archived yet.');
    expect(brokenVoice(lonelySay(saved) ?? '')).toEqual([]);
    expect(toldSay(base(), 'ready')).toBe('To do is 2 of 2 in Waiting.');
    expect(toldSay(base(), 'archived')).toBe('Archived is 1 of 1 in the archive.');
    expect([colorName('#64748B'), colorName('#123456')]).toEqual(['Slate', 'Its own colour']);
  });

  test.concurrent('what deleting does and what happened', () => {
    expect(deleteLines(base(), 'ready', 12, 'Backlog')).toEqual([
      '12 tickets move to Backlog.',
      '4 moves end.',
      'The same name brings it back, with history.',
    ]);
    expect(deleteLines(base(), 'ready', 1, 'Backlog')[0]).toBe('1 ticket moves to Backlog.');
    expect(deleteLines(base(), 'in-review', 0, null)).toEqual([
      'The move from In progress to In review ends.',
      'The move from In review to Fix merged ends.',
      'An open pull request moves no ticket any more.',
      'The same name brings it back, with history.',
    ]);
    expect(deleteLines(base(), 'fix-merged', 0, null)).toContain('A merged fix closes its ticket.');
    const second = added(base(), 'done', 'Declined');
    expect(deleteLines(second.draft, 'closed', 0, null)).toContain('The desk closes tickets into Declined.');
    expect(deletedSaid('Testing', 3, 'Backlog')).toBe('Testing is deleted. 3 tickets are in Backlog.');
    expect(deletedSaid('Testing', 1, 'Backlog')).toBe('Testing is deleted. 1 ticket is in Backlog.');
    expect(deletedSaid('Testing', 0, null)).toBe('Testing is deleted.');
  });

  test.concurrent('what a merge lost, and who saved', () => {
    const lost = [
      lostWords({ kind: 'gone', name: 'Testing' }, 'Farah Haddad'),
      lostWords({ kind: 'gone_moves', name: 'Testing' }, null),
      lostWords({ kind: 'twice', name: 'Testing' }, 'Farah Haddad'),
      lostWords({ kind: 'twice', name: 'Testing' }, null),
      lostWords({ kind: 'name', mine: 'Next', theirs: 'Queue' }, 'Farah'),
      lostWords({ kind: 'color', name: 'Next' }, 'Farah'),
      lostWords({ kind: 'meaning', name: 'Next' }, 'Farah'),
      lostWords({ kind: 'start', kept: 'mine' }, 'Farah'),
      lostWords({ kind: 'start', kept: 'theirs' }, 'Farah'),
      lostWords({ kind: 'closing' }, 'Farah'),
      lostWords({ kind: 'order' }, 'Farah'),
    ];

    expect(lost).toEqual([
      'Testing is gone, and your change to it.',
      'Testing is gone, and your moves to it.',
      'Farah added Testing too. Theirs stays.',
      'Both added Testing. Theirs stays.',
      'Your name “Next” replaces “Queue”.',
      'Your colour for Next replaces theirs.',
      'Your choice for Next replaces theirs.',
      'Your start status replaces theirs.',
      'Their start status stays.',
      'Your status for closed tickets replaces theirs.',
      'Your order replaces theirs.',
    ]);
    expect(lost.flatMap(brokenVoice)).toEqual([]);
    expect(conflictSay('Farah Haddad', true)).toBe('Farah saved this first. Your changes are on top.');
    expect(conflictSay(null, false)).toBe('Somebody else saved this first. Nothing of yours is left.');
  });
});
