import { SavedBoardViewBody } from '@desk/domain/saved-board-view-input.ts';
import type { ApiError, ApiResult, BoardViewFilters, SavedBoardView, Ticket } from '@web/api.ts';
import { type BoardFilter, knownPeople, matches, NO_FILTER, NOBODY, UNASSIGNED } from '@web/board-filter-model.ts';
import {
  type BoardViewsApi,
  describeViewError,
  filterOfView,
  keepView,
  keptAs,
  MAX_VIEW_NAME_LENGTH,
  nameProblem,
  removeView,
  VIEW_LIMIT,
  viewFiltersOf,
  withoutView,
  withView,
} from '@web/board-views-model.ts';
import { ruleMessage } from '@web/new-ticket-model.ts';
import { describe, expect, test } from 'vitest';

const KIOSK = { key: 'kiosk', name: 'Kiosk app' };
const SHOP = { key: 'shop', name: 'Shop' };
const ALICE = { id: '0190a8c4-3e5b-7c2d-8f10-5a6b7c8d9e01', handle: 'alice' };
const BOB = { id: '0190a8c4-3e5b-7c2d-8f10-5a6b7c8d9e02', handle: 'bob' };
const DONE = { key: 'done', name: 'Done', category: 'done' as const, color: '#64748b' };

function ticket(number: number, fields: Partial<Ticket> = {}): Ticket {
  return {
    id: `t-${number}`,
    key: `DESK-${number}`,
    number,
    title: `title ${number}`,
    status: { key: 'backlog', name: 'Backlog', category: 'open', color: '#64748b' },
    project: KIOSK,
    severity: null,
    priority: null,
    assignee: null,
    assignees: [],
    summary: null,
    environments: [],
    evidence: null,
    suspectedRootCause: null,
    component: null,
    reproduction: null,
    suggestedFix: null,
    expectedResult: null,
    confidence: null,
    triageModel: null,
    fingerprintId: null,
    labels: [],
    regressedAt: null,
    githubIssueNumber: null,
    githubIssueUrl: null,
    source: 'desk',
    githubRepo: null,
    githubLabels: [],
    closedAt: null,
    createdAt: '2026-11-13T08:00:00.000Z',
    createdBy: 'user:u1',
    updatedAt: '2026-11-13T08:00:00.000Z',
    updatedBy: 'user:u1',
    ...fields,
  };
}

const POOL: Ticket[] = [
  ticket(1, {
    title: 'Kiosk sync fails',
    assignee: BOB,
    assignees: [BOB],
    environments: ['production'],
    severity: 'S1',
    author: { kind: 'user', userId: BOB.id, handle: BOB.handle },
  }),
  ticket(2, {
    title: 'Upload slow',
    assignee: ALICE,
    assignees: [ALICE],
    environments: ['production'],
    severity: 'S2',
    labels: ['UI'],
    author: { kind: 'user', userId: ALICE.id, handle: ALICE.handle },
  }),
  ticket(3, { title: 'Cache invalidation is late', environments: ['staging'], severity: 'S1' }),
  ticket(4, {
    title: 'Imported crash',
    project: SHOP,
    source: 'github',
    assignee: BOB,
    assignees: [BOB],
    severity: 'S1',
    author: { kind: 'github', userId: BOB.id, handle: BOB.handle, githubLogin: 'bob' },
  }),
  ticket(5, { title: 'Muted and finished', source: 'error', status: DONE, muted: true }),
  ticket(6, { title: 'Totals are wrong', priority: 'P2', summary: 'The checkout breaks.' }),
];

const UNSET: BoardViewFilters = {
  text: '',
  submitted: false,
  origin: { source: null, project: null },
  assignee: { kind: 'all' },
  label: null,
  severity: null,
  priority: null,
  environment: null,
};

