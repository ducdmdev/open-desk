import type { TrackedEnvironment, Workflow, WorkflowStatus } from '@web/api.ts';
import { groupsOf } from '@web/board-groups-model.ts';
import {
  addStatus,
  allows,
  broken,
  canStart,
  changed,
  type Draft,
  deleteBlocked,
  deleteTargets,
  draftOf,
  endOf,
  everywhere,
  type Facts,
  finalKeys,
  meaningsOf,
  moveTo,
  PLACES,
  placeOf,
  removeNew,
  requestOf,
  STATUS_LIMIT,
  STATUS_PALETTE,
  setCounted,
  setEnd,
  setEverywhere,
  setMeaning,
  setMove,
  setRow,
  setStart,
  shift,
  slugKey,
  statusesIn,
  statusOf,
  update,
  usesOf,
} from '@web/workflow-model.ts';
import { describe, expect, test } from 'vitest';
import { FACTS, SEEDED, status, USES, workflow } from './workflow-world.ts';

const draft = () => draftOf(SEEDED);

function environment(project: string, key: string, statusKey: string | null): TrackedEnvironment {
  const name = `${key.slice(0, 1).toUpperCase()}${key.slice(1)}`;
  return {
    id: `${project}-${key}`,
    project,
    key,
    name,
    position: 0,
    versionField: 'version',
    repo: '',
    isClosing: statusKey === null,
    statusKey,
    graceMs: 0,
    pollIntervalMs: 0,
    enabled: true,
  };
}

const keys = (next: Draft) => next.statuses.map((each) => each.key);

const places = (next: Draft) =>
  Object.fromEntries(PLACES.map(({ key }) => [key, statusesIn(next, key).map((each) => each.key)]));

function done(edit: ReturnType<typeof moveTo>): Draft {
  if (!edit.ok) throw new Error(`refused: ${edit.refusal.rule}`);
  return edit.draft;
}

const refused = (edit: ReturnType<typeof moveTo>) => (edit.ok ? null : [edit.key, edit.refusal.rule]);

const shape = (next: Draft, key: string) => {
  const found = statusOf(next, key);
  return found === undefined ? null : [placeOf(found), found.category, found.visibility, found.role];
};

describe('the places of the statuses', () => {
  test.concurrent('every status stands where the board groups it, or only in the archive', () => {
    const board = groupsOf(SEEDED, [], null);

    const found = places(draft());

    for (const group of board) expect(found[group.key]).toEqual(group.columns.map((column) => column.status.key));
    expect(found.archive).toEqual(['archived']);
  });

  test.concurrent('an open status whose role puts it on the way stands there, as on the board', () => {
    const odd = workflow([
      status('backlog', { category: 'open', isInitial: true }),
      status('merged', { category: 'open', lifecycleRole: 'fix_merged' }),
      status('closed', { category: 'done' }),
    ]);

    expect(places(draftOf(odd))).toMatchObject({ waiting: ['backlog'], way: ['merged'], done: ['closed'] });
  });

  test.concurrent('a status without role or visibility in the answer means nothing and stands on the board', () => {
    const legacy: Workflow = {
      statuses: [
        {
          id: 's1',
          key: 'legacy',
          name: 'Legacy',
          position: 0,
          category: 'open',
          color: '#000000',
          isInitial: true,
          isTerminal: false,
        },
      ],
      transitions: [],
      revision: 'rev-1',
    };

    expect(draftOf(legacy).statuses[0]).toMatchObject({ role: null, visibility: 'column' });
    expect(broken(draftOf(legacy), draftOf(legacy))).toBeNull();
  });

  test.concurrent('the draft lists the places in board order, each by position', () => {
    const mixed = workflow([
      status('closed', { category: 'done', position: 0 }),
      status('doing', { position: 1 }),
      status('backlog', { category: 'open', isInitial: true, position: 2 }),
      status('later', { category: 'open', position: 3 }),
    ]);

    expect(keys(draftOf(mixed))).toEqual(['backlog', 'later', 'doing', 'closed']);
    expect(changed(draftOf(mixed), draftOf(mixed))).toBe(false);
  });
});

