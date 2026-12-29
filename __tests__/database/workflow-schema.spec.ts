import { workflowStatuses } from '@desk/database/schemas/workflow-statuses.ts';
import { workflowTransitions } from '@desk/database/schemas/workflow-transitions.ts';
import { deskDatabaseUrl, deskDb } from '@desk/resources/drizzle.ts';
import { dateUtility } from '@desk/utilities/date.ts';
import { idUtility } from '@desk/utilities/id.ts';
import { createScope, preset } from '@pumped-fn/lite';
import { createTestDatabase } from '@tests/foundation.ts';
import { eq } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { describe, expect, test } from 'vitest';

const DESIGN_TRANSITIONS = [
  ['backlog', 'ready'],
  ['ready', 'in-progress'],
  ['in-progress', 'in-review'],
  ['in-review', 'fix-merged'],
  ['in-progress', 'fix-merged'],
  ['fix-merged', 'ready-on-dev'],
  ['ready-on-dev', 'ready-on-staging'],
  ['ready-on-staging', 'closed'],
  ['ready', 'backlog'],
  ['in-progress', 'ready'],
  ['in-review', 'in-progress'],
  ['fix-merged', 'in-review'],
  ['fix-merged', 'in-progress'],
  ['ready-on-dev', 'fix-merged'],
  ['ready-on-staging', 'ready-on-dev'],
  ['backlog', 'closed'],
  ['ready', 'closed'],
  ['in-progress', 'closed'],
  ['in-review', 'closed'],
  ['fix-merged', 'closed'],
  ['ready-on-dev', 'closed'],
  ['closed', 'backlog'],
  ['closed', 'archived'],
  ['archived', 'closed'],
].map(([from, to]) => `${from} -> ${to}`);

describe('seeded workflow', () => {
  test.concurrent('holds exactly the transitions of the neutral workflow', async () => {
    const database = await createTestDatabase('seeded');
    const scope = createScope({ presets: [preset(deskDatabaseUrl, database.url)] });
    try {
      const db = await scope.resolve(deskDb);
      const from = alias(workflowStatuses, 'from_status');
      const to = alias(workflowStatuses, 'to_status');

      const rows = await db
        .select({ from: from.key, to: to.key })
        .from(workflowTransitions)
        .innerJoin(from, eq(workflowTransitions.fromStatusId, from.id))
        .innerJoin(to, eq(workflowTransitions.toStatusId, to.id));

      expect(rows.map((row) => `${row.from} -> ${row.to}`).sort()).toEqual([...DESIGN_TRANSITIONS].sort());
    } finally {
      await scope.dispose();
      await database.dispose();
    }
  });

  test.concurrent('refuses a second live initial status', async () => {
    const database = await createTestDatabase('seeded');
    const scope = createScope({ presets: [preset(deskDatabaseUrl, database.url)] });
    try {
      const db = await scope.resolve(deskDb);
      const clock = await scope.resolve(dateUtility);
      const ids = await scope.resolve(idUtility);

      const insert = db.insert(workflowStatuses).values({
        id: ids.generate(),
        key: 'triage-inbox',
        name: 'Triage inbox',
        position: 7,
        category: 'open',
        color: '#000000',
        isInitial: true,
        createdAt: clock.nowDate(),
        createdBy: 'admin',
      });

      await expect(insert).rejects.toMatchObject({ cause: { code: '23505' } });
    } finally {
      await scope.dispose();
      await database.dispose();
    }
  });

  test.concurrent('refuses a transition from a status to itself and a duplicate transition', async () => {
    const database = await createTestDatabase('seeded');
    const scope = createScope({ presets: [preset(deskDatabaseUrl, database.url)] });
    try {
      const db = await scope.resolve(deskDb);
      const clock = await scope.resolve(dateUtility);
      const ids = await scope.resolve(idUtility);
      const statuses = await db.select({ id: workflowStatuses.id, key: workflowStatuses.key }).from(workflowStatuses);
      const idOf = (key: string): string => statuses.find((status) => status.key === key)?.id ?? '';
      const transition = (fromKey: string, toKey: string) =>
        db.insert(workflowTransitions).values({
          id: ids.generate(),
          fromStatusId: idOf(fromKey),
          toStatusId: idOf(toKey),
          name: 'probe',
          createdAt: clock.nowDate(),
          createdBy: 'admin',
        });

      await expect(transition('backlog', 'backlog')).rejects.toMatchObject({ cause: { code: '23514' } });
      await expect(transition('backlog', 'ready')).rejects.toMatchObject({ cause: { code: '23505' } });
    } finally {
      await scope.dispose();
      await database.dispose();
    }
  });
});