const OLD: { name: string; filters: BoardViewFilters; shows: number[] }[] = [
  {
    name: 'mine in kiosk',
    filters: { ...UNSET, origin: { source: null, project: 'kiosk' }, assignee: { kind: 'me' } },
    shows: [1],
  },
  {
    name: 'unassigned in kiosk',
    filters: { ...UNSET, origin: { source: null, project: 'kiosk' }, assignee: { kind: 'none' } },
    shows: [3, 5, 6],
  },
  { name: 'Alice', filters: { ...UNSET, assignee: { kind: 'user', id: ALICE.id, handle: ALICE.handle } }, shows: [2] },
  { name: 'filed by me', filters: { ...UNSET, createdBy: { kind: 'me' } }, shows: [1, 4] },
  {
    name: 'filed by Alice',
    filters: { ...UNSET, createdBy: { kind: 'user', id: ALICE.id, handle: ALICE.handle } },
    shows: [2],
  },
  { name: 'anyone', filters: { ...UNSET, createdBy: { kind: 'all' } }, shows: [1, 2, 3, 4, 5, 6] },
  { name: 'S1 in production', filters: { ...UNSET, environment: 'Production', severity: 'S1' }, shows: [1] },
  { name: 'errors', filters: { ...UNSET, origin: { source: 'error', project: null } }, shows: [5] },
  { name: 'imported', filters: { ...UNSET, origin: { source: 'github', project: null } }, shows: [4] },
  { name: 'desk', filters: { ...UNSET, origin: { source: 'desk', project: null } }, shows: [1, 2, 3, 6] },
  { name: 'muted', filters: { ...UNSET, muted: true }, shows: [5] },
  { name: 'label', filters: { ...UNSET, label: 'ui' }, shows: [2] },
  { name: 'P2', filters: { ...UNSET, priority: 'P2' }, shows: [6] },
  { name: 'typed text', filters: { ...UNSET, text: 'SYNC' }, shows: [1] },
  { name: 'text of the summary', filters: { ...UNSET, text: 'checkout' }, shows: [6] },
  { name: 'a key', filters: { ...UNSET, text: 'desk-3' }, shows: [3] },
];

const NOW = '2026-11-25T08:00:00.000Z';

const known = knownPeople({ people: [], tickets: POOL, views: [], me: { id: BOB.id, handle: BOB.handle } });

function shownBy(filters: BoardViewFilters, meId = BOB.id): number[] {
  const filter = filterOfView(filters, meId);
  return POOL.filter((one) => filters.origin.project === null || one.project.key === filters.origin.project)
    .filter((one) => matches(one, filter, { now: NOW, seesGithub: true, found: null }))
    .map((one) => one.number);
}

function view(id: string, name: string, filters: BoardViewFilters = UNSET): SavedBoardView {
  return { id, name, filters };
}

const FULL: BoardFilter = {
  who: ALICE.id,
  by: BOB.id,
  kind: 'bug',
  is: 'blocked',
  label: 'ui',
  severity: 'S1',
  priority: 'P2',
  environment: 'production',
  muted: true,
  words: 'timeout',
  search: true,
  order: 'often',
};

describe('a view saved before the new board', () => {
  test.concurrent.each(OLD)('"$name" opens as the same tickets', ({ filters, shows }) => {
    expect(shownBy(filters)).toEqual(shows);
  });

  test.concurrent('keeps finished tickets in its unassigned choice, which the choice "Nobody" leaves out', () => {
    const before = filterOfView({ ...UNSET, assignee: { kind: 'none' } }, BOB.id);
    const after = filterOfView({ ...UNSET, assignee: { kind: 'nobody' } }, BOB.id);

    expect([before.who, after.who]).toEqual([UNASSIGNED, NOBODY]);
    expect(shownBy({ ...UNSET, assignee: { kind: 'none' } })).toEqual([3, 5, 6]);
    expect(shownBy({ ...UNSET, assignee: { kind: 'nobody' } })).toEqual([3, 6]);
  });

  test.concurrent('takes what was searched on the server as words to search again', () => {
    const searched = filterOfView({ ...UNSET, text: 'cache invalidation', submitted: true }, BOB.id);
    const typed = filterOfView({ ...UNSET, text: 'cache' }, BOB.id);
    const empty = filterOfView({ ...UNSET, submitted: true }, BOB.id);

    expect([searched.words, searched.search]).toEqual(['cache invalidation', true]);
    expect([typed.words, typed.search]).toEqual(['cache', false]);
    expect([empty.words, empty.search]).toEqual(['', false]);
    expect(searched.order).toBe('urgent');
  });
});

