import { errorSources } from '@desk/database/schemas/error-sources.ts';
import { projects } from '@desk/database/schemas/projects.ts';
import { hasWorkingCollectorToken } from '@desk/domain/collector-tokens.ts';
import {
  createErrorSource,
  deleteErrorSource,
  ErrorSourceInputSchema,
  type ErrorSourcePatch,
  type ErrorSourceView,
  listErrorSources,
  updateErrorSource,
} from '@desk/domain/error-sources.ts';
import { sourceTickets } from '@desk/domain/first-errors.ts';
import { settingsMessage } from '@desk/domain/project-file-messages.ts';
import { added, changed, type Plan, removed, stays } from '@desk/domain/project-file-plan.ts';
import type { FileEntry } from '@desk/domain/project-file-read.ts';
import type { FileSource } from '@desk/domain/project-file-schema.ts';
import type { ProjectRecord } from '@desk/domain/projects.ts';
import { openSource, type SettingsIssue, type SettingsRecord, sameSettings } from '@desk/domain/source-kinds.ts';
import { listSourceTokens, tokenHolderOf } from '@desk/domain/source-tokens.ts';
import { actorLabel } from '@desk/domain/ticket-context.ts';
import { oneSpaced } from '@desk/utilities/spaces.ts';
import { asc, eq, inArray, or } from 'drizzle-orm';

type Held = { key: string; project: string; removed: boolean };

async function lockAndRead(plan: Plan, project: ProjectRecord, keys: readonly string[]): Promise<Held[]> {
  const { db } = plan.deps;
  await db
    .select({ id: errorSources.id })
    .from(errorSources)
    .where(
      or(eq(errorSources.projectId, project.id), keys.length === 0 ? undefined : inArray(errorSources.key, [...keys])),
    )
    .orderBy(asc(errorSources.id))
    .for('no key update');
  if (keys.length === 0) return [];
  const rows = await db
    .select({ key: errorSources.key, project: projects.key, deletedAt: errorSources.deletedAt })
    .from(errorSources)
    .innerJoin(projects, eq(projects.id, errorSources.projectId))
    .where(inArray(errorSources.key, [...keys]));
  return rows.map((row) => ({ key: row.key, project: row.project, removed: row.deletedAt !== null }));
}

function mergedSettings(base: SettingsRecord, given: SettingsRecord): SettingsRecord {
  return Object.fromEntries(Object.entries({ ...base, ...given }).filter(([, value]) => value !== null));
}

function written(settings: SettingsRecord, path: readonly string[]): boolean {
  let node: unknown = settings;
  for (const part of path) {
    node =
      node !== null && typeof node === 'object' ? Object.entries(node).find(([key]) => key === part)?.[1] : undefined;
  }
  return node !== undefined;
}

function refuseSettings(
  plan: Plan,
  at: number,
  kind: string,
  settings: SettingsRecord,
  issues: readonly SettingsIssue[],
): void {
  const found = plan.deps.sourceKinds.find((candidate) => candidate.kind === kind);
  for (const issue of issues) {
    if (found === undefined) {
      plan.refuse(['sources', at, 'kind'], `this desk has no source kind \`${kind}\``);
      continue;
    }
    const missing = issue.code === 'invalid_type' && !written(settings, issue.path.slice(1));
    const message = settingsMessage(found, issue);
    plan.refuse(['sources', at, ...issue.path], missing ? `is needed for kind ${kind}. ${message}` : message);
  }
}

async function create(plan: Plan, project: ProjectRecord, at: number, source: FileSource): Promise<void> {
  const missing = (['name', 'kind', 'environment'] as const).filter((field) => source[field] === undefined);
  for (const field of missing) plan.refuse(['sources', at, field], 'is needed for a new source');
  if (missing.length > 0) return;
  const input = ErrorSourceInputSchema.safeParse({
    key: source.key,
    displayName: source.name,
    kind: source.kind,
    environment: source.environment,
    services: source.services,
    enabled: source.enabled,
    settings: mergedSettings({}, source.settings ?? {}),
  });
  if (!input.success) {
    plan.refuse(['sources', at], 'the desk does not accept this source');
    return;
  }
  const result = await createErrorSource(plan.deps, {
    project: project.key,
    input: input.data,
    actor: actorLabel(plan.options.actor),
  });
  switch (result.status) {
    case 'created': {
      const { kind, environment, enabled, displayName } = input.data;
      const services = input.data.services ?? [];
      const details = [
        kind,
        environment,
        ...(services.length === 0 ? [] : [`services ${services.join(', ')}`]),
        ...(enabled === false ? ['off'] : []),
      ];
      added(plan, `source ${source.key} ${JSON.stringify(displayName)} (${details.join(', ')})`);
      return;
    }
    case 'invalid_settings':
      refuseSettings(plan, at, input.data.kind, input.data.settings, result.issues);
      return;
    case 'key_taken':
    case 'key_retired':
      plan.refuse(['sources', at, 'key'], 'this key was taken while the file was applied; apply it again');
      return;
    case 'project_not_found':
      throw new Error('the project vanished under the projects lock');
    default:
      result satisfies never;
  }
}

