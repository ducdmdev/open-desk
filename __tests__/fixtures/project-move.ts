import { projects } from '@desk/database/schemas/projects.ts';
import { tickets } from '@desk/database/schemas/tickets.ts';
import { type ProjectAccess, SYSTEM_ACCESS } from '@desk/domain/project-access.ts';
import {
  type MoveOrder,
  type MovePreview,
  type MoveResult,
  moveMatchingTickets,
  previewMatchingMove,
} from '@desk/domain/project-move.ts';
import { GITHUB_MIRROR_ACTOR, type TicketActor } from '@desk/domain/ticket-context.ts';
import { createTicket } from '@desk/domain/tickets.ts';
import { holdRepos } from '@tests/fixtures/environments.ts';
import { addShopTwin } from '@tests/fixtures/move-world.ts';
import { insertProjects } from '@tests/fixtures/projects.ts';
import { RELEASE_REPO, type ReleaseHarness, type TicketSeed } from '@tests/fixtures/release-harness.ts';
import { eq } from 'drizzle-orm';

export const KIOSK = 'KIOSK';

export async function shareWithKiosk(h: ReleaseHarness): Promise<void> {
  await h.db
    .update(projects)
    .set({ repoIssues: { [RELEASE_REPO]: 'labelled' }, issueLabels: ['kiosk'] })
    .where(eq(projects.key, KIOSK));
}

export async function addKioskOfShop(
  h: ReleaseHarness,
  options: { environments?: readonly string[] } = {},
): Promise<Record<string, string>> {
  const environmentIds = await addShopTwin(h, { key: KIOSK, name: 'kiosk', ...options });
  await shareWithKiosk(h);
  return environmentIds;
}

export async function addBareKioskOfShop(h: ReleaseHarness): Promise<void> {
  await insertProjects(h.ticketDeps, [{ key: KIOSK, name: 'kiosk', isDefault: false, repos: [] }]);
  await holdRepos(h.db, [RELEASE_REPO], { key: KIOSK });
  await shareWithKiosk(h);
}

export type IssueSeed = Partial<TicketSeed> & {
  number: number;
  title?: string;
  labels?: string[];
  project?: string;
  repo?: string;
};

export async function issueTicket(h: ReleaseHarness, seed: IssueSeed) {
  const { number, labels = ['kiosk'], project = 'DESK', repo = RELEASE_REPO } = seed;
  const created = await createTicket(h.ticketDeps, {
    source: 'github',
    fields: { title: seed.title ?? `Issue ${number}` },
    actor: GITHUB_MIRROR_ACTOR,
    project: { key: project },
    github: {
      repo,
      issueNumber: number,
      issueUrl: `https://github.com/${repo}/issues/${number}`,
      labels,
      updatedAt: h.clock.nowDate(),
    },
  });
  if (created.status !== 'created') throw new Error(`ticket: ${created.status}`);
  return h.adopt(created.ticket.key, { ...seed, status: seed.status ?? 'backlog' });
}

export async function previewFor(
  h: ReleaseHarness,
  options: { project?: string; includeFinished?: boolean; access?: ProjectAccess } = {},
): Promise<MovePreview> {
  const { project = KIOSK, includeFinished = false, access = SYSTEM_ACCESS } = options;
  const result = await previewMatchingMove({ db: h.db, clock: h.clock, access }, { project, includeFinished });
  if (result.status !== 'ok') throw new Error(`preview: ${result.status}`);
  return result.preview;
}

export function orderOf(
  preview: MovePreview,
  actor: TicketActor,
  extra: Partial<Pick<MoveOrder, 'closeTickets'>> = {},
): MoveOrder {
  return {
    project: preview.project.key,
    includeFinished: preview.includeFinished,
    digest: preview.digest,
    closeTickets: false,
    actor,
    ...extra,
  };
}

export function move(h: ReleaseHarness, order: MoveOrder, access: ProjectAccess = SYSTEM_ACCESS): Promise<MoveResult> {
  return moveMatchingTickets({ ...h.ticketDeps, access }, order);
}

export async function projectsOfKeys(h: ReleaseHarness, keys: readonly string[]): Promise<string[]> {
  const rows = await h.db
    .select({ key: tickets.key, project: projects.key })
    .from(tickets)
    .innerJoin(projects, eq(projects.id, tickets.projectId));
  return keys.map((key) => rows.find((row) => row.key === key)?.project ?? 'gone');
}
