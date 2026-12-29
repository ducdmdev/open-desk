import { tickets } from '@desk/database/schemas/tickets.ts';
import { SYSTEM_ACCESS } from '@desk/domain/project-access.ts';
import { RELEASE_COMPLETED_FIELD, recordDeployment } from '@desk/domain/release-rollout.ts';
import { liveFixes } from '@desk/domain/ticket-fixes.ts';
import { loadWorkflow, replaceTransitions } from '@desk/domain/workflow.ts';
import { type ReleaseHarness, type SeededTicket, withRelease } from '@tests/fixtures/release-harness.ts';
import { addReleasedStatus } from '@tests/fixtures/released-status.ts';
import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';

const GRACE_MS = 10 * 60_000;
const SEEDED_AT = '2026-11-25T06:00:00.000Z';
const REGRESSED_AT = '2026-11-25T08:30:00.000Z';

function deploy(h: ReleaseHarness, ticket: SeededTicket, environment: string, version: string) {
  return recordDeployment(
    { db: h.db, clock: h.clock, ids: h.auth.ids, access: SYSTEM_ACCESS },
    {
      ticketId: ticket.id,
      environmentId: h.environmentIds[environment] ?? '',
      version,
      deployedAt: h.clock.nowDate(),
      fixIds: ticket.fixIds,
      mode: 'apply',
    },
  );
}

describe('a workflow with no transitions defined', () => {
  test.concurrent(
    'still carries a fixed ticket through dev, staging and production to Released, and reopens it on a regression',
    async () => {
      await withRelease(async (h) => {
        await h.configure({ production: { graceMs: GRACE_MS } });
        await addReleasedStatus(h);
        const cleared = await replaceTransitions(
          { db: h.db, clock: h.clock, ids: h.auth.ids, access: SYSTEM_ACCESS },
          { transitions: [], actor: 'test-admin' },
        );
        expect(cleared.status).toBe('ok');
        expect((await loadWorkflow(h.db)).transitions).toEqual([]);
        await h.addErrorSource('dev-source', { environmentTag: 'dev' });
        await h.addErrorSource('production-source', { environmentTag: 'production' });
        const { key } = await h.ingestOccurrence('dev-source', SEEDED_AT, 'seed');
        const ticket = await h.adopt(key, { status: 'fix-merged', fixes: [{ prNumber: 310 }] });

        const steps: string[] = [];
        for (const [environment, version] of [
          ['dev', '1.116.0'],
          ['staging', '1.116.0'],
          ['production', '1.116.1'],
        ] as const) {
          const outcome = await deploy(h, ticket, environment, version);
          expect(outcome).toMatchObject({ status: 'recorded' });
          steps.push(await h.statusOf(key));
        }

        expect(steps).toEqual(['ready-on-dev', 'ready-on-staging', 'released']);
        expect(await h.historyOf(key, RELEASE_COMPLETED_FIELD)).toEqual([
          { from: null, to: { environment: 'production', version: '1.116.1' }, actorKind: 'system', forced: false },
        ]);
        const [released] = await h.db.select({ closedAt: tickets.closedAt }).from(tickets).where(eq(tickets.key, key));
        expect(released?.closedAt).not.toBeNull();

        h.clock.advance(GRACE_MS * 3);
        const ingested = await h.ingestOccurrence('production-source', REGRESSED_AT, 'again');

        expect(ingested.needsTriage).toEqual([
          { fingerprintId: expect.any(String), ticketKey: key, trigger: 'regression' },
        ]);
        expect(await h.statusOf(key)).toBe('backlog');
        expect(await liveFixes(h.db, ticket.id)).toEqual([]);
        expect(await h.historyOf(key, 'release_regression')).toEqual([
          expect.objectContaining({ to: expect.objectContaining({ environment: 'production', prNumber: 310 }) }),
        ]);
        const [reopened] = await h.db.select({ closedAt: tickets.closedAt }).from(tickets).where(eq(tickets.key, key));
        expect(reopened?.closedAt).toBeNull();
      });
    },
  );
});
