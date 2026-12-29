import '@web/styles.css';
import {
  type AgentOverview,
  type ApiToken,
  createApiClient,
  type DeskIgnoreRule,
  type DeskUser,
  type ErrorSourceScan,
  type FetchLike,
  type IgnorePreview,
  type IgnoreRule,
  type LessonStats,
  type ListedErrorSource,
  type ProjectOverview,
  type ProjectView,
  type RepoStatus,
  type SetupState,
  type SourceKindView,
  type TrackedEnvironment,
  type Workflow,
} from '@web/api.ts';
import { DESK_ROUTES } from '@web/app.tsx';
import { InstallationGate } from '@web/components/installation-gate.tsx';
import { isWeaker } from '@web/privacy-example.ts';
import { ApiContext, SessionWatchContext } from '@web/session.tsx';
import { createSessionWatch } from '@web/session-watch.ts';
import { createMemoryRouter } from 'react-router';
import { RouterProvider } from 'react-router/dom';
import { render } from 'vitest-browser-react';
import { z } from 'zod';
import desk from './fixtures/desk.json';
import { errorTicket, workflowOf } from './pages-desk.tsx';
import { peopleAnswer } from './settings-people-desk.ts';
import { type FakeMove, moveAnswer, releaseEnvironmentAnswer } from './settings-releases-desk.ts';
import { type TrackingState, trackingAnswer, trackingState } from './settings-tracking-desk.ts';
import { ticketCountAnswer, type WorkflowState, workflowAnswer } from './settings-workflow-desk.ts';

export const AT = '2026-11-25T08:00:00.000Z';

export const SAVED_BY = 'Farah Haddad';

export const GENERAL_RULES = [
  'Start from the default branch.',
  'Reproduce with test data, never on production.',
  'Name the ticket in the pull request.',
  'Verify where the change runs first.',
  'Never start a release.',
];

export function projectView(key: string, name: string, fields: Partial<ProjectView> = {}): ProjectView {
  return {
    key,
    name,
    description: null,
    isDefault: false,
    repos: [],
    areaLabels: [],
    issueLabels: [],
    workRules: null,
    privacy: 'standard',
    agentEnabled: true,
    agentDailyUsdCap: null,
    revision: 1,
    ...fields,
  };
}

export const SHOP = projectView('SHOP', 'Online shop', { isDefault: true });
export const KIOSK = projectView('KIOSK', 'Kiosk');

const TAG_FIELD = {
  name: 'environmentTag',
  label: 'Environment tag',
  hint: 'Change it if your logs use another name.',
  placeholder: 'production',
  advanced: true,
};

const VIEWER_FIELD = {
  name: 'tracesUiUrl',
  label: 'Trace viewer',
  hint: 'Tickets then link to the trace.',
  placeholder: 'https://traces.example.com',
  advanced: true,
};

const ORIGINS_FIELD = {
  name: 'origins',
  label: 'Web pages that may send',
  hint: 'For errors from browsers. Anyone can read the token there. It only reports errors.',
  placeholder: 'https://shop.example.com',
  advanced: true,
};

export const KINDS: SourceKindView[] = [
  {
    kind: 'victoria',
    label: 'VictoriaLogs and VictoriaTraces',
    offer: 'I have VictoriaLogs or VictoriaTraces',
    offerHint: 'The desk reads them every minute.',
    pulls: true,
    heartbeat: false,
    sourceTokens: false,
    protocol: 'http',
    fields: [
      {
        name: 'logsUrl',
        label: 'VictoriaLogs address',
        hint: 'As the desk reaches it. 1 address is enough.',
        placeholder: 'http://victoria-logs:9428',
      },
      { name: 'tracesUrl', label: 'VictoriaTraces address', placeholder: 'http://victoria-traces:10428' },
      TAG_FIELD,
      VIEWER_FIELD,
      { name: 'grafana.url', label: 'Grafana', placeholder: 'https://grafana.example.com', advanced: true },
      { name: 'grafana.logsDatasourceUid', label: 'Grafana UID of the logs', advanced: true },
      { name: 'grafana.tracesDatasourceUid', label: 'Grafana UID of the traces', advanced: true },
    ],
  },
  {
    kind: 'collector',
    label: 'Collector',
    offer: 'A collector runs next to my logs',
    offerHint: 'For logs that the desk cannot reach.',
    pulls: false,
    heartbeat: true,
    sourceTokens: false,
    protocol: 'http',
    fields: [
      TAG_FIELD,
      {
        name: 'payload',
        label: 'What it sends',
        choices: [
          { value: 'redacted', label: 'Messages', hint: 'Personal data is hidden before they leave your network.' },
          { value: 'structured', label: 'No messages', hint: 'Only fields, such as service, error code and version.' },
        ],
      },
      VIEWER_FIELD,
    ],
  },
  {
    kind: 'http',
    label: 'HTTP request',
    offer: 'My program can send an HTTP request',
    offerHint: 'You get a token and a line to paste. No library needed.',
    pulls: false,
    heartbeat: false,
    sourceTokens: true,
    protocol: 'http',
    fields: [ORIGINS_FIELD],
  },
  {
    kind: 'otlp',
    label: 'OpenTelemetry',
    offer: 'My program uses OpenTelemetry',
    offerHint: 'You get a token and 3 variables to set.',
    pulls: false,
    heartbeat: false,
    sourceTokens: true,
    protocol: 'otlp',
    fields: [ORIGINS_FIELD],
  },
];

