import { projects } from '@desk/database/schemas/projects.ts';
import { savedBoardViews } from '@desk/database/schemas/saved-board-views.ts';
import { SYSTEM_ACCESS } from '@desk/domain/project-access.ts';
import type { SavedBoardFilters } from '@desk/domain/saved-board-view-input.ts';
import {
  createSavedBoardView,
  deleteSavedBoardView,
  listSavedBoardViews,
  SAVED_BOARD_VIEW_LIMIT,
  type SavedBoardViewDeps,
} from '@desk/domain/saved-board-views.ts';
import { deskDatabaseUrl } from '@desk/resources/drizzle.ts';
import { redactUtility } from '@desk/utilities/redact.ts';
import { createScope, preset } from '@pumped-fn/lite';
import { insertProjects } from '@tests/fixtures/projects.ts';
import { createTestDatabase, insertUser, resolveAuthDeps } from '@tests/foundation.ts';
import { asc, eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';

const DESK_USER_ID = '0190a8c4-3e5b-7c2d-8f10-5a6b7c8d9e0f';

const UNSET: SavedBoardFilters = {
  text: '',
  submitted: false,
  origin: { source: null, project: null },
  assignee: { kind: 'all' },
  label: null,
  severity: null,
  priority: null,
  environment: null,
};

const EVERYTHING: SavedBoardFilters = {
  text: 'timeout',
  submitted: true,
  origin: { source: 'error', project: 'KIOSK' },
  assignee: { kind: 'user', id: DESK_USER_ID, handle: 'alice' },
  label: 'regression',
  severity: 'S1',
  priority: 'P2',
  environment: 'production',
};

const MINE: SavedBoardFilters = { ...UNSET, assignee: { kind: 'me' } };

type Harness = { deps: SavedBoardViewDeps; alice: string; bob: string };

async function withViews(run: (harness: Harness) => Promise<void>): Promise<void> {
  const database = await createTestDatabase('seeded', 'healthcare-de');
  const scope = createScope({ presets: [preset(deskDatabaseUrl, database.url)] });
  try {
    const auth = await resolveAuthDeps(scope);
    const redact = await scope.resolve(redactUtility);
    const alice = await insertUser(auth, { login: 'alice', role: 'admin', verified: true });
    const bob = await insertUser(auth, { login: 'bob', role: 'member', verified: true });
    await run({ deps: { db: auth.db, clock: auth.clock, ids: auth.ids, redact, access: SYSTEM_ACCESS }, alice, bob });
  } finally {
    await scope.dispose();
    await database.dispose();
  }
}

async function stored(deps: SavedBoardViewDeps) {
  return deps.db.select().from(savedBoardViews).orderBy(asc(savedBoardViews.createdAt), asc(savedBoardViews.id));
}

async function saved(deps: SavedBoardViewDeps, userId: string, name: string, filters: SavedBoardFilters = MINE) {
  const result = await createSavedBoardView(deps, { userId, name, filters });
  if (result.status !== 'created') throw new Error(`could not save ${name}: ${result.status}`);
  return result.view;
}

describe('createSavedBoardView and listSavedBoardViews', () => {
  test.concurrent('save a view of all eight filter dimensions and read the same snapshot back', async () => {
    await withViews(async ({ deps, alice }) => {
      const view = await saved(deps, alice, 'Errors of the kiosk', EVERYTHING);

      const listed = await listSavedBoardViews(deps, alice);
      const [row] = await stored(deps);

      expect(listed).toEqual([{ id: view.id, name: 'Errors of the kiosk', filters: EVERYTHING }]);
      expect(row?.userId).toBe(alice);
      expect(row?.createdBy).toBe(alice);
      expect(row?.deletedAt).toBeNull();
    });
  });

  test.concurrent(
    'keeps the kind, the state, the order and the choice of nobody, and stores none of them unset',
    async () => {
      await withViews(async ({ deps, alice }) => {
        const added: SavedBoardFilters = {
          ...UNSET,
          assignee: { kind: 'nobody' },
          kind: 'bug',
          is: 'blocked',
          order: 'often',
        };
        const full = await saved(deps, alice, 'a full one', added);
        const plain = await saved(deps, alice, 'b plain one', { ...MINE, kind: null, is: null, order: null });

        const listed = await listSavedBoardViews(deps, alice);
        const rows = await stored(deps);

        expect(listed).toEqual([
          { id: full.id, name: 'a full one', filters: added },
          { id: plain.id, name: 'b plain one', filters: MINE },
        ]);
        expect(rows[1]?.filters).toEqual(MINE);
      });
    },
  );

  test.concurrent('a view may keep only muted errors; one that hides none is stored without the filter', async () => {
    await withViews(async ({ deps, alice }) => {
      const muted = await saved(deps, alice, 'Muted', { ...UNSET, muted: true });
      const plain = await saved(deps, alice, 'Plain', { ...MINE, muted: false });

      expect(await listSavedBoardViews(deps, alice)).toEqual([
        { id: muted.id, name: 'Muted', filters: { ...UNSET, muted: true } },
        { id: plain.id, name: 'Plain', filters: MINE },
      ]);
    });
  });

  test.concurrent('list shows only the views of the asking user, ordered by name regardless of case', async () => {
    await withViews(async ({ deps, alice, bob }) => {
      await saved(deps, alice, 'beta');
      await saved(deps, alice, 'Alpha');
      await saved(deps, bob, 'Bobs own', EVERYTHING);

      const ofAlice = await listSavedBoardViews(deps, alice);
      const ofBob = await listSavedBoardViews(deps, bob);

      expect(ofAlice.map((view) => view.name)).toEqual(['Alpha', 'beta']);
      expect(ofBob.map((view) => view.name)).toEqual(['Bobs own']);
    });
  });

  test.concurrent('two views may share a name, because the name only labels the snapshot', async () => {
    await withViews(async ({ deps, alice }) => {
      await saved(deps, alice, 'Same');
      await saved(deps, alice, 'Same', EVERYTHING);

      expect((await listSavedBoardViews(deps, alice)).map((view) => view.name)).toEqual(['Same', 'Same']);
    });
  });

  test.concurrent('accept the issue examples: a project with an owner, a ticket key and a plain word', async () => {
    await withViews(async ({ deps, alice }) => {
      const kiosk = await createSavedBoardView(deps, {
        userId: alice,
        name: 'kiosk, assigned to me',
        filters: { ...MINE, origin: { source: null, project: 'KIOSK' } },
      });
      const text = await createSavedBoardView(deps, {
        userId: alice,
        name: 'production, S1 and S2',
        filters: { ...UNSET, text: 'DESK-11', environment: 'production', severity: 'S1' },
      });
      const word = await createSavedBoardView(deps, {
        userId: alice,
        name: 'timeouts',
        filters: { ...UNSET, text: 'timeout' },
      });

      expect([kiosk.status, text.status, word.status]).toEqual(['created', 'created', 'created']);
    });
  });

  test.concurrent('refuse a snapshot that filters nothing and write no row', async () => {
    await withViews(async ({ deps, alice }) => {
      const result = await createSavedBoardView(deps, { userId: alice, name: 'Everything', filters: UNSET });

      expect(result).toEqual({ status: 'no_filters' });
      expect(await stored(deps)).toEqual([]);
    });
  });

  test.concurrent('refuse text the patient-data gate refuses, per field, and write no row', async () => {
    await withViews(async ({ deps, alice }) => {
      const email = 'test@example.invalid';
      const results = await Promise.all([
        createSavedBoardView(deps, { userId: alice, name: email, filters: MINE }),
        createSavedBoardView(deps, { userId: alice, name: 'ok', filters: { ...UNSET, text: email } }),
        createSavedBoardView(deps, { userId: alice, name: 'ok', filters: { ...UNSET, label: email } }),
        createSavedBoardView(deps, { userId: alice, name: 'ok', filters: { ...UNSET, environment: email } }),
        createSavedBoardView(deps, {
          userId: alice,
          name: 'ok',
          filters: { ...UNSET, assignee: { kind: 'user', id: DESK_USER_ID, handle: email } },
        }),
        createSavedBoardView(deps, { userId: alice, name: email, filters: { ...UNSET, text: email } }),
      ]);

      expect(results).toEqual([
        { status: 'text_refused', failures: [{ field: 'name', rule: 'email' }] },
        { status: 'text_refused', failures: [{ field: 'text', rule: 'email' }] },
        { status: 'text_refused', failures: [{ field: 'label', rule: 'email' }] },
        { status: 'text_refused', failures: [{ field: 'environment', rule: 'email' }] },
        { status: 'text_refused', failures: [{ field: 'assignee', rule: 'email' }] },
        {
          status: 'text_refused',
          failures: [
            { field: 'name', rule: 'email' },
            { field: 'text', rule: 'email' },
          ],
        },
      ]);
      expect(await stored(deps)).toEqual([]);
    });
  });
});

describe('the limit of views per user', () => {
  test.concurrent('refuse the view after the limit, count only live views and count each user alone', async () => {
    await withViews(async ({ deps, alice, bob }) => {
      const first = await saved(deps, alice, 'view 0');
      for (let index = 1; index < SAVED_BOARD_VIEW_LIMIT; index += 1) await saved(deps, alice, `view ${index}`);

      const refused = await createSavedBoardView(deps, { userId: alice, name: 'one too many', filters: MINE });
      const other = await createSavedBoardView(deps, { userId: bob, name: 'Bobs first', filters: MINE });
      await deleteSavedBoardView(deps, { userId: alice, id: first.id });
      const freed = await createSavedBoardView(deps, { userId: alice, name: 'room again', filters: MINE });

      expect(refused).toEqual({ status: 'view_limit_reached' });
      expect(other.status).toBe('created');
      expect(freed.status).toBe('created');
      expect(await listSavedBoardViews(deps, alice)).toHaveLength(SAVED_BOARD_VIEW_LIMIT);
    });
  });

  test.concurrent('let exactly one of several simultaneous saves take the last free place', async () => {
    await withViews(async ({ deps, alice }) => {
      for (let index = 1; index < SAVED_BOARD_VIEW_LIMIT; index += 1) await saved(deps, alice, `view ${index}`);

      const results = await Promise.all(
        ['a', 'b', 'c'].map((name) => createSavedBoardView(deps, { userId: alice, name, filters: MINE })),
      );

      expect(results.map((result) => result.status).sort()).toEqual([
        'created',
        'view_limit_reached',
        'view_limit_reached',
      ]);
      expect(await listSavedBoardViews(deps, alice)).toHaveLength(SAVED_BOARD_VIEW_LIMIT);
    });
  });
});

describe('deleteSavedBoardView', () => {
  test.concurrent('soft delete the view, record who and when, and keep the row', async () => {
    await withViews(async ({ deps, alice }) => {
      const view = await saved(deps, alice, 'Gone soon');

      const result = await deleteSavedBoardView(deps, { userId: alice, id: view.id });
      const [row] = await stored(deps);

      expect(result).toEqual({ status: 'deleted' });
      expect(await listSavedBoardViews(deps, alice)).toEqual([]);
      expect(row?.deletedBy).toBe(alice);
      expect(row?.deletedAt).toBeInstanceOf(Date);
    });
  });

  test.concurrent('answer not found the second time and for the view of another user', async () => {
    await withViews(async ({ deps, alice, bob }) => {
      const gone = await saved(deps, alice, 'Gone');
      const kept = await saved(deps, alice, 'Kept');
      await deleteSavedBoardView(deps, { userId: alice, id: gone.id });

      const again = await deleteSavedBoardView(deps, { userId: alice, id: gone.id });
      const foreign = await deleteSavedBoardView(deps, { userId: bob, id: kept.id });

      expect([again, foreign]).toEqual([{ status: 'not_found' }, { status: 'not_found' }]);
      const [keptRow] = await deps.db.select().from(savedBoardViews).where(eq(savedBoardViews.id, kept.id));
      expect(keptRow?.deletedAt).toBeNull();
      expect((await listSavedBoardViews(deps, alice)).map((view) => view.name)).toEqual(['Kept']);
    });
  });
});

describe('a stored snapshot the board can no longer read', () => {
  test.concurrent('is left out of the list, while the other views stay', async () => {
    await withViews(async ({ deps, alice }) => {
      const good = await saved(deps, alice, 'Good');
      const brokenId = deps.ids.generate();
      await deps.db.insert(savedBoardViews).values({
        id: brokenId,
        userId: alice,
        name: 'Broken',
        filters: { text: 5, severity: 'S9' },
        createdAt: deps.clock.nowDate(),
        createdBy: alice,
      });

      const listed = await listSavedBoardViews(deps, alice);

      expect(listed.map((view) => view.id)).toEqual([good.id]);
    });
  });
});

describe('a snapshot stored before the search flag existed', () => {
  test.concurrent('is listed as a live text filter and keeps its other filters', async () => {
    await withViews(async ({ deps, alice }) => {
      const id = deps.ids.generate();
      const {
        submitted: _flag,
        createdBy: _creator,
        muted: _muted,
        kind: _kind,
        is: _is,
        order: _order,
        ...older
      } = EVERYTHING;
      await deps.db.insert(savedBoardViews).values({
        id,
        userId: alice,
        name: 'Older',
        filters: older,
        createdAt: deps.clock.nowDate(),
        createdBy: alice,
      });

      const listed = await listSavedBoardViews(deps, alice);

      expect(listed).toEqual([{ id, name: 'Older', filters: { ...EVERYTHING, submitted: false } }]);
    });
  });
});

describe('saved views under the privacy profiles', () => {
  test.concurrent('a view is checked by the strictest profile among the projects it covers', async () => {
    await withViews(async ({ deps, alice }) => {
      await insertProjects(deps, [{ key: 'OPEN', name: 'open', isDefault: false, repos: [] }]);
      const setPrivacy = (key: string, privacy: 'off' | 'standard') =>
        deps.db.update(projects).set({ privacy }).where(eq(projects.key, key));
      await setPrivacy('OPEN', 'off');
      const create = async (project: string | null, text: string) =>
        (
          await createSavedBoardView(deps, {
            userId: alice,
            name: 'view',
            filters: { ...UNSET, text, origin: { source: null, project } },
          })
        ).status;

      expect(await create('OPEN', 'Erika Mustermann')).toBe('created');
      expect(await create('DESK', 'Erika Mustermann')).toBe('text_refused');
      expect(await create(null, 'Erika Mustermann')).toBe('text_refused');

      await setPrivacy('DESK', 'standard');
      expect(await create(null, 'Erika Mustermann')).toBe('created');
      expect(await create(null, 'DE89370400440532013000')).toBe('text_refused');
      expect(await create('OPEN', 'DE89370400440532013000')).toBe('created');
      expect(await create('OPEN', 'password=hunter2')).toBe('text_refused');

      await setPrivacy('DESK', 'off');
      expect(await create(null, 'DE89370400440532013000')).toBe('created');
      expect(await create(null, 'password=hunter2')).toBe('text_refused');
    });
  });
});