describe('moving a status to a place', () => {
  test.concurrent('the place says the category, and the way back restores what was saved', () => {
    const away = done(moveTo(draft(), 'in-review', 'waiting', null, FACTS));
    const back = done(moveTo(away, 'in-review', 'work', null, FACTS));

    expect(shape(away, 'in-review')).toEqual(['waiting', 'open', 'column', null]);
    expect(shape(back, 'in-review')).toEqual(['work', 'active', 'column', 'in_review']);
    expect(shape(done(moveTo(draft(), 'ready', 'work', null, FACTS)), 'ready')).toEqual([
      'work',
      'active',
      'column',
      null,
    ]);
    expect(shape(done(moveTo(draft(), 'ready', 'done', null, FACTS)), 'ready')).toEqual([
      'done',
      'done',
      'column',
      null,
    ]);
    expect(shape(done(moveTo(draft(), 'ready', 'archive', null, FACTS)), 'ready')).toEqual([
      'archive',
      'done',
      'archive',
      null,
    ]);
  });

  test.concurrent('a status put on the way takes merged fixes, or runs on environments when another takes them', () => {
    const free = done(setMeaning(draft(), 'fix-merged', 'deployed', FACTS));

    expect(statusOf(done(moveTo(free, 'ready', 'way', null, FACTS)), 'ready')?.role).toBe('fix_merged');
    expect(statusOf(done(moveTo(draft(), 'ready', 'way', null, FACTS)), 'ready')?.role).toBe('deployed');
  });

  test.concurrent('within its place only the order changes, before another or at the end', () => {
    const before = done(moveTo(draft(), 'ready-on-staging', 'way', 'fix-merged', FACTS));
    const end = done(moveTo(draft(), 'fix-merged', 'way', null, FACTS));

    expect(places(before).way).toEqual(['ready-on-staging', 'fix-merged', 'ready-on-dev']);
    expect(places(end).way).toEqual(['ready-on-dev', 'ready-on-staging', 'fix-merged']);
    expect(statusOf(before, 'ready-on-staging')?.role).toBe('deployed');
  });

  test.concurrent('where new tickets start stays open and on the board', () => {
    for (const place of ['way', 'done', 'archive'] as const) {
      expect(refused(moveTo(draft(), 'backlog', place, null, FACTS))).toEqual(['backlog', 'initial']);
    }
    expect(refused(moveTo(draft(), 'backlog', 'work', null, FACTS))).toBeNull();
  });

  test.concurrent('a status that environments use stays on the way', () => {
    const edit = moveTo(draft(), 'ready-on-dev', 'work', null, FACTS);

    expect(edit).toEqual({
      ok: false,
      key: 'ready-on-dev',
      refusal: { rule: 'environments', uses: USES['ready-on-dev'] },
    });
    expect(refused(setMeaning(draft(), 'ready-on-dev', 'fix_merged', FACTS))).toEqual(['ready-on-dev', 'environments']);
  });

  test.concurrent('the last status that closes tickets stays in Done while releases move them', () => {
    expect(refused(moveTo(draft(), 'closed', 'work', null, FACTS))).toEqual(['closed', 'close_target']);
    expect(refused(moveTo(draft(), 'closed', 'archive', null, FACTS))).toEqual(['closed', 'close_target']);

    const second = addStatus(draft(), 'done', FACTS);
    if (!second.ok) throw new Error('refused');

    expect(refused(moveTo(second.draft, 'closed', 'work', null, FACTS))).toBeNull();
  });

  test.concurrent('tickets whose release nobody follows keep a status off the way', () => {
    const facts: Facts = { ...FACTS, untracked: { 'in-progress': ['SHOP-6', 'SHOP-9'] } };

    expect(moveTo(draft(), 'in-progress', 'way', null, facts)).toEqual({
      ok: false,
      key: 'in-progress',
      refusal: { rule: 'untracked', tickets: ['SHOP-6', 'SHOP-9'] },
    });
    expect(refused(moveTo(draft(), 'in-progress', 'waiting', null, facts))).toBeNull();
  });

  test.concurrent('in the archive a status keeps the choice whether its tickets count as closed', () => {
    const open = setCounted(draft(), 'archived', false, FACTS);

    expect(shape(open, 'archived')).toEqual(['archive', 'active', 'archive', null]);
    expect(shape(setCounted(open, 'archived', true, FACTS), 'archived')).toEqual(['archive', 'done', 'archive', null]);
    expect(setCounted(draft(), 'ready', true, FACTS)).toEqual(draft());
  });

  test.concurrent('live fixes go to the archive only, and leaving it drops them', () => {
    const live = done(setMeaning(done(moveTo(draft(), 'ready', 'archive', null, FACTS)), 'ready', 'released', FACTS));

    expect(shape(live, 'ready')).toEqual(['archive', 'done', 'archive', 'released']);
    expect(shape(done(moveTo(live, 'ready', 'done', null, FACTS)), 'ready')).toEqual(['done', 'done', 'column', null]);
  });

  test.concurrent('arrow steps go through a place and into the next one, empty places included', () => {
    const last = done(shift(draft(), 'ready', 1, FACTS));
    const review = done(shift(draft(), 'in-review', -1, FACTS));

    expect(places(last)).toMatchObject({ waiting: ['backlog'], work: ['ready', 'in-progress', 'in-review'] });
    expect(places(review).work).toEqual(['in-review', 'in-progress']);
    expect(shift(draft(), 'backlog', -1, FACTS)).toEqual({ ok: true, draft: draft() });
    expect(shift(draft(), 'archived', 1, FACTS)).toEqual({ ok: true, draft: draft() });

    const sparse = draftOf(
      workflow([
        status('backlog', { category: 'open', isInitial: true }),
        status('solo', { category: 'open' }),
        status('closed', { category: 'done' }),
      ]),
    );
    const facts: Facts = { ...FACTS, base: sparse };
    const walked = done(shift(done(shift(sparse, 'solo', 1, facts)), 'solo', 1, facts));
    const start = done(shift(done(shift(sparse, 'solo', -1, facts)), 'backlog', 1, facts));

    expect(places(walked)).toMatchObject({ work: [], way: ['solo'] });
    expect(places(start)).toMatchObject({ waiting: ['solo'], work: ['backlog'] });
    expect(refused(shift(start, 'backlog', 1, facts))).toEqual(['backlog', 'initial']);
  });
});