export function sourceOf(
  key: string,
  project: string,
  kind: string,
  fields: Partial<ListedErrorSource> = {},
): ListedErrorSource {
  return {
    key,
    project,
    displayName: key,
    kind,
    environment: 'production',
    services: [],
    settings: {},
    enabled: true,
    revision: 1,
    lastErrorAt: null,
    health: 'waiting',
    ...(kind === 'http' || kind === 'otlp' || kind === 'collector' ? { tokens: [] } : {}),
    ...fields,
  };
}

export function environmentOf(
  project: string,
  key: string,
  position: number,
  fields: Partial<TrackedEnvironment> = {},
): TrackedEnvironment {
  return {
    id: `env-${project}-${key}`,
    project,
    key,
    name: key.slice(0, 1).toUpperCase() + key.slice(1),
    position,
    versionUrl: `https://${key}.acme.example/api/version`,
    versionField: 'version',
    repo: 'acme/shop',
    isClosing: false,
    statusKey: null,
    graceMs: 600_000,
    pollIntervalMs: 300_000,
    enabled: true,
    lastPolledAt: null,
    lastPollError: null,
    lastVersion: null,
    lastGoodAt: null,
    ...fields,
  };
}

export function ruleOf(id: string, pattern: string, fields: Partial<IgnoreRule> = {}): IgnoreRule {
  return {
    id,
    project: 'SHOP',
    field: 'message',
    pattern,
    reason: 'Known noise',
    enabled: true,
    droppedCount: 0,
    lastDroppedAt: null,
    ...fields,
  };
}

const rates = (input: number, output: number, cacheRead: number, cacheWrite: number) => ({
  input,
  output,
  cacheRead,
  cacheWrite,
});

export const NO_SKIPS = {
  agent_off: 0,
  daily_cap: 0,
  project_cap: 0,
  daily_cap_too_low: 0,
  project_cap_too_low: 0,
  unknown_price: 0,
  settings_unreadable: 0,
};

export function agentToday(
  key: string,
  name: string,
  agentEnabled: boolean,
  dailyUsdCap: number | null,
  spentUsd: number,
  skipped: Partial<typeof NO_SKIPS> = {},
) {
  return { key, name, agentEnabled, dailyUsdCap, spentUsd, skipped: { ...NO_SKIPS, ...skipped } };
}

export const AGENT: AgentOverview = {
  hasApiKey: true,
  settings: { model: 'claude-opus-5-6', dailyUsdCap: 5, custom: null },
  settingsReadable: true,
  priceKnown: true,
  models: [
    { model: 'claude-opus-5-6', price: rates(4, 20, 0.2, 5), effort: true, taskBudget: true },
    {
      model: 'claude-haiku-5-5',
      price: { ...rates(0.1, 0.5, 0.01, 0.125), long: { promptTokensOver: 100_000, ...rates(0.5, 2.5, 0.05, 0.625) } },
      effort: true,
      taskBudget: true,
    },
  ],
  spentUsd: 4.62,
  projects: [
    agentToday('SHOP', 'Online shop', true, null, 3.91, { daily_cap: 2 }),
    agentToday('KIOSK', 'Kiosk', true, 1, 0.71, { project_cap: 14 }),
  ],
};

export const NOTHING_SET_UP: SetupState = {
  project: null,
  source: null,
  firstTicket: null,
  closed: false,
  admins: ['alice'],
  aiClientUsed: false,
  have: { repositories: [], people: false, aiClient: false, tickets: false },
};

export function signedIn(name: string, fields: Partial<ApiToken> = {}): ApiToken {
  const id = name.toLowerCase().replaceAll(' ', '-');
  return {
    id: `token-${id}`,
    userId: 'u-alice',
    name,
    prefix: `dsk_${id.slice(0, 4)}`,
    scopes: ['admin'],
    oauthClient: { id: `client-${id}`, name },
    expiresAt: '2027-01-24T08:00:00.000Z',
    createdAt: AT,
    createdBy: 'u-alice',
    ...fields,
  };
}

const PERSON = {
  id: 'u-alice',
  handle: 'alice',
  displayName: 'Alice Admin',
  githubLogin: 'alice',
  role: 'admin' as const,
  disabled: false,
  createdAt: AT,
};

