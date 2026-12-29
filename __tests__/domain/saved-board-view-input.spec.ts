import {
  BoardFiltersInput,
  hasSavedFilters,
  MAX_BOARD_VIEW_NAME_LENGTH,
  MAX_BOARD_VIEW_TEXT_LENGTH,
  type SavedBoardFilters,
  SavedBoardViewBody,
} from '@desk/domain/saved-board-view-input.ts';
import { idUtility } from '@desk/utilities/id.ts';
import { createScope } from '@pumped-fn/lite';
import { describe, expect, test } from 'vitest';

const DESK_USER_ID = '0190a8c4-3e5b-7c2d-8f10-5a6b7c8d9e0f';
const MAX_ENVIRONMENT_LENGTH = 120;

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
  createdBy: { kind: 'user', id: DESK_USER_ID, handle: 'alice' },
  label: 'regression',
  severity: 'S1',
  priority: 'P2',
  environment: 'production',
};

describe('the filter snapshot of a saved board view', () => {
  test.concurrent('keeps all nine dimensions of the board filters as sent', () => {
    expect(BoardFiltersInput.parse(EVERYTHING)).toEqual(EVERYTHING);
  });

  test.concurrent('trims the text, the facets and the project key', () => {
    const parsed = BoardFiltersInput.parse({
      ...EVERYTHING,
      text: '  DESK-11  ',
      label: ' regression ',
      environment: ' production ',
      origin: { source: null, project: ' KIOSK ' },
    });

    expect(parsed.text).toBe('DESK-11');
    expect(parsed.label).toBe('regression');
    expect(parsed.environment).toBe('production');
    expect(parsed.origin.project).toBe('KIOSK');
  });

  test.concurrent('accepts each assignee choice and refuses a user without an id or a handle', () => {
    for (const assignee of [
      { kind: 'all' },
      { kind: 'me' },
      { kind: 'none' },
      { kind: 'user', id: DESK_USER_ID, handle: 'alice' },
    ]) {
      expect(BoardFiltersInput.safeParse({ ...UNSET, assignee }).success).toBe(true);
    }
    expect(BoardFiltersInput.safeParse({ ...UNSET, assignee: { kind: 'user', id: DESK_USER_ID } }).success).toBe(false);
    expect(BoardFiltersInput.safeParse({ ...UNSET, assignee: { kind: 'user', handle: 'alice' } }).success).toBe(false);
    expect(BoardFiltersInput.safeParse({ ...UNSET, assignee: { kind: 'someone' } }).success).toBe(false);
  });

  test.concurrent('accepts each creator choice, keeps a snapshot without one, and refuses a half choice', () => {
    for (const createdBy of [{ kind: 'all' }, { kind: 'me' }, { kind: 'user', id: DESK_USER_ID, handle: 'alice' }]) {
      expect(BoardFiltersInput.parse({ ...UNSET, createdBy }).createdBy).toEqual(createdBy);
    }
    expect(BoardFiltersInput.parse(UNSET)).not.toHaveProperty('createdBy');
    const refused: unknown[] = [
      { kind: 'none' },
      { kind: 'user', id: DESK_USER_ID },
      { kind: 'user', handle: 'alice' },
      { kind: 'user', id: 'user-1', handle: 'alice' },
      { kind: 'me', id: DESK_USER_ID },
      { kind: 'someone' },
    ];
    expect(refused.map((createdBy) => BoardFiltersInput.safeParse({ ...UNSET, createdBy }).success)).toEqual(
      refused.map(() => false),
    );
  });

  test.concurrent('refuses a shape the board never produces', () => {
    const refused: unknown[] = [
      { ...UNSET, severity: 'S5' },
      { ...UNSET, priority: 'P0' },
      { ...UNSET, origin: { source: 'jira', project: null } },
      { ...UNSET, origin: { source: null, project: 'Not A Key' } },
      { ...UNSET, origin: { source: null, project: 'none' } },
      { ...UNSET, origin: { source: null, project: 'kiosk' } },
      { ...UNSET, label: '' },
      { ...UNSET, environment: '   ' },
      { ...UNSET, assignee: { kind: 'me', id: DESK_USER_ID } },
      { ...UNSET, text: 'x'.repeat(MAX_BOARD_VIEW_TEXT_LENGTH + 1) },
      { ...UNSET, extra: true },
      { text: '' },
    ];

    expect(refused.map((candidate) => BoardFiltersInput.safeParse(candidate).success)).toEqual(
      refused.map(() => false),
    );
  });

  test.concurrent('refuses a null text, because the board holds an empty string for no text', () => {
    expect(BoardFiltersInput.safeParse({ ...UNSET, text: null }).success).toBe(false);
  });

  test.concurrent('reads a snapshot stored before the search flag existed as a live text filter', () => {
    const { submitted: _flag, ...legacy } = EVERYTHING;

    expect(BoardFiltersInput.parse(legacy)).toEqual({ ...EVERYTHING, submitted: false });
    expect(BoardFiltersInput.parse({ ...legacy, submitted: true }).submitted).toBe(true);
  });

  test.concurrent('refuses a search flag that is not a boolean', () => {
    expect(BoardFiltersInput.safeParse({ ...UNSET, submitted: 'yes' }).success).toBe(false);
    expect(BoardFiltersInput.safeParse({ ...UNSET, submitted: null }).success).toBe(false);
  });

  test.concurrent('keeps an environment the error sources and the ingest accept, up to their 120 characters', () => {
    const accepted = ['e'.repeat(101), 'e'.repeat(MAX_ENVIRONMENT_LENGTH)];

    expect(accepted.map((environment) => BoardFiltersInput.parse({ ...UNSET, environment }).environment)).toEqual(
      accepted,
    );
    expect(BoardFiltersInput.safeParse({ ...UNSET, environment: 'e'.repeat(MAX_ENVIRONMENT_LENGTH + 1) }).success).toBe(
      false,
    );
  });

  test.concurrent('keeps the id of a user the desk made, and refuses an id the desk never makes', async () => {
    const scope = createScope();
    try {
      const ids = await scope.resolve(idUtility);
      const made = ids.generate();
      const refused = [
        'user-1',
        '',
        '   ',
        'x'.repeat(64),
        DESK_USER_ID.slice(0, -1),
        `${DESK_USER_ID}0`,
        ` ${DESK_USER_ID}`,
        '0190a8c4-3e5b-4c2d-8f10-5a6b7c8d9e0f',
        '00000000-0000-0000-0000-000000000000',
      ];

      expect(
        BoardFiltersInput.parse({ ...UNSET, assignee: { kind: 'user', id: made, handle: 'alice' } }).assignee,
      ).toEqual({ kind: 'user', id: made, handle: 'alice' });
      expect(
        refused.map(
          (id) => BoardFiltersInput.safeParse({ ...UNSET, assignee: { kind: 'user', id, handle: 'alice' } }).success,
        ),
      ).toEqual(refused.map(() => false));
    } finally {
      await scope.dispose();
    }
  });
});