describe('what a status is for in releases', () => {
  test.concurrent('each place offers what can be right there, and keeps what it holds', () => {
    const offered = (key: string, next = draft()) => {
      const found = statusOf(next, key);
      return found === undefined ? null : meaningsOf(found);
    };

    expect(offered('backlog')).toEqual([]);
    expect(offered('in-progress')).toEqual([null, 'in_review']);
    expect(offered('fix-merged')).toEqual(['fix_merged', 'deployed']);
    expect(offered('closed')).toEqual([]);
    expect(offered('archived')).toEqual([null, 'released']);
    const odd = draftOf(
      workflow([
        status('backlog', { category: 'open', isInitial: true }),
        status('asked', { category: 'open', lifecycleRole: 'in_review' }),
        status('closed', { category: 'done' }),
      ]),
    );
    expect(offered('asked', odd)).toEqual([null, 'in_review']);
  });

  test.concurrent('a meaning only one status can have moves over to it', () => {
    const merged = done(setMeaning(draft(), 'ready-on-staging', 'fix_merged', { ...FACTS, uses: {} }));
    const review = done(setMeaning(draft(), 'in-progress', 'in_review', FACTS));

    expect([statusOf(merged, 'ready-on-staging')?.role, statusOf(merged, 'fix-merged')?.role]).toEqual([
      'fix_merged',
      'deployed',
    ]);
    expect([statusOf(review, 'in-progress')?.role, statusOf(review, 'in-review')?.role]).toEqual(['in_review', null]);
  });

  test.concurrent('the status that loses its meaning has to be able to lose it', () => {
    const facts: Facts = { ...FACTS, uses: {}, untracked: { 'fix-merged': ['SHOP-4'] } };

    expect(refused(setMeaning(draft(), 'ready-on-staging', 'fix_merged', facts))).toEqual(['fix-merged', 'untracked']);
  });

  test.concurrent('live fixes need an empty status that is closed and in the archive', () => {
    const facts: Facts = { ...FACTS, tickets: { archived: 3 } };

    expect(setMeaning(draft(), 'archived', 'released', facts)).toEqual({
      ok: false,
      key: 'archived',
      refusal: { rule: 'occupied', count: 3 },
    });
    expect(shape(done(setMeaning(draft(), 'archived', 'released', FACTS)), 'archived')).toEqual([
      'archive',
      'done',
      'archive',
      'released',
    ]);
  });

  test.concurrent('where new tickets start takes no meaning', () => {
    const inWork = done(moveTo(draft(), 'backlog', 'work', null, FACTS));

    expect(refused(setMeaning(inWork, 'backlog', 'in_review', FACTS))).toEqual(['backlog', 'initial']);
  });

  test.concurrent('a meaning needs a status that closes tickets', () => {
    const bare = draftOf(workflow([status('todo', { category: 'open', isInitial: true }), status('doing')]));

    expect(refused(setMeaning(bare, 'doing', 'in_review', { ...FACTS, base: bare }))).toEqual([
      'doing',
      'no_close_target',
    ]);
    expect(refused(moveTo(bare, 'doing', 'way', null, { ...FACTS, base: bare }))).toEqual(['doing', 'no_close_target']);
  });
});