export type SettingsState = {
  role: 'admin' | 'member';
  installation: { name: string; accent: string; signIn?: 'invitation' | 'organization-or-invitation' };
  people: DeskUser[];
  removedLogins: string[];
  githubApp: boolean;
  projects: ProjectView[];
  repoStates: RepoStatus[];
  openTickets: Record<string, number>;
  heldTickets: Record<string, number>;
  environmentsOfOverview: Record<string, NonNullable<ProjectOverview['projects'][number]['environments']>> | null;
  usedKeys: string[];
  sources: ListedErrorSource[];
  retiredKeys: string[];
  kinds: SourceKindView[];
  sourceTickets: Record<string, { count: number; first: { key: string; title: string; project: string } | null }>;
  environments: Record<string, { revision: number; environments: TrackedEnvironment[] }>;
  rules: IgnoreRule[];
  deskRules: DeskIgnoreRule[];
  preview: Partial<IgnorePreview> & Pick<IgnorePreview, 'errors' | 'tickets' | 'days'>;
  previewWithoutStar: Partial<IgnorePreview> | null;
  lessons: LessonStats['months'];
  agent: AgentOverview;
  setup: SetupState;
  aiTokens: ApiToken[];
  scan: ErrorSourceScan;
  matching: FakeMove | null;
  tracking: TrackingState;
  heldFixes: Record<string, string[]>;
  readings: Record<string, Partial<TrackedEnvironment>>;
  workflow: Workflow;
  statusTickets: WorkflowState['statusTickets'];
  untracked: WorkflowState['untracked'];
};

export type Call = { method: string; path: string; body: unknown };

type Answer = { status: number; body: unknown } | { held: Promise<void> } | 'hang' | 'slow' | 'down';

const SLOW_MS = 250;

export type SettingsDesk = {
  state: SettingsState;
  calls: Call[];
  path: () => string;
  go: (to: string) => Promise<void>;
  goOnceAt: (path: string, to: string) => Promise<void>;
  writes: () => Call[];
  override: (request: string, status: number, body: unknown) => void;
  hang: (request: string) => void;
  slow: (request: string) => void;
  down: (request: string) => void;
  hold: (request: string) => () => void;
  restore: (request: string) => void;
  back: () => Promise<void>;
  arrive: (sourceKey: string) => void;
  change: (key: string, fields: Partial<ProjectView>) => void;
};

type Request = { method: string; url: URL; body: unknown; parts: string[] };

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

const NOT_FOUND = () => json({ error: 'not_found' }, 404);

const Fields = z.record(z.string(), z.unknown());

const RepoInput = z.union([
  z.string().transform((repo) => ({ repo, issues: 'all' as const })),
  z.object({ repo: z.string(), issues: z.enum(['all', 'labelled', 'off']) }),
]);

const NewProject = z.object({
  key: z.string(),
  name: z.string(),
  description: z.string().nullable(),
  isDefault: z.boolean(),
  repos: z.array(RepoInput),
  areaLabels: z.array(z.string()),
  issueLabels: z.array(z.string()).optional(),
  workRules: z.string().nullable(),
  privacy: z.enum(['standard', 'healthcare-de', 'off']),
  agentEnabled: z.boolean(),
  agentDailyUsdCap: z.number().nullable(),
  replaceStart: z.boolean().optional(),
});

const Patch = NewProject.partial().extend({ revision: z.number(), weakenPrivacy: z.boolean().optional() });

const SourceInput = z.object({
  displayName: z.string(),
  kind: z.string(),
  environment: z.string(),
  services: z.array(z.string()),
  settings: Fields,
  enabled: z.boolean(),
});

const RuleInput = z.object({
  field: z.enum(['service', 'operation', 'message', 'environment']),
  pattern: z.string(),
  reason: z.string(),
});

function listed(state: SettingsState): ProjectView[] {
  return [...state.projects].sort(
    (left, right) => Number(right.isDefault) - Number(left.isDefault) || left.name.localeCompare(right.name),
  );
}

function repoStatesOf(state: SettingsState, project: ProjectView): RepoStatus[] {
  return project.repos.map(
    ({ repo }) =>
      state.repoStates.find((found) => found.repo === repo) ?? {
        repo,
        state: 'connected',
        lastReadAt: AT,
        installUrl: null,
      },
  );
}

function replaceProject(state: SettingsState, next: ProjectView): void {
  state.projects = state.projects.map((project) => (project.key === next.key ? next : project));
}

const sameName = (left: string, right: string) => left.toLowerCase() === right.toLowerCase();

function nameHolder(state: SettingsState, key: string, name: string) {
  return state.projects.find((other) => other.key !== key && sameName(other.name, name));
}

function nameTaken(holder: ProjectView): Response {
  return json({ error: 'name_taken', conflicts: [{ value: holder.name, key: holder.key }] }, 409);
}

