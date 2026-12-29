import type { AuthDeps } from '@desk/domain/auth.ts';
import { SYSTEM_ACCESS } from '@desk/domain/project-access.ts';
import type { AttachmentDeps } from '@desk/domain/ticket-attachments.ts';
import { type DbExecutor, SYSTEM_JOB_ACTOR, type TicketActor } from '@desk/domain/ticket-context.ts';
import { createTicket } from '@desk/domain/tickets.ts';
import { deskDatabaseUrl } from '@desk/resources/drizzle.ts';
import { redactUtility } from '@desk/utilities/redact.ts';
import { createScope, preset } from '@pumped-fn/lite';
import { createFakeAttachmentStore, type FakeAttachmentStore } from '@tests/fixtures/fake-attachment-store.ts';
import { createTestDatabase, insertUser, resolveAuthDeps } from '@tests/foundation.ts';

export type AttachmentDesk = {
  auth: AuthDeps;
  store: FakeAttachmentStore;
  deps: AttachmentDeps;
  userId: string;
  actor: TicketActor;
  otherUserId: string;
  otherActor: TicketActor;
  ticketKey: string;
  databaseUrl: string;
  newTicket(title: string): Promise<string>;
};

export type TransactionFault = 'fail-before' | 'fail-after' | 'rolled-back';

const ROLLED_BACK = new Error('connection reset before the commit');

export function withTransactionFaults(db: DbExecutor, plan: Record<number, TransactionFault>): DbExecutor {
  let calls = 0;
  return new Proxy(db, {
    get(target, property) {
      const value = Reflect.get(target, property, target);
      if (property !== 'transaction') return typeof value === 'function' ? value.bind(target) : value;
      return async (...args: unknown[]) => {
        calls += 1;
        const fault = plan[calls];
        if (fault === 'fail-before') throw new Error('connection reset before the transaction ran');
        if (fault === 'rolled-back') {
          const [work, ...rest] = args;
          if (typeof work !== 'function') throw new Error('transaction without a callback');
          return value.call(
            target,
            async (tx: unknown) => {
              await work(tx);
              throw ROLLED_BACK;
            },
            ...rest,
          );
        }
        const result = await value.apply(target, args);
        if (fault === 'fail-after') throw new Error('connection reset after the commit');
        return result;
      };
    },
  });
}

export function withUpdateFaults(db: DbExecutor, failing: readonly number[]): DbExecutor {
  let calls = 0;
  return new Proxy(db, {
    get(target, property) {
      const value = Reflect.get(target, property, target);
      if (property !== 'update') return typeof value === 'function' ? value.bind(target) : value;
      return (...args: unknown[]) => {
        calls += 1;
        if (failing.includes(calls)) throw new Error('connection reset before the update ran');
        return value.apply(target, args);
      };
    },
  });
}

export type Pause = { reached: Promise<void>; release(): void; wait(): Promise<void> };

export function pause(): Pause {
  const state: { arrive: () => void; let: () => void } = { arrive: () => undefined, let: () => undefined };
  const reached = new Promise<void>((resolve) => {
    state.arrive = resolve;
  });
  const released = new Promise<void>((resolve) => {
    state.let = resolve;
  });
  return {
    reached,
    release: () => state.let(),
    wait: async () => {
      state.arrive();
      await released;
    },
  };
}

export type AttachmentDeskOptions = { maxBytes?: number; perTicket?: number };

export async function withAttachmentDesk(
  run: (desk: AttachmentDesk) => Promise<void>,
  options: AttachmentDeskOptions = {},
): Promise<void> {
  const database = await createTestDatabase('seeded', 'healthcare-de');
  const scope = createScope({ presets: [preset(deskDatabaseUrl, database.url)] });
  try {
    const auth = await resolveAuthDeps(scope);
    const redact = await scope.resolve(redactUtility);
    const store = createFakeAttachmentStore();
    const userId = await insertUser(auth, { login: 'alice', role: 'member' });
    const otherUserId = await insertUser(auth, { login: 'bob', role: 'admin' });
    const humanActor = (id: string): TicketActor => ({ kind: 'user', userId: id, via: 'api', canForce: false });
    const ticketDeps = {
      db: auth.db,
      clock: auth.clock,
      ids: auth.ids,
      events: {
        onStatusChanged: () => () => undefined,
        emitStatusChanged: async () => undefined,
        onTrackingInputsChanged: () => () => undefined,
        emitTrackingInputsChanged: async () => undefined,
      },
      access: SYSTEM_ACCESS,
    };
    const newTicket = async (title: string): Promise<string> => {
      const created = await createTicket(ticketDeps, {
        source: 'desk',
        fields: { title, summary: `${title} summary`, severity: 'S3', environments: ['dev'] },
        actor: SYSTEM_JOB_ACTOR,
      });
      if (created.status !== 'created') throw new Error(`seed ticket failed: ${created.status}`);
      return created.ticket.key;
    };
    const ticketKey = await newTicket('a ticket that holds attachments');
    await run({
      auth,
      store,
      deps: {
        db: auth.db,
        clock: auth.clock,
        ids: auth.ids,
        store,
        limits: { maxBytes: options.maxBytes ?? 1_048_576, perTicket: options.perTicket ?? 5 },
        redact,
        access: SYSTEM_ACCESS,
      },
      userId,
      actor: humanActor(userId),
      otherUserId,
      otherActor: humanActor(otherUserId),
      ticketKey,
      databaseUrl: database.url,
      newTicket,
    });
  } finally {
    await scope.dispose();
    await database.dispose();
  }
}