describe('adding and taking away', () => {
  test.concurrent('a new status stands in its place, unsaved, with a colour no other has', () => {
    const added = PLACES.map(({ key }) => {
      const result = addStatus(draft(), key, FACTS);
      if (!result.ok) throw new Error('refused');
      return { result, found: statusOf(result.draft, result.key) };
    });

    expect(added.map(({ found }) => found && [found.saved, found.name, placeOf(found), found.role])).toEqual([
      [false, '', 'waiting', null],
      [false, '', 'work', null],
      [false, '', 'way', 'deployed'],
      [false, '', 'done', null],
      [false, '', 'archive', null],
    ]);
    const first = added[0]?.found;
    expect(draft().statuses.map((each) => each.color)).not.toContain(first?.color);
  });

  test.concurrent('new keys of the page never meet, and a desk has at most 50 statuses', () => {
    let next = draft();
    const made: string[] = [];
    while (next.statuses.length < STATUS_LIMIT) {
      const result = addStatus(next, 'waiting', FACTS);
      if (!result.ok) throw new Error('refused');
      made.push(result.key);
      next = result.draft;
    }

    expect(new Set(made).size).toBe(made.length);
    expect(addStatus(next, 'waiting', FACTS)).toEqual({ ok: false, key: null, refusal: { rule: 'too_many' } });
    expect(STATUS_PALETTE).toHaveLength(12);
  });

  test.concurrent('only a new status is taken away at once, with its moves and the start it had', () => {
    const added = addStatus(draft(), 'work', FACTS);
    if (!added.ok) throw new Error('refused');
    const wired = setMove(setStart(added.draft, added.key), 'backlog', added.key, true);

    const removed = done(removeNew(wired, added.key, FACTS));

    expect(removed).toEqual(draft());
    expect(removeNew(wired, 'ready', FACTS)).toEqual({ ok: true, draft: wired });
  });
});

describe('the start and the end of a ticket', () => {
  test.concurrent('new tickets start on an open status that no release moves them to', () => {
    expect(
      draft()
        .statuses.filter(canStart)
        .map((each) => each.key),
    ).toEqual(['backlog', 'ready', 'in-progress']);
    expect(
      setStart(draft(), 'ready')
        .statuses.filter((each) => each.initial)
        .map((each) => each.key),
    ).toEqual(['ready']);
    expect(setStart(draft(), 'closed')).toEqual(draft());
    expect(setStart(draft(), 'in-review')).toEqual(draft());
  });

  test.concurrent('tickets close into the first marked status of Done, and only one is marked', () => {
    const two = addStatus(draft(), 'done', FACTS);
    if (!two.ok) throw new Error('refused');

    expect(endOf(two.draft)?.key).toBe('closed');
    const moved = setEnd(two.draft, two.key);
    expect(endOf(moved)?.key).toBe(two.key);
    expect(statusOf(moved, 'closed')?.terminal).toBe(false);
    expect(statusOf(moved, 'archived')?.terminal).toBe(true);
    expect(setEnd(draft(), 'archived')).toEqual(draft());
  });
});

describe('the moves', () => {
  test.concurrent('one move, a whole row, or all of them; unticking all brings back the saved ones', () => {
    const one = setMove(draft(), 'ready', 'closed', false);
    expect(allows(one, 'ready', 'closed')).toBe(false);
    expect(setMove(draft(), 'ready', 'ready', true)).toEqual(draft());

    const row = setRow(draft(), 'ready', true);
    expect(draft().statuses.filter((to) => allows(row, 'ready', to.key))).toHaveLength(8);

    const all = setEverywhere(draft(), true, draft());
    expect(everywhere(all)).toBe(true);
    expect(all.moves).toHaveLength(72);
    expect(setEverywhere(all, false, draft())).toEqual(draft());
    expect(setEverywhere(all, false, all).moves).toEqual([]);
  });
});

