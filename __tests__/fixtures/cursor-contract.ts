import type { CursorView } from '@desk/domain/error-sources.ts';
import type { CursorStore } from '@desk/scan/cursor.ts';
import type { DateUtility } from '@desk/utilities/date.ts';
import { expect } from 'vitest';

export type CursorSubject = {
  clock: DateUtility;
  store: CursorStore;
  views(errorSourceKey: string): Promise<CursorView[]>;
};

export type CursorSubjectRun = (run: (subject: CursorSubject) => Promise<void>) => Promise<void>;

export type CursorContractCase = { name: string; check: (subject: CursorSubject) => Promise<void> };

export const CURSOR_CONTRACT: readonly CursorContractCase[] = [
  {
    name: 'a cursor nobody wrote is a first scan',
    check: async ({ store }) => {
      expect(await store.load('dev', 'logs')).toEqual({ watermarkAt: null, seenKeys: [] });
    },
  },

  {
    name: 'advance stores the watermark and the seen keys, and the next advance replaces the keys',
    check: async ({ store, clock }) => {
      const at = (iso: string) => clock.parseIso(iso);
      await store.advance('dev', 'logs', {
        watermarkAt: at('2026-11-13T08:10:00Z'),
        seenKeys: ['1:a'],
        at: at('2026-11-13T08:10:01Z'),
      });
      const first = await store.load('dev', 'logs');
      expect(first.watermarkAt?.toString()).toBe('2026-11-13T08:10:00Z');
      expect(first.seenKeys).toEqual(['1:a']);

      await store.advance('dev', 'logs', {
        watermarkAt: at('2026-11-13T08:20:00Z'),
        seenKeys: ['2:b', '3:c'],
        at: at('2026-11-13T08:20:01Z'),
      });
      const second = await store.load('dev', 'logs');
      expect(second.watermarkAt?.toString()).toBe('2026-11-13T08:20:00Z');
      expect(second.seenKeys).toEqual(['2:b', '3:c']);
    },
  },

  {
    name: 'the watermark never moves backwards',
    check: async ({ store, clock }) => {
      const at = (iso: string) => clock.parseIso(iso);
      await store.advance('dev', 'logs', {
        watermarkAt: at('2026-11-13T08:10:00Z'),
        seenKeys: ['1:a'],
        at: at('2026-11-13T08:10:01Z'),
      });
      await store.advance('dev', 'logs', {
        watermarkAt: at('2026-11-13T08:00:00Z'),
        seenKeys: ['2:b'],
        at: at('2026-11-13T08:11:00Z'),
      });
      const kept = await store.load('dev', 'logs');
      expect(kept.watermarkAt?.toString()).toBe('2026-11-13T08:10:00Z');
      expect(kept.seenKeys).toEqual(['2:b']);
    },
  },

  {
    name: 'an advance without a watermark keeps the stored one, and on a fresh cursor stores none',
    check: async ({ store, clock }) => {
      const at = (iso: string) => clock.parseIso(iso);
      await store.advance('dev', 'logs', { watermarkAt: null, seenKeys: ['1:a'], at: at('2026-11-13T08:09:00Z') });
      expect(await store.load('dev', 'logs')).toEqual({ watermarkAt: null, seenKeys: ['1:a'] });

      await store.advance('dev', 'logs', {
        watermarkAt: at('2026-11-13T08:10:00Z'),
        seenKeys: ['1:a'],
        at: at('2026-11-13T08:10:01Z'),
      });
      await store.advance('dev', 'logs', { watermarkAt: null, seenKeys: ['3:c'], at: at('2026-11-13T08:12:00Z') });
      const kept = await store.load('dev', 'logs');
      expect(kept.watermarkAt?.toString()).toBe('2026-11-13T08:10:00Z');
      expect(kept.seenKeys).toEqual(['3:c']);
    },
  },

  {
    name: 'recordError keeps the watermark and the seen keys and stores the code and the time',
    check: async ({ store, clock, views }) => {
      const at = (iso: string) => clock.parseIso(iso);
      await store.advance('dev', 'logs', {
        watermarkAt: at('2026-11-13T08:10:00Z'),
        seenKeys: ['1:a'],
        at: at('2026-11-13T08:10:01Z'),
      });
      await store.recordError('dev', 'logs', { error: 'victoria_http_error_500', at: at('2026-11-13T08:13:00Z') });

      const kept = await store.load('dev', 'logs');
      expect(kept.watermarkAt?.toString()).toBe('2026-11-13T08:10:00Z');
      expect(kept.seenKeys).toEqual(['1:a']);
      expect(await views('dev')).toEqual([
        {
          source: 'logs',
          watermarkAt: '2026-11-13T08:10:00Z',
          lastRunAt: '2026-11-13T08:13:00Z',
          lastError: 'victoria_http_error_500',
          seenKeys: 1,
        },
      ]);
    },
  },

  {
    name: 'an error code longer than 200 characters is truncated to 200',
    check: async ({ store, clock, views }) => {
      await store.recordError('dev', 'logs', { error: 'e'.repeat(250), at: clock.parseIso('2026-11-13T08:13:00Z') });
      expect((await views('dev'))[0]?.lastError).toBe('e'.repeat(200));
    },
  },

  {
    name: 'the next advance clears the recorded error and stamps its own time',
    check: async ({ store, clock, views }) => {
      const at = (iso: string) => clock.parseIso(iso);
      await store.recordError('dev', 'logs', { error: 'victoria_network_error', at: at('2026-11-13T08:13:00Z') });
      await store.advance('dev', 'logs', {
        watermarkAt: at('2026-11-13T08:14:00Z'),
        seenKeys: [],
        at: at('2026-11-13T08:14:30Z'),
      });
      expect(await views('dev')).toEqual([
        {
          source: 'logs',
          watermarkAt: '2026-11-13T08:14:00Z',
          lastRunAt: '2026-11-13T08:14:30Z',
          lastError: null,
          seenKeys: 0,
        },
      ]);
    },
  },

  {
    name: 'an error on a source that was never read leaves an empty cursor with the error',
    check: async ({ store, clock, views }) => {
      await store.recordError('dev', 'traces', {
        error: 'victoria_network_error',
        at: clock.parseIso('2026-11-13T08:13:00Z'),
      });
      expect(await store.load('dev', 'traces')).toEqual({ watermarkAt: null, seenKeys: [] });
      expect(await views('dev')).toEqual([
        {
          source: 'traces',
          watermarkAt: null,
          lastRunAt: '2026-11-13T08:13:00Z',
          lastError: 'victoria_network_error',
          seenKeys: 0,
        },
      ]);
    },
  },

  {
    name: 'error sources and scan sources keep separate cursors',
    check: async ({ store, clock, views }) => {
      const at = (iso: string) => clock.parseIso(iso);
      await store.advance('dev', 'traces', {
        watermarkAt: at('2026-11-13T08:30:00Z'),
        seenKeys: ['t:1'],
        at: at('2026-11-13T08:30:01Z'),
      });
      await store.advance('dev', 'logs', {
        watermarkAt: at('2026-11-13T08:10:00Z'),
        seenKeys: ['l:1'],
        at: at('2026-11-13T08:10:01Z'),
      });
      await store.advance('other', 'logs', {
        watermarkAt: at('2026-11-13T08:20:00Z'),
        seenKeys: ['o:1'],
        at: at('2026-11-13T08:20:01Z'),
      });

      expect((await store.load('dev', 'logs')).seenKeys).toEqual(['l:1']);
      expect((await store.load('dev', 'traces')).seenKeys).toEqual(['t:1']);
      expect((await store.load('other', 'logs')).watermarkAt?.toString()).toBe('2026-11-13T08:20:00Z');
      expect(await store.load('other', 'traces')).toEqual({ watermarkAt: null, seenKeys: [] });
      expect((await views('dev')).map((view) => view.source)).toEqual(['logs', 'traces']);
      expect((await views('other')).map((view) => view.source)).toEqual(['logs']);
    },
  },

  {
    name: 'a watermark keeps millisecond precision',
    check: async ({ store, clock }) => {
      await store.advance('dev', 'logs', {
        watermarkAt: clock.parseIso('2026-11-13T08:10:00.123456789Z'),
        seenKeys: [],
        at: clock.parseIso('2026-11-13T08:10:01Z'),
      });
      expect((await store.load('dev', 'logs')).watermarkAt?.toString()).toBe('2026-11-13T08:10:00.123Z');
    },
  },
];
