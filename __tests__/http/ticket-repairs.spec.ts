import { recordPoll } from '@desk/domain/environment-polling.ts';
import { SYSTEM_ACCESS } from '@desk/domain/project-access.ts';
import { projectEnvironments } from '@desk/domain/release-environments.ts';
import { type DeskPair, withDeskPair } from '@tests/fixtures/desk-pair.ts';
import { inputOf, saveEnvironments } from '@tests/fixtures/environments.ts';
import { idIn, ticketIn } from '@tests/fixtures/move-world.ts';
import { describe, expect, test } from 'vitest';
import { z } from 'zod';

const Page = z.object({
  ticket: z.looseObject({
    lifecycle: z
      .object({
        environments: z.array(z.looseObject({ key: z.string(), fixed: z.boolean(), lapsed: z.boolean() })),
      })
      .nullable(),
  }),
});

async function environmentsOf(desk: DeskPair, key: string) {
  const answer = await desk.json(`/api/tickets/${key}`, { bearer: desk.memberToken });
  expect(answer.status).toBe(200);
  return Page.parse(answer.body).ticket.lifecycle?.environments ?? [];
}

async function summaryOf(desk: DeskPair, key: string) {
  return (await environmentsOf(desk, key)).map((entry) => [entry.key, entry.fixed]);
}

async function goBack(desk: DeskPair, environment: string): Promise<void> {
  desk.h.clock.advance(60_000);
  await recordPoll(
    { db: desk.h.db, clock: desk.h.clock, ids: desk.h.auth.ids, access: SYSTEM_ACCESS },
    { environmentId: idIn(desk.h.environmentIds, environment), result: { version: '1.0.0', error: null } },
  );
}

async function switchOff(desk: DeskPair): Promise<void> {
  const deps = { ...desk.h.fixDeps, access: SYSTEM_ACCESS };
  const project = await projectEnvironments(deps, 'DESK');
  const saved = await saveEnvironments(
    deps,
    (project?.environments ?? []).map((view) => ({ ...inputOf(view), enabled: false })),
    { project: 'DESK' },
  );
  expect(saved.status).toBe('ok');
}

describe.concurrent('a ticket whose environments are switched off', () => {
  test('keeps what happened on them, and nothing of what did not', async () => {
    await withDeskPair(async (desk) => {
      await desk.h.configure();
      const fixed = await ticketIn(desk.h, 'ready-on-dev', 1);
      const merged = await ticketIn(desk.h, 'fix-merged', 2);

      await switchOff(desk);

      expect(await summaryOf(desk, fixed.key)).toEqual([['dev', true]]);
      expect(await summaryOf(desk, merged.key)).toEqual([]);
    });
  });

  test('raise no alarm on an open ticket whose fix is gone there, and still say it of a closed one', async () => {
    await withDeskPair(async (desk) => {
      await desk.h.configure();
      const open = await ticketIn(desk.h, 'ready-on-dev', 1);
      const closed = await ticketIn(desk.h, 'released', 2);
      await goBack(desk, 'dev');
      await goBack(desk, 'production');

      await switchOff(desk);

      expect(await summaryOf(desk, open.key)).toEqual([]);
      const gone = (await environmentsOf(desk, closed.key)).filter((entry) => entry.lapsed).map((entry) => entry.key);
      expect(gone).toEqual(['dev', 'production']);
    });
  });
});