describe('what a save sends', () => {
  test.concurrent('an edit counts, its way back does not, and neither do spaces around or inside a name', () => {
    expect(changed(draft(), draft())).toBe(false);
    expect(changed(draft(), update(draft(), 'ready', { name: ' To do ' }))).toBe(false);
    expect(changed(draft(), update(draft(), 'ready', { name: 'To   do' }))).toBe(false);
    expect(changed(draft(), update(draft(), 'ready', { name: 'Queue' }))).toBe(true);
    expect(changed(draft(), setMove(draft(), 'ready', 'closed', false))).toBe(true);
    const away = done(moveTo(draft(), 'ready', 'done', null, FACTS));
    expect(changed(draft(), done(moveTo(away, 'ready', 'waiting', null, FACTS)))).toBe(false);
  });

  test.concurrent('the keys of new statuses come from their names, a deleted one comes back', () => {
    const gone = [
      { key: 'testing', name: 'Testing' },
      { key: 'qa', name: 'Quality' },
    ];
    let next = draft();
    const made: string[] = [];
    for (const name of ['Ready for QA!', 'Ready', 'Quality', 'Testing', 'quality']) {
      const result = addStatus(next, 'waiting', FACTS);
      if (!result.ok) throw new Error('refused');
      made.push(result.key);
      next = update(result.draft, result.key, { name });
    }

    const final = finalKeys(next, gone);

    expect(made.map((key) => final.get(key))).toEqual(['ready-for-qa', 'ready-2', 'qa', 'testing', 'quality']);
  });

  test.concurrent('a key is lower case, dashed and at most 64 characters', () => {
    expect(slugKey('Ready  for -- QA')).toBe('ready-for-qa');
    expect(slugKey('--x--')).toBe('x');
    expect(slugKey('Über')).toBe('ber');
    expect(slugKey('a'.repeat(80))).toHaveLength(64);
    expect(slugKey('é')).toBe('');
  });

  test.concurrent('the request has trimmed names, final keys and moves without names', () => {
    const added = addStatus(draft(), 'waiting', FACTS);
    if (!added.ok) throw new Error('refused');
    const named = setMove(update(added.draft, added.key, { name: ' Triage ' }), 'backlog', added.key, true);

    const request = requestOf('rev-1', named, []);

    expect(request.revision).toBe('rev-1');
    expect(request.statuses[2]).toEqual({
      key: 'triage',
      name: 'Triage',
      category: 'open',
      color: expect.any(String),
      isInitial: false,
      isTerminal: false,
      lifecycleRole: null,
      boardVisibility: 'column',
    });
    expect(request.transitions).toContainEqual({ from: 'backlog', to: 'triage' });
    expect(request.transitions.every((move) => !('name' in move))).toBe(true);
    expect(request.transitions).toHaveLength(SEEDED.transitions.length + 1);
  });

  test.concurrent('a name is asked for, and every rule of the server holds with its status', () => {
    const brokenOf = (next: Draft) => broken(next, draft());
    const named = (name: string) => brokenOf(update(draft(), 'ready', { name }));

    expect(named('  ')).toEqual({ key: 'ready', field: 'name', rule: 'name_missing' });
    expect(named('x'.repeat(65))).toEqual({ key: 'ready', field: 'name', rule: 'name_long' });
    expect(named('!!!')).toBeNull();
    const fresh = addStatus(draft(), 'waiting', FACTS);
    if (!fresh.ok) throw new Error('refused');
    expect(brokenOf(update(fresh.draft, fresh.key, { name: '!!!' }))).toEqual({
      key: fresh.key,
      field: 'name',
      rule: 'name_unspelled',
    });
    expect(brokenOf(draft())).toBeNull();
    expect(brokenOf({ statuses: [], moves: [] })).toEqual({ key: null, field: null, rule: 'empty' });
    expect(brokenOf(update(draftOf(workflow([status('only', { category: 'open' })])), 'only', {}))).toMatchObject({
      rule: 'initial_count',
    });
    const live = done(moveTo(draft(), 'ready', 'archive', null, FACTS));
    expect(brokenOf(done(setMeaning(live, 'ready', 'released', FACTS)))).toBeNull();

    const bad = (fields: Partial<WorkflowStatus>[], base: Workflow = SEEDED) =>
      brokenOf(
        draftOf({
          ...base,
          statuses: base.statuses.map((each, index) => ({ ...each, ...fields[index] })),
        }),
      );
    expect(bad([{}, { isInitial: true }])).toEqual({ key: 'ready', field: null, rule: 'initial_count' });
    expect(bad([{}, {}, {}, {}, { lifecycleRole: 'fix_merged' }, { lifecycleRole: 'fix_merged' }])).toEqual({
      key: 'ready-on-dev',
      field: null,
      rule: 'fix_merged_count',
    });
    expect(bad([{}, {}, { lifecycleRole: 'in_review' }])).toMatchObject({ rule: 'in_review_count' });
    expect(bad([{}, {}, {}, {}, {}, {}, {}, { lifecycleRole: 'deployed' }])).toMatchObject({
      key: 'closed',
      rule: 'lifecycle_on_done',
    });
    expect(bad([{}, { lifecycleRole: 'released' }])).toMatchObject({ rule: 'released_not_done' });
    expect(bad([{}, {}, {}, {}, {}, {}, {}, {}, { lifecycleRole: 'released', boardVisibility: 'column' }])).toEqual({
      key: 'archived',
      field: null,
      rule: 'released_must_archive',
    });
    expect(bad([{}, {}, {}, {}, {}, {}, {}, { boardVisibility: 'archive' }, { lifecycleRole: null }])).toMatchObject({
      rule: 'close_target_missing',
    });
    expect(bad([{ lifecycleRole: 'in_review' }, {}, {}, { lifecycleRole: null }])).toEqual({
      key: 'backlog',
      field: null,
      rule: 'initial_invalid',
    });
  });
});

