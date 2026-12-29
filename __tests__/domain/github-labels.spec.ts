import { tickets } from '@desk/database/schemas/tickets.ts';
import { environmentOfLabel, sanitizedGithubLabels, storeGithubLabels } from '@desk/domain/github-labels.ts';
import { SYSTEM_ACCESS } from '@desk/domain/project-access.ts';
import { createTicketEvents, SYSTEM_JOB_ACTOR } from '@desk/domain/ticket-context.ts';
import { createTicket } from '@desk/domain/tickets.ts';
import { deskDatabaseUrl } from '@desk/resources/drizzle.ts';
import { redactUtility } from '@desk/utilities/redact.ts';
import { createScope, preset } from '@pumped-fn/lite';
import { silentLog } from '@tests/fixtures/log.ts';
import { createTestDatabase, resolveAuthDeps } from '@tests/foundation.ts';
import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';

const FIRST = new Date('2026-12-10T08:00:00.000Z');
const SECOND = new Date('2026-12-10T08:05:00.000Z');
const THIRD = new Date('2026-12-10T08:10:00.000Z');

async function withTicket(
  run: (input: { db: Awaited<ReturnType<typeof resolveAuthDeps>>['db']; id: string }) => Promise<void>,
) {
  const database = await createTestDatabase('seeded');
  const scope = createScope({ presets: [preset(deskDatabaseUrl, database.url)] });
  try {
    const auth = await resolveAuthDeps(scope);
    const made = await createTicket(
      {
        db: auth.db,
        clock: auth.clock,
        ids: auth.ids,
        events: createTicketEvents({ onListenerError: () => undefined }),
        access: SYSTEM_ACCESS,
      },
      { source: 'github', fields: { title: 'mirrored' }, actor: SYSTEM_JOB_ACTOR },
    );
    if (made.status !== 'created') throw new Error(made.status);
    await run({ db: auth.db, id: made.ticket.id });
  } finally {
    await scope.dispose();
    await database.dispose();
  }
}

describe('storeGithubLabels', () => {
  test.concurrent('keeps whichever write carries the newer GitHub time, in either order', async () => {
    await withTicket(async ({ db, id }) => {
      const newer = await db.transaction((tx) => storeGithubLabels(tx, id, ['hotfix'], SECOND));
      const older = await db.transaction((tx) => storeGithubLabels(tx, id, ['bug'], FIRST));
      const latest = await db.transaction((tx) => storeGithubLabels(tx, id, ['bug', 'hotfix'], THIRD));

      expect(newer).toEqual({ applied: true, labelsChanged: true });
      expect(older).toEqual({ applied: false, labelsChanged: false });
      expect(latest).toEqual({ applied: true, labelsChanged: true });
      const [row] = await db.select().from(tickets).where(eq(tickets.id, id));
      expect(row).toMatchObject({ githubLabels: ['bug', 'hotfix'], githubUpdatedAt: THIRD });
    });
  });

  test.concurrent('moves only the time when the labels are the same, and nothing for the same time', async () => {
    await withTicket(async ({ db, id }) => {
      await db.transaction((tx) => storeGithubLabels(tx, id, ['bug'], FIRST));

      const later = await db.transaction((tx) => storeGithubLabels(tx, id, ['bug'], SECOND));
      const again = await db.transaction((tx) => storeGithubLabels(tx, id, ['bug'], SECOND));

      expect(later).toEqual({ applied: true, labelsChanged: false });
      expect(again).toEqual({ applied: true, labelsChanged: false });
      const [row] = await db.select().from(tickets).where(eq(tickets.id, id));
      expect(row).toMatchObject({ githubLabels: ['bug'], githubUpdatedAt: SECOND });
    });
  });

  test.concurrent('applies nothing to a ticket that is gone', async () => {
    await withTicket(async ({ db }) => {
      expect(await db.transaction((tx) => storeGithubLabels(tx, 'missing', ['bug'], FIRST))).toEqual({
        applied: false,
        labelsChanged: false,
      });
    });
  });
});

describe('sanitizedGithubLabels', () => {
  test.concurrent('sorts, drops duplicates and drops a name that sanitises to nothing', async () => {
    const scope = createScope();
    try {
      const redact = await scope.resolve(redactUtility);

      const labels = sanitizedGithubLabels({ redact: redact.forProfile('healthcare-de'), log: silentLog }, [
        'hotfix',
        'bug',
        'bug',
        '\u200b',
      ]);

      expect(labels).toEqual(['bug', 'hotfix']);
    } finally {
      await scope.dispose();
    }
  });
});

describe('environmentOfLabel', () => {
  test.concurrent.each([
    ['env:dev', 'dev'],
    ['ENV:Dev', 'dev'],
    ['env:Staging', 'staging'],
    ['env:eu-west.1', 'eu-west.1'],
  ])('reads the environment of the label %j as %j', (name, environment) => {
    expect(environmentOfLabel(name)).toBe(environment);
  });

  test.concurrent.each(['backend', 'environment:dev', 'env', 'env:', 'env:a b', 'env:12345678', 'xenv:dev'])(
    'the label %j names no environment',
    (name) => {
      expect(environmentOfLabel(name)).toBeNull();
    },
  );
});