describe('a view of the new board', () => {
  test.concurrent('keeps every filter and the order, and passes the server', () => {
    for (const filter of [FULL, { ...NO_FILTER, who: NOBODY }, { ...NO_FILTER, who: UNASSIGNED, kind: 'filed' }]) {
      const written = viewFiltersOf(filter as BoardFilter, 'SHOP', ALICE.id, known);
      const sent = SavedBoardViewBody.parse({ name: 'kept', filters: written });

      expect(sent.filters).toEqual(written);
      expect(filterOfView(sent.filters, ALICE.id)).toEqual(filter);
    }
  });

  test.concurrent('keeps "me" as me, which is the reader once it is opened', () => {
    const written = viewFiltersOf({ ...NO_FILTER, who: BOB.id, by: BOB.id }, null, BOB.id, known);

    expect(written.assignee).toEqual({ kind: 'me' });
    expect(written.createdBy).toEqual({ kind: 'me' });
    expect(filterOfView(written, ALICE.id)).toMatchObject({ who: ALICE.id, by: ALICE.id });
  });

  test.concurrent('names another person by id and handle, and leaves a creator out of a board of anyone', () => {
    const written = viewFiltersOf({ ...NO_FILTER, who: ALICE.id }, null, BOB.id, known);

    expect(written.assignee).toEqual({ kind: 'user', id: ALICE.id, handle: 'alice' });
    expect(written).not.toHaveProperty('createdBy');
  });

  test.concurrent('writes the old source beside the kind, so a kind reads as before', () => {
    const sources = (['error', 'issue', 'filed', 'bug'] as const).map(
      (kind) => viewFiltersOf({ ...NO_FILTER, kind }, null, BOB.id, known).origin.source,
    );

    expect(sources).toEqual(['error', 'github', 'desk', 'desk']);
  });

  test.concurrent('leaves out what is not filtered and trims the words', () => {
    expect(viewFiltersOf({ ...NO_FILTER, words: '  sync  ' }, null, BOB.id, known)).toEqual({
      ...UNSET,
      text: 'sync',
    });
  });
});

describe('the name of a view', () => {
  const views = [view('v-1', 'Kiosk errors')];

  test.concurrent('is required, at most 80 characters and not twice', () => {
    expect(nameProblem('', views)).toBe('It needs a name.');
    expect(nameProblem('   ', views)).toBe('It needs a name.');
    expect(nameProblem('n'.repeat(MAX_VIEW_NAME_LENGTH + 1), views)).toBe('At most 80 characters.');
    expect(nameProblem(` ${'n'.repeat(MAX_VIEW_NAME_LENGTH)} `, views)).toBeNull();
    expect(nameProblem(' kiosk ERRORS ', views)).toBe('You have a view with this name.');
    expect(nameProblem('Kiosk    errors', views)).toBe('You have a view with this name.');
    expect(nameProblem('Portal errors', views)).toBeNull();
  });

  test.concurrent('is not taken for a 51st view', () => {
    const full = Array.from({ length: VIEW_LIMIT }, (_, index) => view(`v-${index}`, `view ${index}`));

    expect(nameProblem('one more', full)).toBe('You have 50 views. Remove 1 first.');
    expect(nameProblem('one more', full.slice(1))).toBeNull();
  });
});

describe('the view the board shows', () => {
  test.concurrent('is named when every filter, the order and the project are the same', () => {
    const kept = view('v-1', 'S1 here', { ...UNSET, origin: { source: null, project: 'kiosk' }, severity: 'S1' });
    const old = view('v-2', 'Old', { ...UNSET, label: 'ui', assignee: { kind: 'me' } });
    const views = [kept, old];
    const shown = (filter: Partial<BoardFilter>, project: string | null) =>
      keptAs(views, { ...NO_FILTER, ...filter }, project, BOB.id)?.name ?? null;

    expect(shown({ severity: 'S1' }, 'kiosk')).toBe('S1 here');
    expect(shown({ severity: 'S1' }, null)).toBeNull();
    expect(shown({ severity: 'S1', order: 'changed' }, 'kiosk')).toBeNull();
    expect(shown({ severity: 'S2' }, 'kiosk')).toBeNull();
    expect(shown({ label: 'UI', who: BOB.id }, null)).toBe('Old');
  });
});

