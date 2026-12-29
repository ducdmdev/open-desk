import { notifications } from '@desk/database/schemas/notifications.ts';
import { tickets } from '@desk/database/schemas/tickets.ts';
import { SYSTEM_ACCESS } from '@desk/domain/project-access.ts';
import { projectEnvironments } from '@desk/domain/release-environments.ts';
import { recordDeployment } from '@desk/domain/release-rollout.ts';
import type { TicketActor } from '@desk/domain/ticket-context.ts';
import { moveTicket, updateFields } from '@desk/domain/tickets.ts';
import { holdRepos, inputOf, saveEnvironments } from '@tests/fixtures/environments.ts';
import { insertProjects } from '@tests/fixtures/projects.ts';
import { RELEASE_REPO, type ReleaseHarness, type SeededTicket } from '@tests/fixtures/release-harness.ts';
import { addKiosk } from '@tests/fixtures/two-projects.ts';
import { insertUser } from '@tests/foundation.ts';
import { asc, eq } from 'drizzle-orm';

export const VERSION = '1.1.0';

export async function adminActor(h: ReleaseHarness, login = 'alice'): Promise<TicketActor> {
  const userId = await insertUser(h.auth, { login, role: 'admin' });
  return { kind: 'user', userId, via: 'api', canForce: true };
}

export async function addShopTwin(
  h: ReleaseHarness,
  options: { key?: string; name?: string; environments?: readonly string[] } = {},
): Promise<Record<string, string>> {
  const key = options.key ?? 'SAME';
  const name = options.name ?? 'same';
  await insertProjects(h.ticketDeps, [{ key, name, isDefault: false, repos: [] }]);
  await holdRepos(h.db, [RELEASE_REPO], { key });
  const desk = await projectEnvironments({ ...h.fixDeps, access: SYSTEM_ACCESS }, 'DESK');
  if (desk === null) throw new Error('no project DESK');
  const wanted = options.environments ?? desk.environments.map((environment) => environment.key);
  const saved = await saveEnvironments(
    { ...h.fixDeps, access: SYSTEM_ACCESS },
    desk.environments
      .filter((environment) => wanted.includes(environment.key))
      .map((environment) => ({
        ...inputOf(environment),
        versionUrl: `https://${key.toLowerCase()}-${environment.key}.example.test/api/config`,
        repo: RELEASE_REPO,
      })),
    { project: key },
  );
  if (saved.status !== 'ok') throw new Error(`${key} environments: ${saved.status}`);
  return Object.fromEntries(saved.environments.map((environment) => [environment.key, environment.id]));
}

export async function addBare(h: ReleaseHarness): Promise<void> {
  await insertProjects(h.ticketDeps, [{ key: 'BARE', name: 'bare', isDefault: false, repos: [] }]);
}

export const TARGETS = {
  SAME: async (h: ReleaseHarness) => {
    await addShopTwin(h);
  },
  KIOSK: async (h: ReleaseHarness) => {
    await addKiosk(h);
  },
  BARE: addBare,
} as const;

export function deployIn(
  h: ReleaseHarness,
  ticket: SeededTicket,
  environmentId: string,
  mode: 'apply' | 'record_only' = 'apply',
) {
  return recordDeployment(
    { ...h.fixDeps, access: SYSTEM_ACCESS },
    {
      ticketId: ticket.id,
      environmentId,
      version: VERSION,
      deployedAt: h.clock.nowDate(),
      fixIds: ticket.fixIds,
      mode,
    },
  );
}

export function idIn(ids: Readonly<Record<string, string>>, environment: string): string {
  return ids[environment] ?? '';
}

export const FROM = [
  'backlog',
  'in-review',
  'fix-merged',
  'ready-on-dev',
  'ready-on-staging',
  'released',
  'closed',
  'archived',
] as const;

export type From = (typeof FROM)[number];

const DEPLOYED_TO: Partial<Record<From, readonly string[]>> = {
  'ready-on-dev': ['dev'],
  'ready-on-staging': ['dev', 'staging'],
  released: ['dev', 'staging', 'production'],
};

const FIRST_STATUS: Partial<Record<From, string>> = {
  'ready-on-dev': 'fix-merged',
  'ready-on-staging': 'fix-merged',
  released: 'fix-merged',
  archived: 'closed',
};

export async function ticketIn(h: ReleaseHarness, from: From, prNumber: number): Promise<SeededTicket> {
  const ticket = await h.ticket({ status: FIRST_STATUS[from] ?? from, fixes: [{ prNumber }] });
  for (const environment of DEPLOYED_TO[from] ?? []) await deployIn(h, ticket, idIn(h.environmentIds, environment));
  if (from === 'archived') {
    await moveTicket(h.ticketDeps, {
      key: ticket.key,
      to: 'archived',
      force: true,
      comment: null,
      actor: { kind: 'system', userId: null, via: 'job', canForce: true },
    });
  }
  return ticket;
}

export async function moveTo(h: ReleaseHarness, key: string, project: string, actor: TicketActor) {
  const result = await updateFields(h.ticketDeps, { key, patch: { project }, actor });
  if (result.status !== 'updated') throw new Error(`move ${key}: ${result.status}`);
  return result.ticket;
}

export async function closedAtOf(h: ReleaseHarness, key: string): Promise<string | null> {
  const [row] = await h.db.select({ closedAt: tickets.closedAt }).from(tickets).where(eq(tickets.key, key));
  return row?.closedAt?.toISOString() ?? null;
}

export async function toldAbout(h: ReleaseHarness, ticketId: string) {
  return h.db
    .select({
      to: notifications.recipientUserId,
      by: notifications.actorUserId,
      kind: notifications.kind,
      status: notifications.statusName,
    })
    .from(notifications)
    .where(eq(notifications.ticketId, ticketId))
    .orderBy(asc(notifications.createdAt), asc(notifications.id));
}

export async function observed(h: ReleaseHarness, key: string) {
  return {
    status: await h.statusOf(key),
    comments: await h.commentsOf(key),
    statusMoves: (await h.historyOf(key, 'status')).map((move) => `${move.from} > ${move.to} by ${move.actorKind}`),
  };
}