function createProject(state: SettingsState, body: unknown): Response {
  const { replaceStart = false, ...input } = NewProject.parse(body);
  const [start, another] = state.projects;
  const replaced = replaceStart && another === undefined && start?.key === 'DESK' && start.revision === 1;
  if (state.usedKeys.includes(input.key) || state.projects.some((project) => project.key === input.key)) {
    return json({ error: 'key_taken', conflicts: [{ value: input.key, key: input.key }] }, 409);
  }
  const holder = nameHolder(state, input.key, input.name);
  if (holder !== undefined) return nameTaken(holder);
  const project = { ...input, issueLabels: input.issueLabels ?? [], revision: 1 };
  if (replaced) state.projects = [];
  if (project.isDefault) state.projects = state.projects.map(unmarked);
  state.projects = [...state.projects, project];
  state.setup = { ...state.setup, project: { key: project.key, name: project.name } };
  return json({ project }, 201);
}

function unmarked(project: ProjectView): ProjectView {
  return project.isDefault ? { ...project, isDefault: false, revision: project.revision + 1 } : project;
}

function staleProject(project: ProjectView): Response {
  return json({ error: 'project_changed', project, changedBy: SAVED_BY, changedAt: AT }, 409);
}

function updateProject(state: SettingsState, current: ProjectView, body: unknown): Response {
  const { revision, weakenPrivacy, ...patch } = Patch.parse(body);
  if (current.revision !== revision) return staleProject(current);
  if (patch.name !== undefined) {
    const holder = nameHolder(state, current.key, patch.name);
    if (holder !== undefined) return nameTaken(holder);
  }
  if (patch.repos !== undefined) {
    const kept = new Set(patch.repos.map((setting) => setting.repo));
    const running = (state.environments[current.key]?.environments ?? []).filter(
      (environment) => environment.repo !== '' && !kept.has(environment.repo),
    );
    if (running.length > 0) {
      const conflicts = running.map((environment) => ({ value: environment.repo, key: environment.key }));
      return json({ error: 'repo_in_use', conflicts }, 409);
    }
  }
  if (patch.privacy !== undefined && isWeaker(current.privacy, patch.privacy) && weakenPrivacy !== true) {
    return json({ error: 'privacy_weaker', from: current.privacy, to: patch.privacy }, 409);
  }
  const others = state.projects.filter((other) => other.key !== current.key);
  for (const { repo, issues } of patch.repos ?? []) {
    const holder = others.find((other) => other.repos.some((held) => held.repo === repo && held.issues === 'all'));
    if (issues === 'all' && holder !== undefined) {
      return json({ error: 'repo_issues_taken', conflicts: [{ value: repo, key: holder.key }] }, 409);
    }
  }
  for (const label of patch.issueLabels ?? []) {
    const holder = others.find((other) => other.issueLabels.includes(label));
    if (holder !== undefined) {
      return json({ error: 'label_in_other_project', conflicts: [{ value: label, key: holder.key }] }, 409);
    }
  }
  if (patch.isDefault === true && !current.isDefault) state.projects = state.projects.map(unmarked);
  const next = { ...current, ...JSON.parse(JSON.stringify(patch)), revision: current.revision + 1 };
  if (patch.areaLabels !== undefined) next.areaLabels = [...new Set(patch.areaLabels)].sort();
  replaceProject(state, next);
  return json({ project: next });
}

function removeProject(state: SettingsState, current: ProjectView, revision: number): Response {
  if (current.revision !== revision) return staleProject(current);
  if (current.isDefault) return json({ error: 'default_project' }, 409);
  const held = state.heldTickets[current.key] ?? 0;
  if (held > 0) return json({ error: 'project_in_use', tickets: held }, 409);
  const sources = state.sources.filter((source) => source.project === current.key);
  if (sources.length > 0) {
    return json({ error: 'project_has_error_sources', errorSources: sources.map((source) => source.key) }, 409);
  }
  state.projects = state.projects.filter((project) => project.key !== current.key);
  state.usedKeys = [...state.usedKeys, current.key];
  return json({ removed: current.key });
}

function overview(state: SettingsState): Response {
  return json({
    githubApp: state.githubApp,
    projects: listed(state).map((project) => ({
      key: project.key,
      name: project.name,
      isDefault: project.isDefault,
      agentEnabled: project.agentEnabled,
      openTickets: state.openTickets[project.key] ?? 0,
      sources: state.sources
        .filter((source) => source.project === project.key)
        .map((source) => ({
          key: source.key,
          displayName: source.displayName,
          kind: source.kind,
          enabled: source.enabled,
          health: source.health,
          createdAt: source.createdAt ?? null,
          lastErrorAt: source.lastErrorAt ?? null,
          ignored: source.ignored ?? null,
          problem: source.problem ?? null,
          pulls: KINDS.find((kind) => kind.kind === source.kind)?.pulls === true,
          heartbeat: KINDS.find((kind) => kind.kind === source.kind)?.heartbeat === true,
        })),
      repositories: project.repos.length,
      repoStates: state.githubApp ? repoStatesOf(state, project) : [],
      ...(state.environmentsOfOverview === null
        ? {}
        : { environments: state.environmentsOfOverview[project.key] ?? [] }),
    })),
  });
}

