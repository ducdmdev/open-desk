import { listErrorSources } from '@desk/domain/error-sources.ts';
import { listIgnoreRules } from '@desk/domain/ignore-rules.ts';
import type { ApplyDeps } from '@desk/domain/project-file-plan.ts';
import { PROJECT_FILE_VERSION } from '@desk/domain/project-file-schema.ts';
import { loadProjectRecords } from '@desk/domain/projects.ts';
import { listReleaseEnvironments } from '@desk/domain/release-environments.ts';
import { type DocumentPath, writeYaml, type YamlComment } from '@desk/utilities/yaml-document.ts';

export type ExportDeps = Pick<ApplyDeps, 'db' | 'clock' | 'access' | 'redact' | 'sourceKinds'>;

export type ExportResult = { status: 'ok'; text: string } | { status: 'project_not_found' };

type Scrubbed = { value: unknown; left: string[] };

function scrub(deps: ExportDeps, value: unknown, path: DocumentPath, left: string[]): unknown {
  if (typeof value === 'string') {
    const verdict = deps.redact.secretGate(value);
    if (verdict.ok || verdict.rule !== 'secret') return value;
    left.push(path.join('.'));
    return undefined;
  }
  if (Array.isArray(value)) {
    return value.flatMap((item, i) => {
      const kept = scrub(deps, item, [...path, i], left);
      return kept === undefined ? [] : [kept];
    });
  }
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.entries(value).flatMap(([key, item]) => {
      const kept = scrub(deps, item, [...path, key], left);
      return kept === undefined ? [] : [[key, kept]];
    }),
  );
}

function scrubbed(deps: ExportDeps, value: unknown): Scrubbed {
  const left: string[] = [];
  return { value: scrub(deps, value, [], left), left };
}

function header(key: string, left: readonly string[]): string {
  return [
    `The project ${key} of this desk as a file. Every field is explained in docs/project-file.md.`,
    'See what applying it would change:  task project:apply -- project.yaml --dry-run',
    'Apply it:                           task project:apply -- project.yaml',
    'A part or field that is not in the file is left alone. Tokens of sources are never in a file.',
    ...left.map((path) => `LEFT OUT, because it looks like a secret: ${path}`),
  ].join('\n');
}

export async function exportProjectFile(deps: ExportDeps, key: string): Promise<ExportResult> {
  return deps.db.transaction(
    async (tx): Promise<ExportResult> => {
      const read = { ...deps, db: tx };
      const project = (await loadProjectRecords(tx, deps.access)).find((record) => record.key === key);
      if (project === undefined) return { status: 'project_not_found' };
      const environments = await listReleaseEnvironments(read, project.id);
      const sources = await listErrorSources(read, { project: key });
      const found = await listIgnoreRules(read, key);
      const rules = found.status === 'ok' ? found.rules : [];
      const comments: YamlComment[] = [
        { path: ['project', 'key'], text: 'The key is permanent: a file with another key makes a new project.' },
        { path: ['project', 'privacy'], text: 'off, standard or healthcare-de; weaker needs --weaken-privacy.' },
        {
          path: ['project', 'repositories'],
          text: 'A name alone takes every issue; issues: labelled only those with one of issueLabels, off none.',
        },
        {
          path: ['environments'],
          text: 'In order, first to closing. status: what a ticket gets when its fix is live there (null: nothing).',
        },
        { path: ['sources'], text: 'Where errors come from.' },
        { path: ['ignore'], text: 'Errors that match are dropped. * stands for anything.' },
      ];
      const fileSources = sources.map((source, index) => {
        const kind = deps.sourceKinds.find((candidate) => candidate.kind === source.kind);
        const notes = [
          ...(kind?.sourceTokens === true
            ? [`The token is not in the file: make one in Settings › Projects › ${key} › Error sources.`]
            : []),
          ...(kind?.heartbeat === true
            ? [`The token is not in the file: task token:mint -- --collector ${source.key}`]
            : []),
          ...(source.issues === null ? [] : ['Its settings no longer fit its kind, so they are left out.']),
        ];
        if (notes.length > 0) comments.push({ path: ['sources', index], text: notes.join('\n') });
        return {
          key: source.key,
          name: source.displayName,
          kind: source.kind,
          environment: source.environment,
          services: source.services,
          enabled: source.enabled,
          ...(source.issues === null ? { settings: source.settings } : {}),
        };
      });
      const { value, left } = scrubbed(deps, {
        version: PROJECT_FILE_VERSION,
        project: {
          key: project.key,
          name: project.name,
          description: project.description,
          default: project.isDefault,
          privacy: project.privacy,
          repositories: project.repos.map(({ repo, issues }) => (issues === 'all' ? repo : { name: repo, issues })),
          issueLabels: project.issueLabels,
          areaLabels: project.areaLabels,
          workRules: project.workRules,
          agent: { enabled: project.agentEnabled, dailyLimitUsd: project.agentDailyUsdCap },
        },
        environments: environments.map((environment) => ({
          key: environment.key,
          name: environment.name,
          status: environment.statusKey,
          version: {
            url: environment.versionUrl,
            field: environment.versionField,
            everyMinutes: environment.pollIntervalMs / 60_000,
            graceMinutes: environment.graceMs / 60_000,
          },
          repository: environment.repo,
          closing: environment.isClosing,
          enabled: environment.enabled,
        })),
        sources: fileSources,
        ignore: rules.map((rule) => ({ [rule.field]: rule.pattern, reason: rule.reason, enabled: rule.enabled })),
      });
      return { status: 'ok', text: writeYaml(value, header(key, left), comments) };
    },
    { isolationLevel: 'repeatable read' },
  );
}