describe('the fields a view of the new board adds', () => {
  test.concurrent('keeps the kind, the state and the order as sent, and a view without them stays without', () => {
    const added = { ...EVERYTHING, kind: 'bug', is: 'blocked', order: 'often' } as const;

    expect(BoardFiltersInput.parse(added)).toEqual(added);
    for (const field of ['kind', 'is', 'order']) expect(BoardFiltersInput.parse(EVERYTHING)).not.toHaveProperty(field);
  });

  test.concurrent('accepts every kind, state and order of the board and no other', () => {
    const accepted: Record<string, unknown>[] = [
      ...['error', 'bug', 'issue', 'filed'].map((kind) => ({ kind })),
      ...['new', 'failing', 'blocked'].map((state) => ({ is: state })),
      ...['urgent', 'changed', 'often', 'seen'].map((order) => ({ order })),
      { kind: null, is: null, order: null },
    ];
    const refused: Record<string, unknown>[] = [
      { kind: 'feature' },
      { is: 'muted' },
      { order: 'updated' },
      { kind: ['error'] },
      { is: true },
      { order: '' },
    ];

    const passes = (fields: Record<string, unknown>) => BoardFiltersInput.safeParse({ ...UNSET, ...fields }).success;
    expect(accepted.map(passes)).toEqual(accepted.map(() => true));
    expect(refused.map(passes)).toEqual(refused.map(() => false));
  });

  test.concurrent('tells nobody who has an open ticket from no assignee at all', () => {
    expect(BoardFiltersInput.parse({ ...UNSET, assignee: { kind: 'nobody' } }).assignee).toEqual({ kind: 'nobody' });
    expect(BoardFiltersInput.safeParse({ ...UNSET, assignee: { kind: 'nobody', id: DESK_USER_ID } }).success).toBe(
      false,
    );
    expect(BoardFiltersInput.safeParse({ ...UNSET, createdBy: { kind: 'nobody' } }).success).toBe(false);
  });

  test.concurrent('counts the kind and the state as filters of their own, and the order as none', () => {
    const single: SavedBoardFilters[] = [
      { ...UNSET, kind: 'bug' },
      { ...UNSET, is: 'new' },
      { ...UNSET, assignee: { kind: 'nobody' } },
    ];

    expect(single.map(hasSavedFilters)).toEqual(single.map(() => true));
    expect(hasSavedFilters({ ...UNSET, order: 'changed' })).toBe(false);
    expect(hasSavedFilters({ ...UNSET, kind: null, is: null })).toBe(false);
  });
});