function suggestedKey(state: SettingsState, name: string): string | null {
  const spelled = name.toUpperCase().replaceAll('Ä', 'AE').replaceAll('Ö', 'OE').replaceAll('Ü', 'UE');
  const base = spelled
    .replace(/[^A-Z0-9]/g, '')
    .replace(/^[0-9]+/, '')
    .slice(0, 10);
  if (base.length < 2) return null;
  const taken = [...state.usedKeys, ...state.projects.map((project) => project.key)];
  return taken.includes(base) ? `${base.slice(0, 9)}2` : base;
}

function issueToken(
  state: SettingsState,
  source: ListedErrorSource,
  expiresAt: string | null,
  replaced: string | null = null,
) {
  const held = source.tokens ?? [];
  const used = held.map((token) => Number(/-(\d+)$/.exec(token.id)?.[1] ?? 0));
  const number = Math.max(held.length, ...used) + 1;
  const start = source.kind === 'collector' ? 'dsk' : 'dsp';
  const token = `${start}_secret-${source.key}-${number}`;
  const view = { id: `token-${source.key}-${number}`, prefix: `${start}_NEW${number}`, createdAt: AT, expiresAt };
  state.sources = state.sources.map((found) =>
    found.key === source.key
      ? { ...found, tokens: [...held.filter((entry) => entry.id !== replaced), { ...view, lastUsedAt: null }] }
      : found,
  );
  return { ...view, lastUsedAt: null, token, ...readyLines(source.kind, token) };
}

const TokenRequest = z.object({ expiresAt: z.string().nullable(), replaceUnused: z.boolean().optional() });

function makeToken(state: SettingsState, source: ListedErrorSource, body: unknown): Response {
  const { expiresAt, replaceUnused } = TokenRequest.parse(body);
  const working = (source.tokens ?? []).filter((token) => !token.expiresAt || token.expiresAt > AT);
  const spare = replaceUnused === true ? working.find((token) => !token.lastUsedAt) : undefined;
  if (working.length - (spare === undefined ? 0 : 1) >= 2) return json({ error: 'too_many_source_tokens' }, 409);
  return json({ issued: issueToken(state, source, expiresAt, spare?.id ?? null) }, 201);
}

function readyLines(kind: string, token: string) {
  if (kind === 'collector') return {};
  if (kind === 'otlp') {
    return {
      otlpEnv: [
        'OTEL_EXPORTER_OTLP_ENDPOINT=https://desk.example.test/otlp',
        `OTEL_EXPORTER_OTLP_HEADERS=authorization=Bearer%20${token}`,
        'OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf',
      ].join('\n'),
    };
  }
  return { curl: `curl -sS -X POST 'https://desk.example.test/api/ingest/errors' -H 'Authorization: Bearer ${token}'` };
}

function createSource(state: SettingsState, project: string, body: unknown): Response {
  const input = SourceInput.extend({ key: z.string() }).parse(body);
  if (state.sources.some((source) => source.key === input.key)) {
    return json({ error: 'error_source_key_taken' }, 409);
  }
  const kind = state.kinds.find((found) => found.kind === input.kind);
  if (input.kind === 'victoria' && input.settings.logsUrl === undefined) {
    const issues = [{ path: ['settings', 'logsUrl'], code: 'needs_logs_or_traces_url' }];
    return json({ error: 'invalid_request', issues }, 400);
  }
  const source = sourceOf(input.key, project, input.kind, input);
  state.sources = [...state.sources, source];
  state.setup = { ...state.setup, source: { project, key: source.key, kind: source.kind } };
  if (kind?.sourceTokens !== true && kind?.heartbeat !== true) return json({ errorSource: source }, 201);
  return json({ errorSource: source, issued: issueToken(state, source, null) }, 201);
}

function staleSource(source: ListedErrorSource): Response {
  return json({ error: 'error_source_changed', errorSource: source, changedBy: SAVED_BY, changedAt: AT }, 409);
}

function switched(source: ListedErrorSource, enabled: boolean | undefined): ListedErrorSource['health'] {
  if (enabled === false) return 'off';
  if (enabled !== true || source.health !== 'off') return source.health;
  return source.lastErrorAt ? 'healthy' : 'waiting';
}

