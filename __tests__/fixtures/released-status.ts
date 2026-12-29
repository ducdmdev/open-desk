import { SYSTEM_ACCESS } from '@desk/domain/project-access.ts';
import { recordDeployment } from '@desk/domain/release-rollout.ts';
import type { TicketActor } from '@desk/domain/ticket-context.ts';
import { loadWorkflow, replaceStatuses } from '@desk/domain/workflow.ts';
import type { ReleaseHarness, SeededTicket } from '@tests/fixtures/release-harness.ts';
import { insertUser } from '@tests/foundation.ts';

export const DEPLOYMENTS = [
  ['dev', '1.130.0'],
  ['staging', '1.130.0'],
  ['production', '1.130.1'],
] as const;

export function deploy(
  h: ReleaseHarness,
  ticket: SeededTicket,
  environment: string,
  version: string,
  mode: 'apply' | 'record_only',
) {
  return recordDeployment(
    { db: h.db, clock: h.clock, ids: h.auth.ids, access: SYSTEM_ACCESS },
    {
      ticketId: ticket.id,
      environmentId: h.environmentIds[environment] ?? '',
      version,
      deployedAt: h.clock.nowDate(),
      fixIds: ticket.fixIds,
      mode,
    },
  );
}

export async function shipped(h: ReleaseHarness, prNumber: number): Promise<SeededTicket> {
  const ticket = await h.ticket({ status: 'fix-merged', fixes: [{ prNumber }] });
  for (const [environment, version] of DEPLOYMENTS) await deploy(h, ticket, environment, version, 'apply');
  const status = await h.statusOf(ticket.key);
  if (status !== 'closed') throw new Error(`shipped ticket ${ticket.key} is in ${status}, not closed`);
  return ticket;
}

export async function addReleasedStatus(h: ReleaseHarness): Promise<void> {
  const adminId = await insertUser(h.auth, { login: 'released-admin', role: 'admin' });
  const admin: TicketActor = { kind: 'user', userId: adminId, via: 'api', canForce: true };
  const workflow = await loadWorkflow(h.db);
  const saved = await replaceStatuses(h.ticketDeps, {
    statuses: [
      ...workflow.statuses.map(
        ({ key, name, category, color, isInitial, isTerminal, lifecycleRole, boardVisibility }) => ({
          key,
          name,
          category,
          color,
          isInitial,
          isTerminal,
          lifecycleRole,
          boardVisibility,
        }),
      ),
      {
        key: 'released',
        name: 'Released',
        category: 'done' as const,
        color: '#0f766e',
        isInitial: false,
        isTerminal: true,
        lifecycleRole: 'released' as const,
        boardVisibility: 'archive' as const,
      },
    ],
    actor: admin,
  });
  if (saved.status !== 'ok') throw new Error(`released status: ${saved.status}`);
}
