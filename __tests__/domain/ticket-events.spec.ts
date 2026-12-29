import {
  bufferTicketEvents,
  createTicketEvents,
  type StatusChangedEvent,
  SYSTEM_JOB_ACTOR,
  type TrackingInputsChangedEvent,
} from '@desk/domain/ticket-context.ts';
import { describe, expect, test } from 'vitest';

const STATUS_EVENT: StatusChangedEvent = {
  ticketId: 't1',
  ticketKey: 'DESK-1',
  from: { id: 's1', key: 'backlog', name: 'Backlog', category: 'open' },
  to: { id: 's2', key: 'closed', name: 'Closed', category: 'done' },
  forced: false,
  actor: SYSTEM_JOB_ACTOR,
  at: '2026-12-14T00:00:00Z',
};

const TRACKING_EVENT: TrackingInputsChangedEvent = {
  ticketId: 't1',
  ticketKey: 'DESK-1',
  actor: SYSTEM_JOB_ACTOR,
  at: '2026-12-14T00:00:00Z',
};

describe('createTicketEvents', () => {
  test.concurrent('delivers each kind to its own listeners and stops delivering after unsubscribe', async () => {
    const events = createTicketEvents({ onListenerError: () => undefined });
    const seen: string[] = [];
    events.onStatusChanged((event) => {
      seen.push(`status ${event.ticketKey}`);
    });
    const unsubscribe = events.onTrackingInputsChanged((event) => {
      seen.push(`tracking ${event.ticketKey}`);
    });

    await events.emitStatusChanged(STATUS_EVENT);
    await events.emitTrackingInputsChanged(TRACKING_EVENT);
    unsubscribe();
    await events.emitTrackingInputsChanged(TRACKING_EVENT);

    expect(seen).toEqual(['status DESK-1', 'tracking DESK-1']);
  });

  test.concurrent(
    'a throwing tracking listener is reported with its event and the next listener still runs',
    async () => {
      const reported: unknown[] = [];
      const events = createTicketEvents({ onListenerError: (_error, event) => reported.push(event) });
      const seen: string[] = [];
      events.onTrackingInputsChanged(() => {
        throw new Error('first fails');
      });
      events.onTrackingInputsChanged(() => {
        seen.push('second ran');
      });

      await events.emitTrackingInputsChanged(TRACKING_EVENT);

      expect(reported).toEqual([TRACKING_EVENT]);
      expect(seen).toEqual(['second ran']);
    },
  );
});

describe('bufferTicketEvents', () => {
  test.concurrent('holds both kinds until flushTo, then delivers them once, status first', async () => {
    const buffer = bufferTicketEvents();
    const target = createTicketEvents({ onListenerError: () => undefined });
    const seen: string[] = [];
    target.onStatusChanged(() => {
      seen.push('status');
    });
    target.onTrackingInputsChanged(() => {
      seen.push('tracking');
    });

    await buffer.emitTrackingInputsChanged(TRACKING_EVENT);
    await buffer.emitStatusChanged(STATUS_EVENT);
    const before = [...seen];
    await buffer.flushTo(target);
    await buffer.flushTo(target);

    expect(before).toEqual([]);
    expect(seen).toEqual(['status', 'tracking']);
  });
});