function sourceAnswer(state: SettingsState, request: Request, project: string): Response {
  const [, , , , , key, action, tokenId] = request.parts;
  const { method, body } = request;
  if (key === undefined) {
    if (method === 'POST') return createSource(state, project, body);
    const errorSources = state.sources
      .filter((source) => source.project === project)
      .sort((left, right) => left.key.localeCompare(right.key));
    return json({ errorSources, kinds: state.kinds, retiredKeys: state.retiredKeys });
  }
  const source = state.sources.find((found) => found.key === key && found.project === project);
  if (source === undefined) return json({ error: 'error_source_not_found' }, 404);
  if (action === 'status') {
    const held = state.sourceTickets[key] ?? { count: 0, first: null };
    return json({ state: source.health, ticketCount: held.count, firstTicket: held.first });
  }
  if (action === 'scan-now') {
    const broken = state.scan.sources.find((report) => report.status === 'error');
    const read: Pick<ListedErrorSource, 'health' | 'problem'> =
      broken === undefined
        ? { health: 'healthy', problem: null }
        : { health: 'failing', problem: { code: broken.error ?? 'network_error', stream: broken.source, since: AT } };
    state.sources = state.sources.map((found) => (found.key === key ? { ...found, ...read } : found));
    return json({ report: state.scan });
  }
  if (action === 'tokens') {
    if (method === 'DELETE') {
      const tokens = (source.tokens ?? []).filter((token) => token.id !== tokenId);
      state.sources = state.sources.map((found) => (found.key === key ? { ...found, tokens } : found));
      return json({ revoked: true });
    }
    return makeToken(state, source, body);
  }
  if (method === 'DELETE') {
    if (request.url.searchParams.get('revision') !== String(source.revision)) return staleSource(source);
    state.sources = state.sources.filter((found) => found.key !== key);
    state.retiredKeys = [...state.retiredKeys, source.key];
    return json({ deleted: true });
  }
  const { revision, ...changed } = SourceInput.partial().extend({ revision: z.number().int() }).parse(body);
  if (revision !== source.revision) return staleSource(source);
  const next = {
    ...source,
    ...JSON.parse(JSON.stringify(changed)),
    health: switched(source, changed.enabled),
    revision: revision + 1,
  };
  state.sources = state.sources.map((found) => (found.key === key ? next : found));
  return json({ errorSource: next });
}

const REACHED = [
  { key: 'SHOP-1', headline: 'connection reset by peer', errors: 90 },
  { key: 'SHOP-2', headline: 'Payment provider timed out', errors: 30 },
  { key: 'SHOP-3', headline: 'Cart total wrong', errors: 8 },
];

function ruleAnswer(state: SettingsState, request: Request, project: string): Response {
  const [, , , , , id] = request.parts;
  const { method, body } = request;
  if (id === 'preview') {
    const exact = z.object({ pattern: z.string() }).parse(body).pattern.includes('*') ? null : state.previewWithoutStar;
    return json({ total: 1_628, examples: REACHED, closed: 0, ...state.preview, ...exact });
  }
  if (id === undefined) {
    if (method === 'GET') {
      const rules = state.rules.filter((rule) => rule.project === project);
      return json({ rules, deskRules: state.deskRules });
    }
    const input = RuleInput.parse(body);
    const rule = ruleOf(`rule-${state.rules.length + 1}`, input.pattern, { ...input, project });
    state.rules = [...state.rules, rule];
    return json({ rule }, 201);
  }
  const wide = state.deskRules.find((found) => found.id === id);
  if (wide !== undefined) {
    if (method === 'DELETE') {
      state.deskRules = state.deskRules.filter((found) => found.id !== id);
      return json({ deleted: id });
    }
    const next = { ...wide, ...z.object({ enabled: z.boolean() }).parse(body) };
    state.deskRules = state.deskRules.map((found) => (found.id === id ? next : found));
    return json({ rule: next });
  }
  const rule = state.rules.find((found) => found.id === id);
  if (rule === undefined) return json({ error: 'ignore_rule_not_found' }, 404);
  if (method === 'DELETE') {
    state.rules = state.rules.filter((found) => found.id !== id);
    return json({ deleted: id });
  }
  const next = { ...rule, ...z.object({ enabled: z.boolean() }).parse(body) };
  state.rules = state.rules.map((found) => (found.id === id ? next : found));
  return json({ rule: next });
}

function projectAnswer(state: SettingsState, request: Request): Response {
  const [, , , key, part] = request.parts;
  const { method, body, url } = request;
  if (key === undefined) {
    return method === 'POST' ? createProject(state, body) : json({ projects: listed(state) });
  }
  if (key === 'work-rules') return json({ source: 'General work rules of the desk', rules: GENERAL_RULES });
  if (key === 'key-suggestion') return json({ key: suggestedKey(state, url.searchParams.get('name') ?? '') });
  const current = state.projects.find((project) => project.key === key);
  if (current === undefined) return json({ error: 'project_not_found' }, 404);
  if (part === 'error-sources') return sourceAnswer(state, request, current.key);
  if (part === 'move-matching') return moveAnswer(state, request, current);
  if (part === 'environments') return releaseEnvironmentAnswer(state, request, current);
  if (part === 'ignore-rules') return ruleAnswer(state, request, current.key);
  if (part !== undefined) return NOT_FOUND();
  if (method === 'PATCH') return updateProject(state, current, body);
  if (method === 'DELETE') return removeProject(state, current, Number(url.searchParams.get('revision')));
  const repoStates = state.githubApp ? repoStatesOf(state, current) : null;
  return json({ project: { ...current, repoStates } });
}