describe('the list of views after a write', () => {
  test.concurrent('holds a new view in name order whatever the case, and leaves the old list as it was', () => {
    const before = [view('v-1', 'alpha'), view('v-2', 'gamma')];

    expect(withView(before, view('v-3', 'Beta')).map((one) => one.name)).toEqual(['alpha', 'Beta', 'gamma']);
    expect(before.map((one) => one.name)).toEqual(['alpha', 'gamma']);
  });

  test.concurrent('drops a removed view and takes an unknown id as nothing', () => {
    const views = [view('v-1', 'alpha'), view('v-2', 'gamma')];

    expect(withoutView(views, 'v-1').map((one) => one.id)).toEqual(['v-2']);
    expect(withoutView(views, 'v-9').map((one) => one.id)).toEqual(['v-1', 'v-2']);
  });
});

function failed(
  code: string,
  status: number,
  detail?: Extract<ApiError, { kind: 'request_failed' }>['detail'],
): ApiError {
  return { kind: 'request_failed', status, code, ...(detail === undefined ? {} : { detail }) };
}

describe('what a refused view says', () => {
  test.concurrent('says what to do for the refusals the server sends', () => {
    expect(describeViewError(failed('view_limit_reached', 409), 'keep')).toBe('You have 50 views. Remove 1 first.');
    expect(describeViewError(failed('view_not_found', 404), 'remove')).toBe('This view is gone already.');
    expect(describeViewError(failed('desk_tickets_unavailable', 503), 'keep')).toMatch(/cannot keep views/);
    expect(describeViewError({ kind: 'network' }, 'keep')).toContain('The desk does not answer.');
  });

  test.concurrent('names each field the privacy check refused, with its reason', () => {
    const refused = failed('text_refused', 422, {
      gate: [
        { field: 'name', rule: 'email' },
        { field: 'text', rule: 'secret' },
      ],
    });

    expect(describeViewError(refused, 'keep')).toBe(
      `Not kept. Check the name. ${ruleMessage('email')} Check the search text. ${ruleMessage('secret')}`,
    );
  });
});

function fakeViews(reply: { create?: ApiResult<SavedBoardView>; remove?: ApiError } = {}) {
  const calls: { created: unknown[]; removed: string[] } = { created: [], removed: [] };
  const api: BoardViewsApi = {
    createBoardView: async (body) => {
      calls.created.push(body);
      return reply.create ?? { ok: true, data: view('v-new', body.name, body.filters) };
    },
    deleteBoardView: async (id) => {
      calls.removed.push(id);
      return reply.remove === undefined ? { ok: true, data: { deleted: id } } : { ok: false, error: reply.remove };
    },
  };
  return { api, calls };
}

describe('writing a view', () => {
  test.concurrent('never sends a name the dialog refuses', async () => {
    const desk = fakeViews();

    const blank = await keepView(desk.api, ' ', UNSET, []);
    const twice = await keepView(desk.api, 'A', UNSET, [view('v-1', 'a')]);

    expect([blank, twice]).toEqual([
      { ok: false, message: 'It needs a name.' },
      { ok: false, message: 'You have a view with this name.' },
    ]);
    expect(desk.calls.created).toEqual([]);
  });

  test.concurrent('sends the trimmed name, and says the reason of a refusal', async () => {
    const desk = fakeViews();
    const refusing = fakeViews({ create: { ok: false, error: failed('view_limit_reached', 409) } });

    const kept = await keepView(desk.api, '  Mine ', UNSET, []);
    const refused = await keepView(refusing.api, 'Mine', UNSET, []);

    expect(kept).toEqual({ ok: true, value: view('v-new', 'Mine') });
    expect(desk.calls.created).toEqual([{ name: 'Mine', filters: UNSET }]);
    expect(refused).toEqual({ ok: false, message: 'You have 50 views. Remove 1 first.' });
  });

  test.concurrent('removes a view, and takes one that is gone already as removed', async () => {
    const desk = fakeViews();
    const gone = fakeViews({ remove: failed('view_not_found', 404) });
    const broken = fakeViews({ remove: { kind: 'network' } });

    expect(await removeView(desk.api, 'v-1')).toEqual({ ok: true, value: 'v-1' });
    expect(await removeView(gone.api, 'v-1')).toEqual({ ok: true, value: 'v-1' });
    expect(await removeView(broken.api, 'v-1')).toMatchObject({ ok: false });
  });
});
