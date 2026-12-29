import { canSee, type ProjectAccess } from '@desk/domain/project-access.ts';
import { loadProjectRecords } from '@desk/domain/projects.ts';
import type { DbExecutor } from '@desk/domain/ticket-context.ts';
import { formatTicketKey, TYPED_PROJECT_KEY_PATTERN } from '@desk/domain/ticket-key.ts';

export const CONNECTION_LIMIT = 'connectionLimit';

const INVENTED_PROJECT_KEY = 'SHOP';
const EXAMPLE_TICKET_NUMBER = 12;

export type ConnectionProject = { key: string; name: string };

export type ConnectionLimit = { access: ProjectAccess; limited: boolean };

export type Connection = ConnectionLimit & {
  projects: readonly ConnectionProject[];
  limitedTo: ConnectionProject | null;
  exampleProject: string;
  exampleKey: string;
};

export type LimitResult = { status: 'ok'; limit: ConnectionLimit } | { status: 'refused'; message: string };

export type ProjectChoice = { status: 'ok'; key: string | undefined } | { status: 'unknown_project'; keys: string[] };

const refused = (message: string): LimitResult => ({ status: 'refused', message });

export function isConnectionLimit(value: unknown): value is ConnectionLimit {
  return typeof value === 'object' && value !== null && 'access' in value && 'limited' in value;
}

export async function limitConnection(
  db: DbExecutor,
  granted: ProjectAccess,
  typed: string | null,
): Promise<LimitResult> {
  if (typed === null) return { status: 'ok', limit: { access: granted, limited: false } };
  const records = await loadProjectRecords(db, granted);
  const key = TYPED_PROJECT_KEY_PATTERN.test(typed) ? typed.toUpperCase() : null;
  const found = records.find((record) => record.key === key);
  if (found === undefined || !canSee(granted, found.id)) {
    const keys = records.map((record) => record.key).join(', ');
    return refused(
      keys === ''
        ? 'Unknown project in the address; you see no project yet.'
        : `Unknown project in the address. The projects you can name: ${keys}.`,
    );
  }
  return { status: 'ok', limit: { access: { kind: 'projects', projectIds: new Set([found.id]) }, limited: true } };
}

export async function openConnection(db: DbExecutor, limit: ConnectionLimit): Promise<Connection> {
  const projects = (await loadProjectRecords(db, limit.access)).map(({ key, name }) => ({ key, name }));
  const exampleProject = projects[0]?.key ?? INVENTED_PROJECT_KEY;
  return {
    ...limit,
    projects,
    limitedTo: limit.limited ? (projects[0] ?? null) : null,
    exampleProject,
    exampleKey: formatTicketKey(exampleProject, EXAMPLE_TICKET_NUMBER),
  };
}

export function projectKeys(connection: Pick<Connection, 'projects'>): string[] {
  return connection.projects.map((project) => project.key);
}

export function chosenProject(
  connection: Pick<Connection, 'projects'>,
  typed: string | null | undefined,
): ProjectChoice {
  if (typed == null) return { status: 'ok', key: undefined };
  const wanted = typed.toUpperCase();
  const found = connection.projects.find((project) => project.key === wanted);
  return found === undefined
    ? { status: 'unknown_project', keys: projectKeys(connection) }
    : { status: 'ok', key: found.key };
}
