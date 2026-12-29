import { projects } from '@desk/database/schemas/projects.ts';
import { takeTicketNumber } from '@desk/domain/projects.ts';
import type { DbExecutor, TicketDeps } from '@desk/domain/ticket-context.ts';
import type { DeskDb } from '@desk/resources/drizzle.ts';
import { eq } from 'drizzle-orm';

export type ProjectFixture = {
  key: string;
  name: string;
  isDefault: boolean;
  repos: string[];
  areaLabels?: string[];
  description?: string;
  workRules?: string;
};

export const SHOP_AND_KIOSK: readonly ProjectFixture[] = [
  { key: 'SHOP', name: 'shop', isDefault: true, repos: ['acme/shop'] },
  { key: 'KIOSK', name: 'kiosk', isDefault: false, repos: ['acme/kiosk'] },
];

export async function defaultProjectId(db: DbExecutor): Promise<string> {
  const [row] = await db.select({ id: projects.id }).from(projects).where(eq(projects.isDefault, true));
  if (row === undefined) throw new Error('the test database has no default project');
  return row.id;
}

export function nextTicketKey(db: DeskDb, projectId: string): Promise<{ key: string; number: number }> {
  return db.transaction((tx) => takeTicketNumber(tx, projectId));
}

export async function insertProjects(
  deps: Pick<TicketDeps, 'db' | 'clock' | 'ids'>,
  list: readonly ProjectFixture[] = SHOP_AND_KIOSK,
): Promise<void> {
  const createdAt = deps.clock.nowDate();
  if (list.some((project) => project.isDefault)) await deps.db.update(projects).set({ isDefault: false });
  const taken = new Set(list.flatMap((project) => project.repos));
  for (const held of await deps.db.select({ id: projects.id, repos: projects.repos }).from(projects)) {
    const repos = held.repos.filter((repo) => !taken.has(repo));
    if (repos.length < held.repos.length) await deps.db.update(projects).set({ repos }).where(eq(projects.id, held.id));
  }
  await deps.db
    .insert(projects)
    .values(list.map((project) => ({ ...project, id: deps.ids.generate(), createdAt, createdBy: 'system' })));
}