function patchOf(plan: Plan, source: FileSource, current: ErrorSourceView): ErrorSourcePatch {
  const patch: ErrorSourcePatch = {};
  const name = source.name === undefined ? undefined : oneSpaced(source.name);
  if (name !== undefined && name !== current.displayName) patch.displayName = name;
  if (source.kind !== undefined && source.kind !== current.kind) patch.kind = source.kind;
  if (source.environment !== undefined && source.environment !== current.environment)
    patch.environment = source.environment;
  if (source.services !== undefined && JSON.stringify(source.services) !== JSON.stringify(current.services))
    patch.services = source.services;
  if (source.enabled !== undefined && source.enabled !== current.enabled) patch.enabled = source.enabled;
  if (source.settings === undefined && patch.kind === undefined) return patch;
  const settings = mergedSettings(patch.kind === undefined ? current.settings : {}, source.settings ?? {});
  const opened = openSource(plan.deps.sourceKinds, { kind: patch.kind ?? current.kind, settings });
  const next = opened.status === 'ok' ? opened.source.settings : settings;
  if (patch.kind !== undefined || !sameSettings(next, current.settings)) patch.settings = settings;
  return patch;
}

const SHOWN_FIELDS = [
  ['displayName', 'name'],
  ['kind', 'kind'],
  ['environment', 'environment'],
  ['services', 'services'],
  ['enabled', 'enabled'],
] as const;

function describeSettings(plan: Plan, key: string, before: SettingsRecord, after: SettingsRecord): void {
  for (const name of new Set([...Object.keys(before), ...Object.keys(after)])) {
    if (sameSettings(before[name], after[name])) continue;
    changed(plan, `source ${key} settings.${name}`, before[name], after[name]);
  }
}

async function update(
  plan: Plan,
  project: ProjectRecord,
  at: number,
  source: FileSource,
  current: ErrorSourceView,
): Promise<void> {
  const patch = patchOf(plan, source, current);
  if (Object.keys(patch).length === 0) return;
  const result = await updateErrorSource(plan.deps, {
    project: project.key,
    key: source.key,
    revision: current.revision,
    patch,
    actor: actorLabel(plan.options.actor),
  });
  switch (result.status) {
    case 'updated': {
      const after = result.errorSource;
      for (const [field, label] of SHOWN_FIELDS) {
        if (patch[field] === undefined) continue;
        changed(plan, `source ${source.key} ${label}`, current[field], after[field]);
      }
      if (patch.settings !== undefined) describeSettings(plan, source.key, current.settings, after.settings);
      if (patch.kind !== undefined)
        plan.warnings.push(`source ${source.key} changes its kind: its tokens stop working`);
      return;
    }
    case 'invalid_settings':
      refuseSettings(plan, at, patch.kind ?? current.kind, patch.settings ?? current.settings, result.issues);
      return;
    case 'not_found':
    case 'error_source_changed':
      throw new Error(`a locked error source answered ${result.status}`);
    default:
      result satisfies never;
  }
}

async function prune(plan: Plan, project: ProjectRecord, extra: ErrorSourceView): Promise<void> {
  const { ticketCount } = await sourceTickets(plan.deps, extra.id);
  const result = await deleteErrorSource(plan.deps, {
    project: project.key,
    key: extra.key,
    revision: extra.revision,
    actor: actorLabel(plan.options.actor),
  });
  if (result.status !== 'deleted') throw new Error(`a locked error source answered ${result.status}`);
  const tickets = ticketCount === 1 ? '1 ticket stays' : `${ticketCount} tickets stay`;
  removed(plan, `source ${extra.key}: ${tickets}, its tokens stop working`);
}

export async function applySources(
  plan: Plan,
  project: ProjectRecord,
  list: readonly FileEntry<FileSource>[],
): Promise<void> {
  const keys = list.map(({ value }) => value.key);
  const held = await lockAndRead(plan, project, keys);
  const current = await listErrorSources(plan.deps, { project: project.key });
  for (const { at, value } of list) {
    const holder = held.find((candidate) => candidate.key === value.key);
    if (holder?.removed === true) {
      const whose = holder.project === project.key ? '' : ` of project ${holder.project}`;
      plan.refuse(['sources', at, 'key'], `the source ${value.key}${whose} was removed; its key is not free again`);
      continue;
    }
    if (holder !== undefined && holder.project !== project.key) {
      plan.refuse(
        ['sources', at, 'key'],
        `the key ${value.key} belongs to a source of project ${holder.project}. A key is unique in the desk and a source does not move: give it another key here, and remove it there`,
      );
      continue;
    }
    const existing = current.find((candidate) => candidate.key === value.key);
    if (existing === undefined) await create(plan, project, at, value);
    else await update(plan, project, at, value, existing);
  }
  for (const extra of current.filter((candidate) => !keys.includes(candidate.key))) {
    if (plan.options.prune) await prune(plan, project, extra);
    else stays(plan, `source ${extra.key}`);
  }
}

export async function sourcesWithoutToken(plan: Plan, project: ProjectRecord): Promise<string[]> {
  const { deps } = plan;
  const sources = await listErrorSources(deps, { project: project.key });
  const issued = await listSourceTokens(
    deps,
    sources.map((source) => source.id),
  );
  const now = deps.clock.nowMs();
  const notes: string[] = [];
  for (const source of sources) {
    const holder = tokenHolderOf(deps.sourceKinds.find((candidate) => candidate.kind === source.kind));
    if (holder === 'source') {
      const usable = (issued.get(source.id) ?? []).some(
        (token) => token.expiresAt === null || deps.clock.parseIso(token.expiresAt).epochMilliseconds > now,
      );
      if (!usable)
        notes.push(
          `source ${source.key} has no token yet: make one in Settings › Projects › ${project.key} › Error sources (Make token)`,
        );
    } else if (holder === 'collector' && !(await hasWorkingCollectorToken(deps, source.id))) {
      notes.push(
        `source ${source.key} has no collector token yet: task token:mint -- --collector ${source.key} (installed: docker compose exec server bun token.js --collector ${source.key})`,
      );
    }
  }
  return notes;
}