function ticketAnswer(state: SettingsState, request: Request): Response {
  const [, , , key = '', part] = request.parts;
  if (part === 'ignore-suggestion') {
    const values = {
      service: 'shop-web',
      operation: 'cart.save',
      message: 'connection reset by peer',
      environment: 'production',
    };
    return json({ project: key.split('-')[0], values });
  }
  if (part === 'history') return json({ history: [] });
  if (part === 'lifecycle') return json({ lifecycle: { configured: false, fixes: [], environments: [] } });
  if (part === 'attachments') {
    return json({ attachments: [], limits: { maxBytes: 1, perTicket: 1 }, confirmationRequired: false });
  }
  if (part !== undefined) return NOT_FOUND();
  const number = Number(key.split('-')[1] ?? '1');
  const project = state.projects.find((found) => found.key === key.split('-')[0]);
  const ticket = errorTicket(number, 'backlog', {
    key,
    project: { key: project?.key ?? 'SHOP', name: project?.name ?? 'Online shop' },
  });
  return json({ ticket, analysisGap: null });
}

function agentAnswer(state: SettingsState, request: Request): Response {
  if (request.method === 'PUT') {
    state.agent = {
      ...state.agent,
      settings: z
        .object({
          model: z.string(),
          dailyUsdCap: z.number(),
          custom: z
            .object({
              price: z.object({ input: z.number(), output: z.number(), cacheRead: z.number(), cacheWrite: z.number() }),
              effort: z.boolean(),
              taskBudget: z.boolean(),
            })
            .nullable(),
        })
        .parse(request.body),
      settingsReadable: true,
      priceKnown: true,
    };
  }
  return json(state.agent);
}

function tokenAnswer(state: SettingsState, request: Request): Response {
  if (request.method === 'GET') return json({ tokens: state.aiTokens });
  const { name } = z.object({ name: z.string() }).loose().parse(request.body);
  const token = signedIn(name, { oauthClient: null });
  state.aiTokens = [...state.aiTokens, token];
  return json({ plaintext: `dsk_secret-${token.id}`, token }, 201);
}

function deskAnswer(state: SettingsState, request: Request): Response | Promise<Response> {
  const path = request.url.pathname;
  const collection = request.parts[2];
  if (path === '/api/installation') {
    if (request.method === 'PUT') {
      const saved = z.object({ name: z.string(), accent: z.string() }).parse(request.body);
      state.installation = { ...state.installation, ...saved };
    }
    return json(state.installation);
  }
  if (path === '/api/me') return json({ ...PERSON, role: state.role, via: 'session', expiresAt: AT });
  if (path === '/api/ticket-templates') return json(desk.signedIn['/api/ticket-templates'].body);
  if (path === '/api/me/notifications') return json({ notifications: [], unreadCount: 0, nextCursor: null });
  if (path === '/api/me/board-views') return json({ views: [] });
  if (path === '/api/users/assignable') return json({ users: [{ id: PERSON.id, handle: PERSON.handle }] });
  if (collection === 'users') return peopleAnswer(state, request);
  if (path.startsWith('/api/workflow')) return workflowAnswer(state, request);
  if (path === '/api/activity') {
    const totals = { changes: 0, throughClients: 0, tickets: 0 };
    return json({ since: AT, until: AT, totals, tickets: [], nextCursor: null });
  }
  if (path === '/api/people') {
    return json({ people: state.people.map(({ id, handle, displayName }) => ({ id, handle, displayName })) });
  }
  if (path === '/api/release-environments') {
    return json({ environments: Object.values(state.environments).flatMap((entry) => entry.environments) });
  }
  if (path === '/api/release-tracking/rules') return trackingAnswer(state.tracking, request.method, request.body);
  if (path === '/api/agent') return agentAnswer(state, request);
  if (path === '/api/lessons/stats') return json({ months: state.lessons });
  if (path === '/api/setup') return json({ setup: state.setup });
  if (collection === 'tokens') return tokenAnswer(state, request);
  if (path === '/api/setup/closed') {
    state.setup = { ...state.setup, closed: true };
    return json({ closed: true });
  }
  if (path === '/api/project-overview') return overview(state);
  if (collection === 'projects') return projectAnswer(state, request);
  if (path === '/api/tickets') {
    const counted = ticketCountAnswer(state, request.url);
    if (counted !== null) return counted;
    const total = state.heldTickets[request.url.searchParams.get('project') ?? ''] ?? 0;
    return json({ tickets: [], total, limit: 200, offset: 0 });
  }
  if (collection === 'tickets') return ticketAnswer(state, request);
  return NOT_FOUND();
}

function openWorkflow(): Workflow {
  const made = workflowOf();
  return { ...made, statuses: made.statuses.map((status) => ({ ...status, category: 'open' })) };
}