describe('the body of a saved view', () => {
  test.concurrent('needs a name and a snapshot, and trims the name', () => {
    const parsed = SavedBoardViewBody.parse({ name: '  kiosk, assigned to me  ', filters: EVERYTHING });

    expect(parsed.name).toBe('kiosk, assigned to me');
    expect(SavedBoardViewBody.safeParse({ filters: EVERYTHING }).success).toBe(false);
    expect(SavedBoardViewBody.safeParse({ name: 'x' }).success).toBe(false);
    expect(SavedBoardViewBody.safeParse({ name: 'x', filters: EVERYTHING, userId: 'other' }).success).toBe(false);
  });

  test.concurrent('refuses a blank name and a name over the limit', () => {
    const tooLong = 'n'.repeat(MAX_BOARD_VIEW_NAME_LENGTH + 1);
    const atLimit = 'n'.repeat(MAX_BOARD_VIEW_NAME_LENGTH);

    expect(SavedBoardViewBody.safeParse({ name: '   ', filters: EVERYTHING }).success).toBe(false);
    expect(SavedBoardViewBody.safeParse({ name: tooLong, filters: EVERYTHING }).success).toBe(false);
    expect(SavedBoardViewBody.safeParse({ name: atLimit, filters: EVERYTHING }).success).toBe(true);
  });
});

describe('whether a snapshot filters anything', () => {
  test.concurrent('is false for the board without filters', () => {
    expect(hasSavedFilters(UNSET)).toBe(false);
    expect(hasSavedFilters({ ...UNSET, createdBy: { kind: 'all' } })).toBe(false);
    expect(hasSavedFilters({ ...UNSET, createdBy: null })).toBe(false);
  });

  test.concurrent('is true when any single dimension is set', () => {
    const single: SavedBoardFilters[] = [
      { ...UNSET, text: 'timeout' },
      { ...UNSET, origin: { source: 'desk', project: null } },
      { ...UNSET, origin: { source: null, project: 'KIOSK' } },
      { ...UNSET, assignee: { kind: 'me' } },
      { ...UNSET, assignee: { kind: 'none' } },
      { ...UNSET, assignee: { kind: 'user', id: DESK_USER_ID, handle: 'alice' } },
      { ...UNSET, createdBy: { kind: 'me' } },
      { ...UNSET, createdBy: { kind: 'user', id: DESK_USER_ID, handle: 'alice' } },
      { ...UNSET, label: 'regression' },
      { ...UNSET, severity: 'S3' },
      { ...UNSET, priority: 'P4' },
      { ...UNSET, environment: 'staging' },
    ];

    expect(single.map(hasSavedFilters)).toEqual(single.map(() => true));
  });
});