describe('a name another status has', () => {
  const twice = { field: 'name', rule: 'duplicate_name' };

  test.concurrent('is refused for a new and for a renamed status, upper and lower case alike', () => {
    const fresh = addStatus(draft(), 'waiting', FACTS);
    if (!fresh.ok) throw new Error('refused');

    expect(broken(update(draft(), 'ready', { name: ' BACKLOG ' }), draft())).toEqual({ key: 'ready', ...twice });
    expect(broken(update(draft(), 'ready', { name: 'In   review' }), draft())).toEqual({ key: 'ready', ...twice });
    expect(broken(update(fresh.draft, fresh.key, { name: 'closed' }), draft())).toEqual({ key: fresh.key, ...twice });
    const both = update(update(draft(), 'ready', { name: 'Next' }), 'closed', { name: 'next' });
    expect(broken(both, draft())).toEqual({ key: 'closed', ...twice });
  });

  test.concurrent('does not stop a desk that has two already from saving', () => {
    const base = update(draft(), 'ready', { name: 'Backlog' });

    expect(broken(base, base)).toBeNull();
    expect(broken(update(base, 'ready', { name: 'BACKLOG' }), base)).toBeNull();
    expect(broken(update(base, 'in-progress', { name: 'Working' }), base)).toBeNull();
    expect(broken(update(base, 'ready', { name: 'Queue' }), base)).toBeNull();
  });
});

describe('which environments use a status', () => {
  test.concurrent('are named with their project, by project name', () => {
    const environments = [
      environment('SHOP', 'staging', 'ready-on-staging'),
      environment('KIOSK', 'dev', 'ready-on-dev'),
      environment('SHOP', 'dev', 'ready-on-dev'),
      environment('SHOP', 'production', null),
    ];
    const names = new Map([['SHOP', 'Online shop']]);

    const uses = usesOf(environments, (key) => names.get(key) ?? key);

    expect(Object.keys(uses).sort()).toEqual(['ready-on-dev', 'ready-on-staging']);
    expect(uses['ready-on-dev']?.map((each) => [each.projectName, each.environment, each.environmentKey])).toEqual([
      ['KIOSK', 'Dev', 'dev'],
      ['Online shop', 'Dev', 'dev'],
    ]);
  });
});

describe('deleting a saved status', () => {
  test.concurrent('where new tickets start, what environments use and the last closing one stay', () => {
    expect(deleteBlocked(draft(), 'backlog', FACTS)?.rule).toBe('initial');
    expect(deleteBlocked(draft(), 'ready-on-dev', FACTS)?.rule).toBe('environments');
    expect(deleteBlocked(draft(), 'closed', FACTS)?.rule).toBe('close_target');
    expect(deleteBlocked(draft(), 'ready', FACTS)).toBeNull();
  });

  test.concurrent('its tickets go to a status that means nothing to releases', () => {
    expect(deleteTargets(draft(), 'ready').map((each) => each.key)).toEqual([
      'backlog',
      'in-progress',
      'closed',
      'archived',
    ]);
  });
});