export function stateOf(overrides: Partial<SettingsState> = {}): SettingsState {
  return {
    role: 'admin',
    installation: { name: 'Acme Desk', accent: '#4f46e5' },
    people: [PERSON],
    removedLogins: [],
    githubApp: true,
    projects: [SHOP, KIOSK],
    repoStates: [],
    openTickets: {},
    heldTickets: {},
    environmentsOfOverview: null,
    usedKeys: [],
    sources: [],
    retiredKeys: [],
    kinds: KINDS,
    sourceTickets: {},
    environments: {},
    rules: [],
    previewWithoutStar: null,
    deskRules: [],
    lessons: [],
    matching: null,
    tracking: trackingState(),
    heldFixes: {},
    readings: {},
    workflow: openWorkflow(),
    statusTickets: {},
    untracked: [],
    preview: { errors: 128, tickets: 3, days: 14 },
    agent: AGENT,
    setup: { ...NOTHING_SET_UP, project: { key: 'SHOP', name: 'Online shop' } },
    aiTokens: [],
    scan: {
      sources: [
        {
          source: 'logs',
          status: 'ok',
          read: 7,
          accepted: 7,
          ignored: 0,
          rejected: 0,
          failed: 0,
          truncated: false,
          error: null,
        },
      ],
    },
    ...overrides,
  };
}

export async function openSettings(path: string, overrides: Partial<SettingsState> = {}): Promise<SettingsDesk> {
  const state = stateOf(overrides);
  const answers = new Map<string, Answer>();
  const calls: Call[] = [];
  const router = createMemoryRouter(DESK_ROUTES, { initialEntries: [path] });
  const arrive = (sourceKey: string) => {
    const source = state.sources.find((found) => found.key === sourceKey);
    if (source === undefined) throw new Error(`no source ${sourceKey}`);
    const first = { key: `${source.project}-1`, title: 'checkout: TypeError in sumCart', project: source.project };
    state.sourceTickets[sourceKey] = { count: 1, first };
    state.setup = { ...state.setup, firstTicket: first, have: { ...state.setup.have, tickets: true } };
    state.sources = state.sources.map((found) =>
      found.key === sourceKey ? { ...found, health: 'healthy', lastErrorAt: AT } : found,
    );
  };
  const fetch: FetchLike = async (target, init) => {
    const url = new URL(target, 'http://desk.invalid');
    const method = init.method ?? 'GET';
    const body: unknown = typeof init.body === 'string' ? JSON.parse(init.body) : undefined;
    calls.push({ method, path: `${url.pathname}${url.search}`, body });
    const key = `${method} ${url.pathname}`;
    let answer = answers.get(key);
    if (typeof answer === 'object' && 'held' in answer) {
      await answer.held;
      answer = answers.get(key);
    }
    if (answer === 'hang') return new Promise<Response>(() => {});
    if (answer === 'down') throw new TypeError('Failed to fetch');
    if (answer === 'slow') await new Promise((later) => setTimeout(later, SLOW_MS));
    else if (answer !== undefined && 'status' in answer) return json(answer.body, answer.status);
    if (url.pathname === '/api/ingest/errors' || url.pathname.startsWith('/otlp/')) {
      const source = state.setup.source;
      if (source !== null) arrive(source.key);
      return json({ accepted: 1 }, 202);
    }
    return deskAnswer(state, { method, url, body, parts: url.pathname.split('/') });
  };
  const watch = createSessionWatch();
  const api = createApiClient({ fetch, onUnauthorized: watch.lost });
  await render(
    <ApiContext.Provider value={api}>
      <SessionWatchContext.Provider value={watch}>
        <InstallationGate>
          <RouterProvider router={router} />
        </InstallationGate>
      </SessionWatchContext.Provider>
    </ApiContext.Provider>,
  );
  return {
    state,
    calls,
    path: () => `${router.state.location.pathname}${router.state.location.search}`,
    go: async (to) => {
      await router.navigate(to);
    },
    goOnceAt: (path, to) =>
      new Promise((resolve) => {
        const stop = router.subscribe((next) => {
          if (next.location.pathname !== path) return;
          stop();
          resolve(router.navigate(to));
        });
      }),
    writes: () => calls.filter((call) => call.method !== 'GET'),
    override: (request, status, body) => {
      answers.set(request, { status, body });
    },
    hang: (request) => {
      answers.set(request, 'hang');
    },
    slow: (request) => {
      answers.set(request, 'slow');
    },
    down: (request) => {
      answers.set(request, 'down');
    },
    hold: (request) => {
      let open = () => {};
      const mine = {
        held: new Promise<void>((resolve) => {
          open = resolve;
        }),
      };
      answers.set(request, mine);
      return () => {
        if (answers.get(request) === mine) answers.delete(request);
        open();
      };
    },
    back: async () => {
      await router.navigate(-1);
    },
    restore: (request) => {
      answers.delete(request);
    },
    arrive,
    change: (key, fields) => {
      const current = state.projects.find((project) => project.key === key);
      if (current === undefined) throw new Error(`no project ${key}`);
      replaceProject(state, { ...current, ...fields, revision: current.revision + 1 });
    },
  };
}
