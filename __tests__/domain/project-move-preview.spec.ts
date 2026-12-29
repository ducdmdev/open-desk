import { SYSTEM_ACCESS } from '@desk/domain/project-access.ts';
import { createProject } from '@desk/domain/projects.ts';
import { previewProjectMove } from '@desk/domain/release-follow.ts';
import {
  createTicketEvents,
  SYSTEM_JOB_ACTOR,
  type TicketActor,
  type TicketDeps,
} from '@desk/domain/ticket-context.ts';
import { createTicket } from '@desk/domain/tickets.ts';
import { deskDatabaseUrl } from '@desk/resources/drizzle.ts';
import { createScope, preset } from '@pumped-fn/lite';
import { createTestDatabase, insertUser, resolveAuthDeps } from '@tests/foundation.ts';
import { describe, expect, test } from 'vitest';

async function withDesk(run: (deps: TicketDeps) => Promise<void>): Promise<void> {
  const database = await createTestDatabase('seeded');
  const scope = createScope({ presets: [preset(deskDatabaseUrl, database.url)] });
  try {
    const auth = await resolveAuthDeps(scope);
    const deps: TicketDeps = {
      db: auth.db,
      clock: auth.clock,
      ids: auth.ids,
      events: createTicketEvents({ onListenerError: () => undefined }),
      access: SYSTEM_ACCESS,
    };
    const adminId = await insertUser(auth, { login: 'alice', role: 'admin' });
    const admin: TicketActor = { kind: 'user', userId: adminId, via: 'ui', canForce: true };
    for (const [key, name, privacy] of [
      ['CARE', 'Care portal', 'healthcare-de'],
      ['SHOP', 'Online shop', 'standard'],
    ] as const) {
      const made = await createProject(deps, { key, name, privacy }, admin);
      if (made.status !== 'created') throw new Error(made.status);
    }
    await run(deps);
  } finally {
    await scope.dispose();
    await database.dispose();
  }
}

async function errorTicket(deps: TicketDeps, message: string): Promise<string> {
  const made = await createTicket(deps, {
    source: 'error',
    fields: {
      title: message,
      evidence: { excerpt: message, errorCode: null, exceptionType: 'KeyError', traceIds: [] },
    },
    project: { key: 'SHOP' },
    actor: SYSTEM_JOB_ACTOR,
  });
  if (made.status !== 'created') throw new Error(made.status);
  return made.ticket.key;
}

describe('what a move to a stricter project does to a title', () => {
  test.concurrent('says when the headline will be hidden in part, and only then', async () => {
    await withDesk(async (deps) => {
      const quoted = await errorTicket(deps, "KeyError: 'price'");
      const plain = await errorTicket(deps, 'KeyError: the price is missing');
      const preview = (key: string, project: string) => previewProjectMove(deps, { key, project });

      expect(await preview(quoted, 'CARE')).toMatchObject({ status: 'ok', stricter: true, retitled: true });
      expect(await preview(plain, 'CARE')).toMatchObject({ status: 'ok', stricter: true, retitled: false });
      expect(await preview(quoted, 'DESK')).toMatchObject({ status: 'ok', stricter: false, retitled: false });
      expect(await preview(quoted, 'SHOP')).toMatchObject({ status: 'ok', retitled: false });
    });
  });
});
