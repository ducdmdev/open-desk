import { environmentVersions } from '@desk/database/schemas/environment-versions.ts';
import { projects } from '@desk/database/schemas/projects.ts';
import { type MissingField, releaseEnvironments } from '@desk/database/schemas/release-environments.ts';
import { noteEpisode } from '@desk/domain/environment-episodes.ts';
import { type ProjectAccess, visibleProjects, visibleRecords } from '@desk/domain/project-access.ts';
import { actorLabel, type DbExecutor, SYSTEM_JOB_ACTOR } from '@desk/domain/ticket-context.ts';
import type { DateUtility } from '@desk/utilities/date.ts';
import type { IdUtility } from '@desk/utilities/id.ts';
import { type PrivacyProfile, redactRules } from '@desk/utilities/redact.ts';
import { and, asc, eq, isNotNull, isNull } from 'drizzle-orm';

export type PollTarget = {
  id: string;
  project: string;
  key: string;
  name: string;
  position: number;
  repo: string;
  versionUrl: string;
  versionField: string;
  pollIntervalMs: number;
  lastPolledAt: Date | null;
  lastPollError: string | null;
  lastVersion: string | null;
};

export type ReportedVersions = { frontend: string | null; backend: string | null };

export type VersionSource = { id: string; versionUrl: string; versionField: string };

export type EnvironmentReader = {
  readNow(access: ProjectAccess, source: VersionSource): Promise<{ status: 'read' | 'changed' | 'busy' }>;
};

export type PollResult = {
  version: string | null;
  error: string | null;
  missing?: MissingField | undefined;
  reported?: ReportedVersions;
};

type PollDeps = { db: DbExecutor; clock: DateUtility; ids: IdUtility; access: ProjectAccess };

export async function listPollTargets(
  db: DbExecutor,
  access: ProjectAccess,
  projectId?: string,
): Promise<PollTarget[]> {
  const rows = await db
    .select({ row: releaseEnvironments, project: projects.key })
    .from(releaseEnvironments)
    .innerJoin(projects, eq(projects.id, releaseEnvironments.projectId))
    .where(
      and(
        isNull(releaseEnvironments.deletedAt),
        isNull(projects.deletedAt),
        visibleProjects(access),
        eq(releaseEnvironments.enabled, true),
        isNotNull(releaseEnvironments.versionUrl),
        projectId === undefined ? undefined : eq(releaseEnvironments.projectId, projectId),
      ),
    )
    .orderBy(asc(releaseEnvironments.position), asc(releaseEnvironments.key));
  return rows.flatMap(({ row, project }) =>
    row.versionUrl === null
      ? []
      : [
          {
            id: row.id,
            project,
            key: row.key,
            name: row.name,
            position: row.position,
            repo: row.repo,
            versionUrl: row.versionUrl,
            versionField: row.versionField,
            pollIntervalMs: row.pollIntervalMs,
            lastPolledAt: row.lastPolledAt,
            lastPollError: row.lastPollError,
            lastVersion: row.lastVersion,
          },
        ],
  );
}

export function isPollDue(clock: DateUtility, target: PollTarget): boolean {
  return target.lastPolledAt === null || clock.nowMs() >= target.lastPolledAt.getTime() + target.pollIntervalMs;
}

export function keptFieldNames(missing: MissingField, privacy: PrivacyProfile | null): MissingField {
  const rules = redactRules.forProfile(privacy);
  const found = missing.found.filter((name) => rules.isClean(name));
  return found.length === missing.found.length ? missing : { ...missing, found, more: true };
}

async function missingToKeep(
  db: DbExecutor,
  environmentId: string,
  missing: MissingField | undefined,
): Promise<MissingField | null> {
  if (missing === undefined) return null;
  const [owner] = await db
    .select({ privacy: projects.privacy })
    .from(releaseEnvironments)
    .innerJoin(projects, eq(projects.id, releaseEnvironments.projectId))
    .where(eq(releaseEnvironments.id, environmentId));
  return keptFieldNames(missing, owner?.privacy ?? null);
}

export async function recordPoll(
  deps: PollDeps,
  input: { environmentId: string; result: PollResult; polled?: { url: string; field: string } },
): Promise<{ stored: boolean; firstSeenAt: Date | null }> {
  const now = deps.clock.nowDate();
  const by = actorLabel(SYSTEM_JOB_ACTOR);
  return deps.db.transaction(async (tx) => {
    const written = await tx
      .update(releaseEnvironments)
      .set({
        lastPolledAt: now,
        lastPollError: input.result.error,
        lastPollMissing: await missingToKeep(tx, input.environmentId, input.result.missing),
        lastFrontendVersion: input.result.reported?.frontend ?? null,
        lastBackendVersion: input.result.reported?.backend ?? null,
        ...(input.result.version === null ? {} : { lastVersion: input.result.version }),
      })
      .where(
        and(
          eq(releaseEnvironments.id, input.environmentId),
          visibleRecords(deps.access, releaseEnvironments),
          input.polled === undefined ? undefined : eq(releaseEnvironments.versionUrl, input.polled.url),
          input.polled === undefined ? undefined : eq(releaseEnvironments.versionField, input.polled.field),
        ),
      )
      .returning({ id: releaseEnvironments.id });
    if (written.length === 0) return { stored: false, firstSeenAt: null };
    if (input.result.version === null) return { stored: true, firstSeenAt: null };
    const [seen] = await tx
      .insert(environmentVersions)
      .values({
        id: deps.ids.generate(),
        releaseEnvironmentId: input.environmentId,
        version: input.result.version,
        firstSeenAt: now,
        lastSeenAt: now,
        createdAt: now,
        createdBy: by,
      })
      .onConflictDoUpdate({
        target: [environmentVersions.releaseEnvironmentId, environmentVersions.version],
        set: { lastSeenAt: now, updatedAt: now, updatedBy: by },
      })
      .returning({ firstSeenAt: environmentVersions.firstSeenAt });
    await noteEpisode(tx, deps, { environmentId: input.environmentId, version: input.result.version, now, by });
    return { stored: true, firstSeenAt: seen?.firstSeenAt ?? null };
  });
}
