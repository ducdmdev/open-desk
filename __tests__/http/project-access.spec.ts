import type { DeskDb } from '@desk/database/schema.ts';
import { pullEvidence } from '@desk/database/schemas/pull-evidence.ts';
import { linkPull } from '@desk/domain/pr-links.ts';
import { SYSTEM_ACCESS } from '@desk/domain/project-access.ts';
import { type AccessKind, type AccessWorld, type SendInit, withAccessWorld } from '@tests/fixtures/access-world.ts';
import { liveRoutes } from '@tests/fixtures/routes.ts';
import { eq, sql } from 'drizzle-orm';
import { describe, test } from 'vitest';
import { z } from 'zod';

const WALK_TIMEOUT_MS = 300_000;
const HIDDEN_WORDS = ['quokka', 'zzqxjk', 'beefbeef', 'deaddead'];
const UNKNOWN_WORDS: readonly (readonly [string, string])[] = [
  ['ZZQXJK', 'YYQXJK'],
  ['zzqxjk', 'yyqxjk'],
  ['QUOKKA', 'WOMBAT'],
  ['quokka', 'wombat'],
  ['beefbeef', 'feedfeed'],
];

type RestStep = {
  method: string;
  path: string;
  body?: unknown;
  form?: () => FormData;
  as?: SendInit['as'];
  expect: [number, number];
  shows?: true;
  echo?: string[];
};

type ToolStep = {
  args: Record<string, unknown>;
  expect: [string, string];
  shows?: true;
  echo?: string[];
};

type Extra = Omit<RestStep, 'method' | 'path' | 'expect'>;

function call(method: string, path: string, expected: [number, number], extra: Extra = {}): RestStep {
  return { method, path, expect: expected, ...extra };
}

function use(args: Record<string, unknown>, expected: [string, string], extra: Omit<ToolStep, 'args' | 'expect'> = {}) {
  return { args, expect: expected, ...extra };
}

function upload(fileName: string): () => FormData {
  return () => {
    const form = new FormData();
    form.set('file', new File([`# ${fileName}`], fileName, { type: 'text/markdown' }));
    form.set('confirmNoPersonalData', 'true');
    return form;
  };
}

type Facts = {
  workflow: { revision: string; statuses: Record<string, unknown>[]; transitions: Record<string, unknown>[] };
  rules: { revision: string };
};

const filters = (text: string, project: string) => ({
  text,
  origin: { source: null, project },
  assignee: { kind: 'all' },
  label: null,
  severity: null,
  priority: null,
  environment: null,
});

const environment = (repo: string) => ({
  key: 'extra',
  name: 'extra',
  versionUrl: 'https://extra.example.test/version',
  versionField: 'commit',
  repo,
  isClosing: true,
  statusKey: null,
  graceMs: 0,
  pollIntervalMs: 60_000,
  enabled: true,
});

const source = (key: string) => ({
  key,
  displayName: 'another source',
  kind: 'collector',
  environment: 'dev',
  settings: { environmentTag: 'dev', payload: 'redacted' },
});

const heartbeat = (errorSourceKey: string, version: string) => ({
  errorSourceKey,
  collectorVersion: version,
  environmentTag: 'dev',
  payload: 'redacted',
  intervalMs: 60_000,
  sources: [],
});

function restSteps(world: AccessWorld, facts: Facts): Record<string, RestStep[]> {
  const { keys: k, ids, refs, people, collectors, tokens } = world;
  const work = (title: string, project?: string) => ({
    type: 'task',
    title,
    summary: 'why',
    acceptanceCriteria: 'done',
    ...(project === undefined ? {} : { project }),
  });
  const ticketPage = (suffix: string): RestStep[] => [
    call('GET', `/api/tickets/${k.b1}${suffix}`, [404, 200], { shows: true }),
    call('GET', `/api/tickets/${k.a1}${suffix}`, [200, 200]),
  ];
  return {
    'ALL /mcp': [call('GET', '/mcp', [401, 401], { as: 'nobody' })],
    'GET /health': [call('GET', '/health', [200, 200], { as: 'nobody' })],
    'GET /health/version': [call('GET', '/health/version', [200, 200], { as: 'nobody' })],
    'GET /api/installation': [call('GET', '/api/installation', [200, 200])],
    'PUT /api/installation': [call('PUT', '/api/installation', [400, 400], { body: {} })],
    'GET /api/agent': [call('GET', '/api/agent', [200, 200], { shows: true })],
    'PUT /api/agent': [
      call('PUT', '/api/agent', [200, 200], { body: { model: 'claude-opus-5-5', dailyUsdCap: 5 }, shows: true }),
    ],
    'POST /api/auth/bootstrap': [call('POST', '/api/auth/bootstrap', [404, 404], { body: {}, as: 'nobody' })],
    'GET /api/auth/github/start': [call('GET', '/api/auth/github/start', [302, 302], { as: 'nobody' })],
    'GET /api/auth/github/callback': [call('GET', '/api/auth/github/callback', [302, 302], { as: 'nobody' })],
    'POST /api/auth/logout': [call('POST', '/api/auth/logout', [204, 204])],
    'GET /api/sessions': [call('GET', '/api/sessions', [200, 200])],
    'DELETE /api/sessions/:id': [call('DELETE', `/api/sessions/${ids.bView}`, [404, 404])],
    'GET /api/me': [call('GET', '/api/me', [200, 200])],
    'GET /api/activity': [
      call('GET', '/api/activity', [200, 200], { shows: true }),
      call('GET', '/api/activity?by=me', [200, 200], { shows: true }),
      call('GET', '/api/activity?by=clients', [200, 200]),
      call('GET', `/api/activity?by=${people.alice}`, [200, 200], { shows: true }),
      call('GET', '/api/activity?project=APPA', [200, 200]),
      call('GET', '/api/activity?project=ZZQXJK', [400, 200], { shows: true }),
    ],
    'GET /api/me/queue': [call('GET', '/api/me/queue', [200, 200], { shows: true })],
    'GET /api/me/notifications': [
      call('GET', '/api/me/notifications', [200, 200], { shows: true }),
      call('GET', '/api/me/notifications?read=true', [200, 200], { shows: true }),
    ],
    'POST /api/me/notifications/:id/read': [
      call('POST', `/api/me/notifications/${ids.bNotification}/read`, [404, 200]),
      call('POST', `/api/me/notifications/${ids.aNotification}/read`, [200, 200]),
    ],
    'POST /api/me/notifications/read-all': [call('POST', '/api/me/notifications/read-all', [200, 200])],
    'GET /api/me/board-views': [call('GET', '/api/me/board-views', [200, 200], { shows: true })],
    'POST /api/me/board-views': [
      call('POST', '/api/me/board-views', [400, 201], {
        body: { name: 'mine', filters: filters('quokka', 'ZZQXJK') },
        shows: true,
      }),
      call('POST', '/api/me/board-views', [201, 201], { body: { name: 'more', filters: filters('apple', 'APPA') } }),
    ],
    'DELETE /api/me/board-views/:id': [
      call('DELETE', `/api/me/board-views/${ids.bView}`, [404, 200]),
      call('DELETE', `/api/me/board-views/${ids.aView}`, [200, 200]),
    ],
    'GET /api/people': [call('GET', '/api/people', [200, 200])],
    'GET /.well-known/oauth-authorization-server': [
      call('GET', '/.well-known/oauth-authorization-server', [200, 200], { as: 'nobody' }),
    ],
    'GET /.well-known/oauth-protected-resource': [
      call('GET', '/.well-known/oauth-protected-resource', [200, 200], { as: 'nobody' }),
    ],
    'GET /.well-known/oauth-protected-resource/mcp': [
      call('GET', '/.well-known/oauth-protected-resource/mcp', [200, 200], { as: 'nobody' }),
    ],
    'POST /oauth/register': [call('POST', '/oauth/register', [400, 400], { body: {}, as: 'nobody' })],
    'GET /oauth/authorize': [call('GET', '/oauth/authorize', [400, 400], { as: 'nobody' })],
    'POST /oauth/token': [call('POST', '/oauth/token', [400, 400], { body: {}, as: 'nobody' })],
    'GET /api/oauth/authorizations/:request': [call('GET', `/api/oauth/authorizations/${ids.bView}`, [404, 404])],
    'POST /api/oauth/authorizations/:request/decision': [
      call('POST', `/api/oauth/authorizations/${ids.bView}/decision`, [404, 404], { body: { decision: 'approve' } }),
    ],
    'GET /api/users': [call('GET', '/api/users', [200, 200], { shows: true })],
    'POST /api/users': [call('POST', '/api/users', [201, 201], { body: { githubLogin: 'carol' } })],
    'PATCH /api/users/:id': [
      call('PATCH', `/api/users/${collectors.quokka}`, [404, 200], { body: { disabled: false }, shows: true }),
      call('PATCH', `/api/users/${people.alice}`, [200, 200], { body: { internalTeam: true } }),
    ],
    'GET /api/tokens': [call('GET', '/api/tokens', [200, 200], { shows: true })],
    'POST /api/tokens': [
      call('POST', '/api/tokens', [404, 201], {
        body: { name: 'another', ttlDays: 1, scopes: ['collector'], errorSourceKey: 'quokka-push' },
      }),
      call('POST', '/api/tokens', [201, 201], {
        body: { name: 'more', ttlDays: 1, scopes: ['collector'], errorSourceKey: 'apple-push' },
      }),
    ],
    'DELETE /api/tokens/:id': [call('DELETE', `/api/tokens/${tokens.quokka}`, [404, 200], { shows: true })],
    'GET /api/ticket-templates': [call('GET', '/api/ticket-templates', [200, 200])],
    'GET /api/tickets': [
      call('GET', '/api/tickets', [200, 200], { shows: true }),
      call('GET', '/api/tickets?view=board', [200, 200], { shows: true }),
      call('GET', '/api/tickets?boardVisibility=archive', [200, 200]),
      call('GET', '/api/tickets?closedOnBoard=true', [200, 200]),
      call('GET', '/api/tickets?closedOnBoard=false', [200, 200], { shows: true }),
      call('GET', '/api/tickets?view=board&createdBy=me', [200, 200], { shows: true }),
      call('GET', '/api/tickets?assignee=me', [200, 200], { shows: true }),
      call('GET', '/api/tickets?label=bug', [200, 200], { shows: true }),
      call('GET', '/api/tickets?project=ZZQXJK', [200, 200], { shows: true }),
      call('GET', '/api/tickets?repo=acme/quokka-app', [200, 200], { shows: true }),
      call('GET', '/api/tickets?text=quokka', [200, 200], { shows: true }),
      call('GET', `/api/tickets?text=${k.b1}`, [200, 200], { shows: true }),
      call('GET', `/api/tickets?text=${refs.b}`, [200, 200]),
      call('GET', '/api/tickets?text=orchard', [200, 200], { shows: true }),
      call('GET', `/api/tickets?fingerprintId=${ids.bFingerprint}`, [200, 200], { shows: true }),
    ],
    'GET /api/tickets/choices': [
      call('GET', '/api/tickets/choices?view=board', [200, 200], { shows: true }),
      call('GET', '/api/tickets/choices?view=board&createdBy=me', [200, 200]),
      call('GET', '/api/tickets/choices?view=board&project=ZZQXJK', [200, 200], { shows: true }),
      call('GET', '/api/tickets/choices?view=board&text=quokka', [200, 200]),
      call('GET', '/api/tickets/choices?view=board&environment=dev&place=ZZQXJK:dev', [200, 200]),
    ],
    'POST /api/tickets': [
      call('POST', '/api/tickets', [400, 201], { body: work('new work', 'ZZQXJK') }),
      call('POST', '/api/tickets', [201, 201], { body: work('more work', 'APPA') }),
      call('POST', '/api/tickets', [201, 201], { body: work('loose work') }),
    ],
    'GET /api/tickets/:key': [
      ...ticketPage(''),
      call('GET', `/api/tickets/${k.b2}`, [404, 200], { shows: true }),
      call('GET', `/api/tickets/${k.a2}`, [200, 200], { shows: true }),
      call('GET', `/api/tickets/${k.a3}`, [200, 200], { shows: true }),
      call('GET', `/api/tickets/${k.aShared}`, [200, 200]),
    ],
    'GET /api/tickets/:key/lifecycle': ticketPage('/lifecycle'),
    'GET /api/tickets/:key/history': ticketPage('/history'),
    'GET /api/tickets/:key/brief': ticketPage('/brief'),
    'GET /api/tickets/:key/triage-runs': [
      call('GET', `/api/tickets/${k.bError}/triage-runs`, [404, 200], { shows: true }),
      call('GET', `/api/tickets/${k.aError}/triage-runs`, [200, 200]),
    ],
    'GET /api/tickets/:key/attachments': ticketPage('/attachments'),
    'GET /api/tickets/:key/attachments/:id': [
      call('GET', `/api/tickets/${k.b1}/attachments/${ids.bAttachment}`, [404, 200], { shows: true }),
      call('GET', `/api/tickets/${k.a1}/attachments/${ids.bAttachment}`, [404, 404]),
      call('GET', `/api/tickets/${k.a1}/attachments/${ids.aAttachment}`, [200, 200]),
    ],
    'GET /api/tickets/:key/project-move': [
      call('GET', `/api/tickets/${k.b1}/project-move?project=APPA`, [404, 200]),
      call('GET', `/api/tickets/${k.a1}/project-move?project=ZZQXJK`, [400, 200]),
      call('GET', `/api/tickets/${k.a1}/project-move?project=APPA`, [200, 200]),
    ],
    'POST /api/tickets/archive': [
      call('POST', '/api/tickets/archive', [200, 200], { body: { keys: [k.b1] } }),
      call('POST', '/api/tickets/archive', [200, 200], { body: { keys: [k.a1] } }),
    ],
    'PATCH /api/tickets/:key': [
      call('PATCH', `/api/tickets/${k.b1}`, [404, 200], { body: { title: 'renamed' }, shows: true }),
      call('PATCH', `/api/tickets/${k.a4}`, [400, 200], { body: { project: 'ZZQXJK' }, shows: true }),
      call('PATCH', `/api/tickets/${k.a1}`, [200, 200], { body: { title: 'apple renamed' } }),
    ],
    'PUT /api/tickets/:key/assignees': [
      call('PUT', `/api/tickets/${k.b1}/assignees`, [404, 200], { body: { assignees: [people.alice] }, shows: true }),
      call('PUT', `/api/tickets/${k.a1}/assignees`, [200, 200], { body: { assignees: [people.alice] } }),
    ],
    'PUT /api/tickets/:key/labels': [
      call('PUT', `/api/tickets/${k.b1}/labels`, [404, 200], { body: { add: ['walked'], remove: [] }, shows: true }),
      call('PUT', `/api/tickets/${k.a1}/labels`, [200, 200], { body: { add: ['walked'], remove: [] } }),
    ],
    'GET /api/users/assignable': [call('GET', '/api/users/assignable', [200, 200])],
    'POST /api/tickets/:key/status': [
      call('POST', `/api/tickets/${k.b1}/status`, [404, 200], { body: { status: 'ready' }, shows: true }),
      call('POST', `/api/tickets/${k.a1}/status`, [200, 200], { body: { status: 'ready' } }),
    ],
    'POST /api/tickets/:key/comments': [
      call('POST', `/api/tickets/${k.b1}/comments`, [404, 201], { body: { body: 'a note' } }),
      call('POST', `/api/tickets/${k.a1}/comments`, [201, 201], { body: { body: 'a note' } }),
      call('POST', `/api/tickets/${k.b1}/comments`, [404, 201], { body: { body: 'yes', answers: ids.bQuestion } }),
      call('POST', `/api/tickets/${k.a1}/comments`, [404, 404], { body: { body: 'yes', answers: ids.bQuestion } }),
      call('POST', `/api/tickets/${k.a1}/comments`, [201, 201], { body: { body: 'yes', answers: ids.aQuestion } }),
    ],
    'PATCH /api/tickets/:key/comments/:id': [
      call('PATCH', `/api/tickets/${k.b1}/comments/${ids.bComment}`, [404, 409], { body: { body: 'changed' } }),
      call('PATCH', `/api/tickets/${k.a1}/comments/${ids.bComment}`, [404, 404], { body: { body: 'changed' } }),
      call('PATCH', `/api/tickets/${k.a1}/comments/${ids.aComment}`, [409, 409], { body: { body: 'changed' } }),
    ],
    'POST /api/tickets/:key/links': [
      call('POST', `/api/tickets/${k.b1}/links`, [404, 201], {
        body: { kind: 'commit', url: 'https://github.com/acme/quokka-app/commit/abc' },
        shows: true,
      }),
      call('POST', `/api/tickets/${k.a1}/links`, [201, 201], {
        body: { kind: 'commit', url: 'https://github.com/acme/apple/commit/abc' },
      }),
    ],
    'PUT /api/tickets/:key/relations/:kind/:relatedKey': [
      call('PUT', `/api/tickets/${k.a4}/relations/blocked_by/${k.b1}`, [404, 200]),
      call('PUT', `/api/tickets/${k.b4}/relations/blocked_by/${k.a1}`, [404, 200]),
      call('PUT', `/api/tickets/${k.a4}/relations/blocked_by/${k.a3}`, [200, 200]),
    ],
    'GET /api/tickets/:key/link-candidates': [
      call('GET', `/api/tickets/${k.b1}/link-candidates?kind=parent`, [404, 200], { shows: true }),
      call('GET', `/api/tickets/${k.a1}/link-candidates?kind=blocked_by`, [200, 200], { shows: true }),
      call('GET', `/api/tickets/${k.a1}/link-candidates?kind=parent&text=quokka`, [200, 200], { shows: true }),
      call('GET', `/api/tickets/${k.aError}/link-candidates?kind=same`, [200, 200]),
    ],
    'DELETE /api/tickets/:key/relations/:kind/:relatedKey': [
      call('DELETE', `/api/tickets/${k.a1}/relations/blocked_by/${k.b1}`, [404, 200]),
      call('DELETE', `/api/tickets/${k.a2}/relations/parent/${k.b2}`, [404, 200]),
      call('DELETE', `/api/tickets/${k.a4}/relations/blocked_by/${k.a3}`, [200, 200]),
    ],
    'PUT /api/tickets/:key/fixes/required': [
      call('PUT', `/api/tickets/${k.bError}/fixes/required`, [404, 200], {
        body: { url: 'https://github.com/acme/quokka-app/pull/43', required: true },
        shows: true,
      }),
      call('PUT', `/api/tickets/${k.a1}/fixes/required`, [404, 404], {
        body: { url: 'https://github.com/acme/quokka-app/pull/43', required: true },
      }),
    ],
    'POST /api/tickets/:key/retriage': [
      call('POST', `/api/tickets/${k.bError}/retriage`, [404, 202], { shows: true }),
      call('POST', `/api/tickets/${k.aError}/retriage`, [202, 202]),
    ],
    'PUT /api/tickets/:key/mute': [
      call('PUT', `/api/tickets/${k.bError}/mute`, [404, 200], { body: { muted: true }, shows: true }),
      call('PUT', `/api/tickets/${k.aError}/mute`, [200, 200], { body: { muted: true } }),
    ],
    'PUT /api/tickets/:key/group': [
      call('PUT', `/api/tickets/${k.aShared}/group`, [404, 409], { body: { under: k.bError } }),
      call('PUT', `/api/tickets/${k.bShared}/group`, [404, 409], { body: { under: k.aError } }),
    ],
    'DELETE /api/tickets/:key/group': [
      call('DELETE', `/api/tickets/${k.bError}/group`, [404, 409]),
      call('DELETE', `/api/tickets/${k.aError}/group`, [409, 409]),
    ],
    'POST /api/tickets/:key/attachments': [
      call('POST', `/api/tickets/${k.b1}/attachments`, [404, 201], { form: upload('more.md') }),
      call('POST', `/api/tickets/${k.a1}/attachments`, [201, 201], { form: upload('more.md') }),
    ],
    'DELETE /api/tickets/:key/attachments/:id': [
      call('DELETE', `/api/tickets/${k.a1}/attachments/${ids.bAttachment}`, [404, 404]),
      call('DELETE', `/api/tickets/${k.b1}/attachments/${ids.bAttachment}`, [404, 200]),
      call('DELETE', `/api/tickets/${k.a1}/attachments/${ids.aAttachment}`, [200, 200]),
    ],
    'GET /api/workflow': [call('GET', '/api/workflow', [200, 200])],
    'PUT /api/workflow': [
      call('PUT', '/api/workflow', [403, 409], {
        body: { revision: 'stale', statuses: facts.workflow.statuses, transitions: [] },
      }),
    ],
    'PUT /api/workflow/statuses': [
      call('PUT', '/api/workflow/statuses', [403, 200], { body: { statuses: facts.workflow.statuses } }),
    ],
    'PUT /api/workflow/transitions': [
      call('PUT', '/api/workflow/transitions', [403, 200], { body: { transitions: facts.workflow.transitions } }),
    ],
    'DELETE /api/workflow/statuses/:key': [
      call('DELETE', '/api/workflow/statuses/in-progress?moveTo=backlog', [403, 200]),
    ],
    'GET /api/release-tracking/rules': [call('GET', '/api/release-tracking/rules', [200, 200], { shows: true })],
    'PUT /api/release-tracking/rules': [
      call('PUT', '/api/release-tracking/rules', [403, 200], {
        body: { revision: facts.rules.revision, rules: [] },
      }),
    ],
    'GET /api/projects': [call('GET', '/api/projects', [200, 200], { shows: true })],
    'GET /api/projects/key-suggestion': [
      call('GET', '/api/projects/key-suggestion?name=zzqxjk', [200, 200], { echo: ['zzqxjk'] }),
    ],
    'GET /api/projects/:key': [
      call('GET', '/api/projects/ZZQXJK', [404, 200], { shows: true }),
      call('GET', '/api/projects/APPA', [200, 200]),
    ],
    'POST /api/projects': [
      call('POST', '/api/projects', [409, 409], { body: { key: 'ZZQXJK', name: 'another' }, echo: ['zzqxjk'] }),
      call('POST', '/api/projects', [409, 409], { body: { key: 'NEWA', name: 'quokka shop' }, echo: ['quokka shop'] }),
      call('POST', '/api/projects', [409, 409], {
        body: { key: 'NEWB', name: 'new b', repos: ['acme/quokka-app'] },
        echo: ['acme/quokka-app'],
      }),
    ],
    'PATCH /api/projects/:key': [
      call('PATCH', '/api/projects/ZZQXJK', [404, 200], { body: { revision: 2, description: 'changed' }, shows: true }),
      call('PATCH', '/api/projects/APPA', [409, 409], {
        body: { revision: 2, repos: ['acme/apple', 'acme/quokka-app'] },
        echo: ['acme/quokka-app'],
      }),
      call('PATCH', '/api/projects/APPA', [200, 200], { body: { revision: 2, description: 'changed' } }),
    ],
    'DELETE /api/projects/:key': [
      call('DELETE', '/api/projects/ZZQXJK?revision=3', [404, 409]),
      call('DELETE', '/api/projects/APPA?revision=3', [409, 409]),
    ],
    'GET /api/projects/:key/move-matching': [
      call('GET', '/api/projects/ZZQXJK/move-matching', [404, 200]),
      call('GET', '/api/projects/APPA/move-matching?includeFinished=true', [200, 200]),
    ],
    'POST /api/projects/:key/move-matching': [
      call('POST', '/api/projects/ZZQXJK/move-matching', [404, 409], { body: { digest: 'stale' } }),
      call('POST', '/api/projects/APPA/move-matching', [409, 409], { body: { digest: 'stale' } }),
    ],
    'GET /api/projects/:key/ignore-rules': [
      call('GET', '/api/projects/ZZQXJK/ignore-rules', [404, 200], { shows: true }),
      call('GET', '/api/projects/APPA/ignore-rules', [200, 200]),
    ],
    'POST /api/projects/:key/ignore-rules': [
      call('POST', '/api/projects/ZZQXJK/ignore-rules', [404, 201], {
        body: { field: 'service', pattern: 'extra-*', reason: 'noise' },
        shows: true,
      }),
    ],
    'POST /api/projects/:key/ignore-rules/preview': [
      call('POST', '/api/projects/ZZQXJK/ignore-rules/preview', [404, 200], {
        body: { field: 'message', pattern: '*read failed*' },
      }),
      call('POST', '/api/projects/APPA/ignore-rules/preview', [200, 200], {
        body: { field: 'message', pattern: '*read failed*' },
      }),
    ],
    'PATCH /api/projects/:key/ignore-rules/:id': [
      call('PATCH', `/api/projects/APPA/ignore-rules/${ids.bRule}`, [404, 404], { body: { enabled: false } }),
      call('PATCH', `/api/projects/ZZQXJK/ignore-rules/${ids.bRule}`, [404, 200], {
        body: { enabled: false },
        shows: true,
      }),
      call('PATCH', `/api/projects/APPA/ignore-rules/${ids.aRule}`, [200, 200], { body: { enabled: false } }),
      call('PATCH', `/api/projects/APPA/ignore-rules/${ids.deskRule}`, [404, 200], { body: { enabled: false } }),
    ],
    'DELETE /api/projects/:key/ignore-rules/:id': [
      call('DELETE', `/api/projects/APPA/ignore-rules/${ids.bRule}`, [404, 404]),
      call('DELETE', `/api/projects/ZZQXJK/ignore-rules/${ids.bRule}`, [404, 200]),
      call('DELETE', `/api/projects/APPA/ignore-rules/${ids.aRule}`, [200, 200]),
      call('DELETE', `/api/projects/APPA/ignore-rules/${ids.deskRule}`, [404, 200]),
    ],
    'GET /api/tickets/:key/ignore-suggestion': [
      call('GET', `/api/tickets/${k.bError}/ignore-suggestion`, [404, 200], { shows: true }),
      call('GET', `/api/tickets/${k.aError}/ignore-suggestion`, [200, 200]),
      call('GET', `/api/tickets/${k.a1}/ignore-suggestion`, [404, 404]),
    ],
    'GET /api/project-overview': [call('GET', '/api/project-overview', [200, 200], { shows: true })],
    'GET /api/projects/work-rules': [call('GET', '/api/projects/work-rules', [200, 200])],
    'GET /api/setup': [call('GET', '/api/setup', [200, 200])],
    'PUT /api/setup/closed': [call('PUT', '/api/setup/closed', [200, 200])],
    'GET /api/release-environments': [call('GET', '/api/release-environments', [200, 200], { shows: true })],
    'GET /api/projects/:key/environments': [
      call('GET', '/api/projects/ZZQXJK/environments', [404, 200], { shows: true }),
      call('GET', '/api/projects/APPA/environments', [200, 200]),
    ],
    'PUT /api/projects/:key/environments': [
      call('PUT', '/api/projects/ZZQXJK/environments', [404, 200], {
        body: { revision: 3, environments: [environment('acme/quokka-app')] },
        shows: true,
      }),
      call('PUT', '/api/projects/APPA/environments', [400, 400], {
        body: { revision: 3, environments: [environment('acme/quokka-app')] },
        echo: ['acme/quokka-app'],
      }),
    ],
    'POST /api/projects/:key/environments/:environment/read-now': [
      call('POST', '/api/projects/ZZQXJK/environments/extra/read-now', [404, 200], { shows: true }),
      call('POST', '/api/projects/APPA/environments/extra/read-now', [404, 404]),
    ],
    'POST /api/issues/:key/sync-now': [
      call('POST', `/api/issues/${k.b2}/sync-now`, [404, 200]),
      call('POST', `/api/issues/${k.a2}/sync-now`, [200, 200]),
    ],
    'GET /api/lessons/stats': [call('GET', '/api/lessons/stats', [200, 200])],
    'GET /api/projects/:key/error-sources': [
      call('GET', '/api/projects/ZZQXJK/error-sources', [404, 200], { shows: true }),
      call('GET', '/api/projects/APPA/error-sources', [200, 200]),
    ],
    'GET /api/projects/:key/error-sources/:source/status': [
      call('GET', '/api/projects/ZZQXJK/error-sources/quokka-push/status', [404, 200], { shows: true }),
      call('GET', '/api/projects/APPA/error-sources/quokka-push/status', [404, 404]),
      call('GET', '/api/projects/APPA/error-sources/apple-push/status', [200, 200]),
    ],
    'POST /api/projects/:key/error-sources': [
      call('POST', '/api/projects/APPA/error-sources', [409, 409], {
        body: source('quokka-push'),
        echo: ['quokka-push'],
      }),
      call('POST', '/api/projects/ZZQXJK/error-sources', [404, 201], { body: source('extra'), shows: true }),
    ],
    'PATCH /api/projects/:key/error-sources/:source': [
      call('PATCH', '/api/projects/ZZQXJK/error-sources/quokka-push', [404, 200], {
        body: { revision: 1, displayName: 'changed' },
        shows: true,
      }),
      call('PATCH', '/api/projects/APPA/error-sources/quokka-push', [404, 404], {
        body: { revision: 1, displayName: 'changed' },
      }),
    ],
    'DELETE /api/projects/:key/error-sources/:source': [
      call('DELETE', '/api/projects/APPA/error-sources/quokka-direct?revision=1', [404, 404]),
      call('DELETE', '/api/projects/ZZQXJK/error-sources/quokka-direct?revision=1', [404, 200]),
    ],
    'POST /api/projects/:key/error-sources/:source/scan-now': [
      call('POST', '/api/projects/ZZQXJK/error-sources/quokka-direct/scan-now', [404, 409]),
      call('POST', '/api/projects/APPA/error-sources/quokka-direct/scan-now', [404, 404]),
    ],
    'POST /api/projects/:key/error-sources/:source/tokens': [
      call('POST', '/api/projects/ZZQXJK/error-sources/quokka-push/tokens', [404, 409], { body: {} }),
      call('POST', '/api/projects/APPA/error-sources/quokka-push/tokens', [404, 404], { body: {} }),
    ],
    'DELETE /api/projects/:key/error-sources/:source/tokens/:token': [
      call('DELETE', '/api/projects/ZZQXJK/error-sources/quokka-push/tokens/unknown', [404, 404]),
      call('DELETE', '/api/projects/APPA/error-sources/quokka-push/tokens/unknown', [404, 404]),
    ],
    'OPTIONS /api/ingest/errors': [call('OPTIONS', '/api/ingest/errors', [403, 403], { as: 'nobody' })],
    'POST /api/ingest/errors': [
      call('POST', '/api/ingest/errors', [401, 401], { body: { message: 'boom' } }),
      call('POST', '/api/ingest/errors', [401, 401], { body: { message: 'boom' }, as: 'apple-collector' }),
    ],
    'OPTIONS /otlp/v1/logs': [call('OPTIONS', '/otlp/v1/logs', [403, 403], { as: 'nobody' })],
    'POST /otlp/v1/logs': [
      call('POST', '/otlp/v1/logs', [401, 401], { body: {} }),
      call('POST', '/otlp/v1/logs', [401, 401], { body: {}, as: 'apple-collector' }),
    ],
    'OPTIONS /otlp/v1/metrics': [call('OPTIONS', '/otlp/v1/metrics', [403, 403], { as: 'nobody' })],
    'POST /otlp/v1/metrics': [
      call('POST', '/otlp/v1/metrics', [401, 401], { body: {} }),
      call('POST', '/otlp/v1/metrics', [401, 401], { body: {}, as: 'apple-collector' }),
    ],
    'OPTIONS /otlp/v1/traces': [call('OPTIONS', '/otlp/v1/traces', [403, 403], { as: 'nobody' })],
    'POST /otlp/v1/traces': [
      call('POST', '/otlp/v1/traces', [401, 401], { body: {} }),
      call('POST', '/otlp/v1/traces', [401, 401], { body: {}, as: 'apple-collector' }),
    ],
    'POST /api/ingest/heartbeat': [
      call('POST', '/api/ingest/heartbeat', [403, 403], { body: heartbeat('quokka-push', '2.0.0') }),
      call('POST', '/api/ingest/heartbeat', [403, 403], {
        body: heartbeat('quokka-push', '2.0.0'),
        as: 'apple-collector',
      }),
      call('POST', '/api/ingest/heartbeat', [200, 200], {
        body: heartbeat('apple-push', '2.0.0'),
        as: 'apple-collector',
      }),
    ],
    'POST /api/ingest/events': [
      call('POST', '/api/ingest/events', [403, 403], { body: { errorSourceKey: 'quokka-push', events: [] } }),
      call('POST', '/api/ingest/events', [403, 403], {
        body: { errorSourceKey: 'quokka-push', events: [] },
        as: 'apple-collector',
      }),
      call('POST', '/api/ingest/events', [200, 200], {
        body: { errorSourceKey: 'apple-push', events: [] },
        as: 'apple-collector',
      }),
    ],
  };
}

function toolSteps(world: AccessWorld, facts: Facts): Record<string, ToolStep[]> {
  const { keys: k, ids, refs, people } = world;
  const png = Buffer.from('# attached').toString('base64');
  const byKey = (name: 'ok' | 'ticket_not_found' = 'ticket_not_found'): ToolStep[] => [
    use({ key: k.b1 }, [name, 'ok'], { shows: true }),
    use({ key: k.a1 }, ['ok', 'ok']),
  ];
  return {
    whoami: [use({}, ['ok', 'ok'])],
    list_statuses: [use({}, ['ok', 'ok'])],
    list_release_tracking_rules: [use({}, ['ok', 'ok'], { shows: true })],
    list_projects: [use({}, ['ok', 'ok'], { shows: true })],
    list_release_environments: [
      use({}, ['ok', 'ok'], { shows: true }),
      use({ project: 'ZZQXJK' }, ['unknown_project', 'ok'], { shows: true }),
    ],
    list_ignore_rules: [
      use({}, ['ok', 'ok'], { shows: true }),
      use({ project: 'ZZQXJK' }, ['unknown_project', 'ok'], { shows: true }),
    ],
    create_ignore_rule: [
      use({ project: 'ZZQXJK', field: 'service', pattern: 'tool-*', reason: 'noise' }, ['unknown_project', 'ok'], {
        shows: true,
      }),
    ],
    delete_ignore_rule: [
      use({ id: ids.bToolRule }, ['ignore_rule_not_found', 'ok']),
      use({ id: ids.aToolRule }, ['ok', 'ok']),
      use({ id: ids.deskToolRule }, ['ignore_rule_not_found', 'ok']),
    ],
    list_ticket_templates: [use({}, ['ok', 'ok'])],
    search_tickets: [
      use({}, ['ok', 'ok'], { shows: true }),
      use({ project: 'ZZQXJK' }, ['unknown_project', 'ok'], { shows: true }),
      use({ repo: 'acme/quokka-app' }, ['ok', 'ok'], { shows: true }),
      use({ text: 'quokka' }, ['ok', 'ok'], { shows: true }),
      use({ text: 'orchard' }, ['ok', 'ok'], { shows: true }),
      use({ assignee: 'me' }, ['ok', 'ok'], { shows: true }),
    ],
    get_ticket: [
      ...byKey(),
      use({ key: k.a2 }, ['ok', 'ok'], { shows: true }),
      use({ key: k.a3 }, ['ok', 'ok'], { shows: true }),
    ],
    get_ticket_history: byKey(),
    get_work_context: [...byKey(), use({ key: 'acme/quokka-app#1' }, ['ticket_not_found', 'ok'])],
    get_implementation_brief: byKey(),
    list_people: [use({}, ['ok', 'ok'])],
    my_queue: [use({}, ['ok', 'ok'], { shows: true })],
    list_activity: [
      use({}, ['ok', 'ok'], { shows: true }),
      use({ by: 'clients' }, ['ok', 'ok']),
      use({ project: 'APPA' }, ['ok', 'ok']),
      use({ project: 'ZZQXJK' }, ['unknown_project', 'ok'], { shows: true }),
    ],
    list_assignable_users: [use({}, ['ok', 'ok'])],
    search_errors: [
      use({}, ['ok', 'ok'], { shows: true }),
      use({ text: 'quokka' }, ['ok', 'ok'], { shows: true }),
      use({ service: 'quokka-backend' }, ['ok', 'ok'], { shows: true }),
      use({ text: refs.b }, ['ok', 'ok'], { shows: true }),
    ],
    get_error: [
      use({ key: k.bError }, ['error_not_found', 'ok'], { shows: true }),
      use({ key: refs.b }, ['error_not_found', 'ok'], { shows: true }),
      use({ key: refs.shared }, ['ok', 'ambiguous_ref'], { shows: true }),
      use({ key: k.aError }, ['ok', 'ok']),
    ],
    list_occurrences: [
      use({ key: k.bError }, ['error_not_found', 'ok'], { shows: true }),
      use({ key: refs.shared }, ['ok', 'ambiguous_ref'], { shows: true }),
      use({ key: k.aError }, ['ok', 'ok']),
    ],
    get_evidence: [
      use({ key: k.bError }, ['error_not_found', 'ok'], { shows: true }),
      use({ key: refs.shared }, ['ok', 'ambiguous_ref'], { shows: true }),
      use({ key: k.aError }, ['ok', 'ok']),
    ],
    lessons_stats: [use({}, ['ok', 'ok'])],
    list_error_sources: [
      use({}, ['ok', 'ok'], { shows: true }),
      use({ project: 'ZZQXJK' }, ['unknown_project', 'ok'], { shows: true }),
    ],
    get_error_source_status: [
      use({ key: 'quokka-push' }, ['error_source_not_found', 'ok'], { shows: true }),
      use({}, ['ok', 'ok'], { shows: true }),
    ],
    list_triage_runs: byKey(),
    list_attachments: byKey(),
    get_attachment: [
      use({ key: k.b1, attachmentId: ids.bAttachment }, ['ticket_not_found', 'ok'], { shows: true }),
      use({ key: k.a1, attachmentId: ids.bAttachment }, ['attachment_not_found', 'attachment_not_found']),
      use({ key: k.a1, attachmentId: ids.aAttachment }, ['ok', 'ok']),
    ],
    query_logs: [
      use({ errorSource: 'quokka-direct' }, ['error_source_not_found', 'ok'], { shows: true }),
      use({ errorSource: 'apple-direct' }, ['ok', 'ok']),
    ],
    search_traces: [
      use({ errorSource: 'quokka-direct', service: 'quokka-backend' }, ['error_source_not_found', 'ok']),
      use({ errorSource: 'apple-direct', service: 'apple-backend' }, ['ok', 'ok']),
    ],
    get_trace: [
      use({ errorSource: 'quokka-direct', traceId: 'beef'.repeat(8) }, ['error_source_not_found', 'trace_not_found']),
      use({ errorSource: 'apple-direct', traceId: 'a'.repeat(32) }, ['trace_not_found', 'trace_not_found']),
    ],
    create_project: [
      use({ key: 'ZZQXJK', name: 'another' }, ['key_taken', 'key_taken'], { echo: ['zzqxjk'] }),
      use({ key: 'NEWC', name: 'new c', repos: ['acme/quokka-app'] }, ['repo_issues_taken', 'repo_issues_taken'], {
        echo: ['acme/quokka-app'],
      }),
    ],
    update_project: [
      use({ key: 'ZZQXJK', revision: 3, description: 'changed again' }, ['project_not_found', 'project_changed'], {
        shows: true,
      }),
    ],
    create_ticket: [
      use({ type: 'task', title: 'new work', summary: 'why', acceptanceCriteria: 'done', project: 'ZZQXJK' }, [
        'unknown_project',
        'ok',
      ]),
      use({ type: 'task', title: 'more work', summary: 'why', acceptanceCriteria: 'done', project: 'APPA' }, [
        'ok',
        'ok',
      ]),
    ],
    update_ticket_status: [
      use({ key: k.b1, status: 'backlog' }, ['ticket_not_found', 'ok'], { shows: true }),
      use({ key: k.a1, status: 'backlog' }, ['ok', 'ok']),
    ],
    update_ticket_fields: [
      use({ key: k.b1, patch: { title: 'renamed again' } }, ['ticket_not_found', 'ok'], { shows: true }),
      use({ key: k.a1, patch: { project: 'ZZQXJK' } }, ['unknown_project', 'ok'], { shows: true }),
      use({ key: k.b1, patch: { addLabels: ['flaky'] } }, ['ticket_not_found', 'ok'], { shows: true }),
      use({ key: k.a4, patch: { addLabels: ['flaky'], removeLabels: ['regression'] } }, ['ok', 'ok']),
    ],
    set_ticket_assignees: [
      use({ key: k.b1, assignees: [people.rita] }, ['ticket_not_found', 'ok'], { shows: true }),
      use({ key: k.a4, assignees: [people.rita] }, ['ok', 'ok']),
      use({ key: k.b1, add: [people.rita] }, ['ticket_not_found', 'ok'], { shows: true }),
      use({ key: k.a4, remove: [people.rita] }, ['ok', 'ok']),
    ],
    add_comment: [
      use({ key: k.b1, body: 'another note' }, ['ticket_not_found', 'ok']),
      use({ key: k.a4, body: 'another note' }, ['ok', 'ok']),
      use({ key: k.a4, body: 'an answer', answers: ids.bQuestion }, ['question_not_found', 'question_not_found']),
      use({ key: k.b1, body: 'an answer', answers: ids.bQuestion }, ['ticket_not_found', 'ok']),
    ],
    ask_person: [
      use({ key: k.b1, question: 'may the read be retried?' }, ['ticket_not_found', 'ok']),
      use({ key: k.a1, question: 'may the read be retried?' }, ['ok', 'ok']),
      use({ key: k.a4, question: 'who decides this?', person: 'alice' }, ['ok', 'ok']),
    ],
    edit_comment: [
      use({ key: k.b1, commentId: ids.bComment, body: 'changed' }, ['ticket_not_found', 'comment_has_reply']),
      use({ key: k.a4, commentId: ids.bComment, body: 'changed' }, ['comment_not_found', 'comment_not_found']),
    ],
    link_pr: [
      use({ key: k.b1, url: 'https://github.com/acme/quokka-app/pull/9' }, ['ticket_not_found', 'ok']),
      use({ key: k.a4, url: 'https://github.com/acme/apple/pull/9' }, ['ok', 'ok']),
    ],
    link_ticket: [
      use({ key: k.b1, kind: 'trace', url: 'https://example.test/trace/1' }, ['ticket_not_found', 'ok']),
      use({ key: k.a4, kind: 'trace', url: 'https://example.test/trace/1' }, ['ok', 'ok']),
    ],
    add_ticket_relation: [
      use({ key: k.a4, kind: 'parent', relatedKey: k.b3 }, ['ticket_not_found', 'ok']),
      use({ key: k.a4, kind: 'parent', relatedKey: k.a3 }, ['ok', 'parent_exists']),
      use({ key: k.a2, kind: 'parent', relatedKey: k.a3 }, ['parent_exists', 'parent_exists']),
    ],
    remove_ticket_relation: [
      use({ key: k.b4, kind: 'blocked_by', relatedKey: k.b1 }, ['ticket_not_found', 'ok']),
      use({ key: k.a4, kind: 'parent', relatedKey: k.a3 }, ['ok', 'ok']),
    ],
    set_fix_required: [
      use(
        { key: k.bError, url: 'https://github.com/acme/quokka-app/pull/43', required: true },
        ['ticket_not_found', 'ok'],
        { shows: true },
      ),
    ],
    mute_fingerprint: [
      use({ key: k.bError }, ['ticket_not_found', 'ok'], { shows: true }),
      use({ key: k.aError }, ['ok', 'ok']),
    ],
    group_ticket: [
      use({ key: k.aShared, under: k.bError }, ['under_not_found', 'different_project']),
      use({ key: k.bShared, under: k.aError }, ['ticket_not_found', 'different_project']),
    ],
    ungroup_ticket: [
      use({ key: k.bError }, ['ticket_not_found', 'not_grouped']),
      use({ key: k.aError }, ['not_grouped', 'not_grouped']),
    ],
    retriage: [
      use({ key: k.bError }, ['ticket_not_found', 'ok'], { shows: true }),
      use({ key: k.aError }, ['ok', 'ok']),
    ],
    triage_feedback: [
      use({ key: k.bError, verdict: 'correct' }, ['lesson_not_found', 'ok'], { shows: true }),
      use({ key: k.aError, verdict: 'correct' }, ['ok', 'ok']),
    ],
    sync_issue_now: [use({ key: k.b2 }, ['ticket_not_found', 'ok'], { shows: true }), use({ key: k.a2 }, ['ok', 'ok'])],
    add_attachment: [
      use({ key: k.b1, fileName: 'x.md', contentBase64: png, confirmNoPersonalData: true }, ['ticket_not_found', 'ok']),
      use({ key: k.a4, fileName: 'x.md', contentBase64: png, confirmNoPersonalData: true }, ['ok', 'ok']),
    ],
    remove_attachment: [
      use({ key: k.a4, attachmentId: ids.bAttachment }, ['attachment_not_found', 'attachment_not_found']),
      use({ key: k.b1, attachmentId: ids.aAttachment }, ['ticket_not_found', 'attachment_not_found']),
    ],
    set_workflow: [
      use({ revision: 'stale', statuses: facts.workflow.statuses, transitions: [] }, ['forbidden', 'workflow_changed']),
    ],
    delete_workflow_status: [
      use({ key: 'in-review', moveTo: 'backlog', revision: 'stale' }, ['forbidden', 'workflow_changed']),
    ],
    set_release_tracking_rules: [use({ revision: facts.rules.revision, rules: [] }, ['forbidden', 'rules_changed'])],
    move_matching_tickets: [
      use({ project: 'ZZQXJK' }, ['unknown_project', 'ok']),
      use({ project: 'APPA', includeFinished: true }, ['ok', 'ok']),
      use({ project: 'ZZQXJK', mode: 'move', digest: 'stale' }, ['unknown_project', 'preview_changed']),
      use({ project: 'APPA', mode: 'move', digest: 'stale' }, ['preview_changed', 'preview_changed']),
    ],
    remove_project: [
      use({ key: 'ZZQXJK', revision: 4 }, ['project_not_found', 'project_in_use']),
      use({ key: 'APPA', revision: 3 }, ['default_project', 'default_project']),
    ],
  };
}

type Rows = Map<string, Map<string, Record<string, unknown>>>;

async function snapshot(db: DeskDb): Promise<Rows> {
  const tables = await db.execute<{ name: string }>(
    sql`SELECT table_name AS name FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE'`,
  );
  const taken: Rows = new Map();
  for (const { name } of tables) {
    const rows = await db.execute<{ row: string }>(
      sql`SELECT row_to_json(t)::text AS row FROM ${sql.identifier(name)} t`,
    );
    const byId = new Map<string, Record<string, unknown>>();
    for (const { row } of rows) {
      const parsed = z.record(z.string(), z.unknown()).parse(JSON.parse(row));
      byId.set(typeof parsed.id === 'string' ? parsed.id : row, parsed);
    }
    taken.set(name, byId);
  }
  return taken;
}

type Hidden = { words: string[]; owned: Set<string> };

async function hiddenFacts(world: AccessWorld, rows: Rows): Promise<Hidden> {
  const of = (table: string) => [...(rows.get(table) ?? new Map<string, Record<string, unknown>>()).values()];
  const project = of('projects').find((row) => row.key === 'ZZQXJK');
  if (project === undefined) throw new Error('no hidden project');
  const roots = new Set<unknown>([project.id]);
  for (const table of ['tickets', 'error_sources', 'fingerprints', 'release_environments']) {
    for (const row of of(table)) if (row.project_id === project.id) roots.add(row.id);
  }
  const owned = new Set<string>();
  for (const id of roots) owned.add(String(id));
  const owners = ['project_id', 'ticket_id', 'error_source_id', 'fingerprint_id'];
  for (const byId of rows.values()) {
    for (const row of byId.values()) {
      if (typeof row.id === 'string' && owners.some((column) => roots.has(row[column]))) owned.add(row.id);
    }
  }
  for (const id of [world.ids.bView, world.tokens.quokka, world.collectors.quokka]) owned.add(id);
  const words = [...HIDDEN_WORDS, ...owned, world.refs.b].map((word) => word.toLowerCase());
  return { words, owned };
}

function writesTo(before: Rows, after: Rows, hidden: Hidden): string[] {
  const touches = (value: unknown) => {
    const text = JSON.stringify(value ?? null).toLowerCase();
    return hidden.words.some((word) => text.includes(word));
  };
  const violations: string[] = [];
  for (const [table, rows] of after) {
    const old = before.get(table) ?? new Map<string, Record<string, unknown>>();
    for (const [id, row] of rows) {
      const was = old.get(id);
      if (was === undefined) {
        if (touches(row)) violations.push(`${table}: added ${JSON.stringify(row)}`);
        continue;
      }
      const changed = Object.keys(row).filter((column) => JSON.stringify(row[column]) !== JSON.stringify(was[column]));
      if (changed.length === 0) continue;
      const hiddenRow = hidden.owned.has(id);
      if (hiddenRow || changed.some((column) => touches(row[column]) || touches(was[column]))) {
        violations.push(`${table}: changed ${changed.join(', ')} of ${id}`);
      }
    }
    for (const [id, row] of old) {
      if (!rows.has(id) && touches(row)) violations.push(`${table}: removed ${JSON.stringify(row)}`);
    }
  }
  return violations;
}

function unknownTwin(world: AccessWorld, hidden: Hidden) {
  const swaps: (readonly [string, string])[] = [
    [world.refs.b, 'ed-0000000000000000'],
    ...[...hidden.owned].map((id) => [id, `00000000${id.slice(8)}`] as const),
    ...UNKNOWN_WORDS,
  ];
  const apply = (text: string, pairs: readonly (readonly [string, string])[]) =>
    pairs.reduce((done, [from, to]) => done.replaceAll(from, to), text);
  return {
    of: (text: string) => apply(text, swaps),
    back: (text: string) =>
      apply(
        text,
        swaps.map(([from, to]) => [to, from] as const),
      ),
  };
}

function seen(text: string, words: readonly string[]): string[] {
  const lower = text.toLowerCase();
  return words.filter((word) => lower.includes(word));
}

function leaked(answer: string, words: readonly string[], echo: readonly string[] = []): string[] {
  const scrubbed = echo.reduce((done, echoed) => done.replaceAll(echoed, ''), answer.toLowerCase());
  return seen(scrubbed, words);
}

const stable = (body: string) =>
  body.replace(/"(createdAt|updatedAt|lastSeenAt|at|until|from|to|generatedAt)":"\d{4}-[^"]+"/g, '"$1":""');

async function factsOf(world: AccessWorld): Promise<Facts> {
  const Workflow = z.object({
    revision: z.string(),
    statuses: z.array(z.record(z.string(), z.unknown())),
    transitions: z.array(z.record(z.string(), z.unknown())),
  });
  const Rules = z.object({ revision: z.string() });
  const workflow = Workflow.parse(JSON.parse((await world.send('GET', '/api/workflow')).body));
  const rules = Rules.parse(JSON.parse((await world.send('GET', '/api/release-tracking/rules')).body));
  return { workflow, rules };
}

type Outcome = { problems: string[]; routes: number; tools: number; restCalls: number; toolCalls: number };

type Surface = 'routes and tools' | 'tools';

async function walk(world: AccessWorld, kind: AccessKind, surface: Surface): Promise<Outcome> {
  const facts = await factsOf(world);
  const rest = restSteps(world, facts);
  const tools = toolSteps(world, facts);
  const live = liveRoutes(world.app);
  const listed = (await world.listTools()).map((tool) => tool.name).sort();
  const problems = [
    ...live.filter((route) => !(route in rest)).map((route) => `route without a walk step: ${route}`),
    ...Object.keys(rest)
      .filter((route) => !live.includes(route))
      .map((route) => `walk step without a route: ${route}`),
    ...listed.filter((name) => !(name in tools)).map((name) => `tool without a walk step: ${name}`),
    ...Object.keys(tools)
      .filter((name) => !listed.includes(name))
      .map((name) => `walk step without a tool: ${name}`),
  ];

  const hidden = await hiddenFacts(world, await snapshot(world.db));
  const twin = unknownTwin(world, hidden);
  const column = kind === 'one' ? 0 : 1;
  let restCalls = 0;
  let toolCalls = 0;

  const judge = async (input: {
    label: string;
    given: string;
    answer: string;
    outcome: string;
    wanted: string;
    shows: boolean;
    echo: readonly string[] | undefined;
    repeatUnknown: () => Promise<{ outcome: string; answer: string; body: string }>;
    body: string;
  }) => {
    if (input.outcome !== input.wanted) {
      problems.push(`${input.label}: answered ${input.outcome}, expected ${input.wanted}: ${input.body.slice(0, 300)}`);
    }
    if (kind === 'all') {
      if (input.shows && seen(input.answer, hidden.words).length === 0) {
        problems.push(`${input.label}: with all projects the answer shows nothing of the hidden one`);
      }
      return;
    }
    if (input.echo !== undefined) {
      const found = leaked(input.answer, hidden.words, input.echo);
      if (found.length > 0) problems.push(`${input.label}: names ${found.join(', ')}: ${input.body.slice(0, 600)}`);
      return;
    }
    if (seen(input.given, hidden.words).length === 0) {
      const found = seen(input.answer, hidden.words);
      if (found.length > 0) problems.push(`${input.label}: names ${found.join(', ')}: ${input.body.slice(0, 600)}`);
      return;
    }
    const unknown = await input.repeatUnknown();
    const found = seen(unknown.answer, hidden.words);
    if (found.length > 0) problems.push(`${input.label}: the unknown twin names ${found.join(', ')}`);
    if (unknown.outcome !== input.outcome || stable(twin.back(unknown.body)) !== stable(input.body)) {
      problems.push(
        `${input.label}: differs from an unknown one: ${input.body.slice(0, 300)} | ${unknown.body.slice(0, 300)}`,
      );
    }
  };

  const ordered = Object.entries(rest)
    .flatMap(([route, steps]) => steps.map((step) => ({ route, step })))
    .sort((left, right) => rank(left.step.method) - rank(right.step.method));

  const runRest = async (entry: (typeof ordered)[number]) => {
    if (surface === 'tools') return;
    const { step } = entry;
    const init = (body: unknown): SendInit => ({
      ...(step.as === undefined ? {} : { as: step.as }),
      ...(body === undefined ? {} : { body }),
      ...(step.form === undefined ? {} : { form: step.form() }),
    });
    const reply = await world.send(step.method, step.path, init(step.body));
    restCalls += 1;
    await judge({
      label: `${step.method} ${step.path}${step.as === undefined ? '' : ` as ${step.as}`}`,
      given: `${step.path} ${JSON.stringify(step.body ?? null)}`,
      answer: `${reply.status} ${reply.headers} ${reply.body}`,
      outcome: String(reply.status),
      wanted: String(step.expect[column]),
      shows: step.shows === true,
      echo: step.echo,
      body: reply.body,
      repeatUnknown: async () => {
        const body = step.body === undefined ? undefined : JSON.parse(twin.of(JSON.stringify(step.body)));
        const other = await world.send(step.method, twin.of(step.path), init(body));
        return {
          outcome: String(other.status),
          answer: `${other.status} ${other.headers} ${other.body}`,
          body: other.body,
        };
      },
    });
  };

  const runTool = async (name: string, step: ToolStep) => {
    const reply = await world.tool(name, step.args);
    toolCalls += 1;
    await judge({
      label: `${name} ${JSON.stringify(step.args)}`,
      given: JSON.stringify(step.args),
      answer: reply.body,
      outcome: reply.outcome,
      wanted: step.expect[column],
      shows: step.shows === true,
      echo: step.echo,
      body: reply.text,
      repeatUnknown: async () => {
        const other = await world.tool(name, JSON.parse(twin.of(JSON.stringify(step.args))));
        return { outcome: other.outcome, answer: other.body, body: other.text };
      },
    });
  };

  for (const entry of ordered.filter((item) => item.step.method === 'GET')) await runRest(entry);
  const reading = listed.filter((name) => /^(list_|get_|search_|whoami|my_queue|lessons_stats|query_logs)/.test(name));
  for (const name of reading) for (const step of tools[name] ?? []) await runTool(name, step);
  for (const entry of ordered.filter((item) => item.step.method !== 'GET' && item.step.method !== 'DELETE')) {
    await runRest(entry);
  }
  for (const name of Object.keys(tools).filter((item) => !reading.includes(item))) {
    for (const step of tools[name] ?? []) await runTool(name, step);
  }
  for (const entry of ordered.filter((item) => item.step.method === 'DELETE')) await runRest(entry);

  return { problems, routes: live.length, tools: listed.length, restCalls, toolCalls };
}

function rank(method: string): number {
  if (method === 'GET') return 0;
  return method === 'DELETE' ? 2 : 1;
}

describe('one walk over every route and tool', () => {
  test.concurrent(
    'a person restricted to one project gets nothing of the other',
    async ({ expect }) => {
      await withAccessWorld('one', async (world) => {
        const before = await snapshot(world.db);
        const hidden = await hiddenFacts(world, before);
        const stored = world.store.calls.length;
        const asked = world.fake.calls.length;
        const outcome = await walk(world, 'one', 'routes and tools');
        console.log(
          `project access walk: ${outcome.routes} routes (${outcome.restCalls} calls), ${outcome.tools} tools (${outcome.toolCalls} calls)`,
        );
        expect(outcome.problems).toEqual([]);
        expect(writesTo(before, await snapshot(world.db), hidden)).toEqual([]);
        expect(world.store.calls.slice(stored).filter((entry) => leaked(entry, hidden.words).length > 0)).toEqual([]);
        const github = world.fake.calls.slice(asked).map((entry) => `${entry.path} ${entry.search} ${entry.body}`);
        expect(github.filter((entry) => entry.includes('quokka-app'))).toEqual([]);
        expect(github.some((entry) => entry.includes('apple'))).toBe(true);
        expect(world.asked.logs.filter((url) => url.includes('quokka'))).toEqual([]);
        expect(world.asked.scans).toEqual([]);
        expect(world.asked.versions).toEqual([]);
        expect(world.asked.triage.filter((job) => job.ticketKey.startsWith('ZZQXJK'))).toEqual([]);
      });
    },
    WALK_TIMEOUT_MS,
  );

  test.concurrent(
    'the same walk with all projects finds the other one',
    async ({ expect }) => {
      await withAccessWorld('all', async (world) => {
        const outcome = await walk(world, 'all', 'routes and tools');
        expect(outcome.problems).toEqual([]);
      });
    },
    WALK_TIMEOUT_MS,
  );

  test.concurrent(
    'a connection limited to one project gets nothing of the other, for a person who sees all',
    async ({ expect }) => {
      await withAccessWorld(
        'all',
        async (world) => {
          const body = { revision: 2, description: 'changed' };
          expect((await world.send('PATCH', '/api/projects/APPA', { body })).status).toBe(200);
          const before = await snapshot(world.db);
          const hidden = await hiddenFacts(world, before);
          const stored = world.store.calls.length;
          const asked = world.fake.calls.length;
          const introduction = `${await world.discover()} ${JSON.stringify(await world.listTools())}`;
          const outcome = await walk(world, 'one', 'tools');
          console.log(`limited connection walk: ${outcome.tools} tools (${outcome.toolCalls} calls)`);
          expect(seen(introduction, hidden.words)).toEqual([]);
          expect(outcome.problems).toEqual([]);
          expect(writesTo(before, await snapshot(world.db), hidden)).toEqual([]);
          expect(world.store.calls.slice(stored).filter((entry) => leaked(entry, hidden.words).length > 0)).toEqual([]);
          const github = world.fake.calls.slice(asked).map((entry) => `${entry.path} ${entry.search} ${entry.body}`);
          expect(github.filter((entry) => entry.includes('quokka-app'))).toEqual([]);
          expect(world.asked.logs.filter((url) => url.includes('quokka'))).toEqual([]);
          expect(world.asked.scans).toEqual([]);
          expect(world.asked.triage.filter((job) => job.ticketKey.startsWith('ZZQXJK'))).toEqual([]);
        },
        '/mcp?project=APPA&toolsets=all',
      );
    },
    WALK_TIMEOUT_MS,
  );

  test.concurrent.for([
    { kind: 'one', tickets: 6, ofHidden: 0, unread: 4, lessons: 1 },
    { kind: 'all', tickets: 12, ofHidden: 6, unread: 8, lessons: 2 },
  ] as const)('totals and counts with $kind', { timeout: WALK_TIMEOUT_MS }, async (wanted, { expect }) => {
    await withAccessWorld(wanted.kind, async (world) => {
      const Page = z.object({ total: z.number() });
      const Inbox = z.object({ unreadCount: z.number() });
      const Stats = z.object({ overall: z.object({ total: z.number() }) });
      const Activity = z.object({ totals: z.object({ tickets: z.number() }) });
      const read = async (path: string) => JSON.parse((await world.send('GET', path)).body);
      expect(Page.parse(await read('/api/tickets')).total).toBe(wanted.tickets);
      expect(Page.parse(await read('/api/tickets?project=ZZQXJK')).total).toBe(wanted.ofHidden);
      expect(Activity.parse(await read('/api/activity')).totals.tickets).toBe(wanted.tickets);
      expect(Inbox.parse(await read('/api/me/notifications')).unreadCount).toBe(wanted.unread);
      expect(Stats.parse(await read('/api/lessons/stats')).overall.total).toBe(wanted.lessons);
      expect(Stats.parse(JSON.parse((await world.tool('lessons_stats', {})).text)).overall.total).toBe(wanted.lessons);
    });
  });
});

const HIDDEN_PULL = 'https://github.com/acme/quokka-app/pull/43';
const WATCHED_PULL = 'https://github.com/acme/quokka-app/pull/44';
const HIDDEN_FACTS = ['fix the quokka read', 'quokka-lint', 'changes_requested'];

const Link = z.looseObject({
  url: z.string(),
  state: z.string().nullable(),
  title: z.string().nullable(),
  author: z.unknown(),
  evidence: z.unknown(),
});
const Page = z.object({
  ticket: z.looseObject({
    links: z.array(Link),
    history: z.array(z.looseObject({ field: z.string(), from: z.unknown(), to: z.unknown() })),
    pullRequest: z.looseObject({ title: z.string().nullable() }).nullable(),
    untoldPull: z.boolean().nullish(),
  }),
});
const Listed = z.object({
  tickets: z.array(
    z.looseObject({
      key: z.string(),
      pullRequest: z.looseObject({ title: z.string().nullable() }).nullable(),
      untoldPull: z.boolean().nullish(),
    }),
  ),
});

async function readHiddenPull(world: AccessWorld): Promise<void> {
  const at = world.clock.nowDate();
  await world.db
    .update(pullEvidence)
    .set({
      ciVerdict: 'failure',
      ciPassed: 0,
      ciFailed: 1,
      ciPending: 0,
      ciFetchedAt: at,
      failingChecks: ['quokka-lint'],
      reviewDecision: 'changes_requested',
      reviewApprovals: 0,
      reviewChangesRequested: 1,
      reviewFetchedAt: at,
    })
    .where(eq(pullEvidence.url, HIDDEN_PULL));
}

async function linkHiddenPull(world: AccessWorld, key: string, state: string | null) {
  return world.send('POST', `/api/tickets/${key}/links`, { body: { kind: 'pr', url: HIDDEN_PULL, number: 43, state } });
}

async function pageOf(world: AccessWorld, key: string) {
  return Page.parse(JSON.parse((await world.send('GET', `/api/tickets/${key}`)).body)).ticket;
}

async function rowOf(world: AccessWorld, key: string) {
  const listed = Listed.parse(JSON.parse((await world.send('GET', '/api/tickets')).body));
  return listed.tickets.find((ticket) => ticket.key === key);
}

async function everyAnswerAbout(world: AccessWorld, key: string): Promise<Record<string, string>> {
  return {
    page: (await world.send('GET', `/api/tickets/${key}`)).body,
    list: (await world.send('GET', '/api/tickets')).body,
    activity: (await world.send('GET', '/api/activity')).body,
    history: (await world.send('GET', `/api/tickets/${key}/history`)).body,
    mcpTicket: (await world.tool('get_ticket', { key })).text,
    mcpWork: (await world.tool('get_work_context', { key })).text,
    mcpSearch: (await world.tool('search_tickets', {})).text,
    mcpHistory: (await world.tool('get_ticket_history', { key })).text,
  };
}

function telling(answers: Record<string, string>, facts: readonly string[]): string[] {
  return Object.entries(answers).flatMap(([place, body]) =>
    facts.filter((fact) => body.includes(fact)).map((fact) => `${place}: ${fact}`),
  );
}

describe('a pull request of a repository no project of the reader lists', () => {
  test.concurrent('tells a person who links it nothing the desk read about it', async ({ expect }) => {
    await withAccessWorld('one', async (world) => {
      await readHiddenPull(world);
      const before = await rowOf(world, world.keys.a4);

      const linked = await linkHiddenPull(world, world.keys.a4, null);
      const again = await linkHiddenPull(world, world.keys.a4, null);

      expect([before?.pullRequest, before?.untoldPull]).toEqual([null, undefined]);
      expect([linked.status, again.status]).toEqual([201, 200]);
      expect(JSON.parse(again.body)).toMatchObject({ created: false, link: { state: null } });
      const page = await pageOf(world, world.keys.a4);
      expect(page.links).toEqual([
        expect.objectContaining({ url: HIDDEN_PULL, state: null, title: null, author: null, evidence: null }),
      ]);
      expect(page).toMatchObject({ pullRequest: null, untoldPull: true });
      expect(await rowOf(world, world.keys.a4)).toMatchObject({ pullRequest: null, untoldPull: true });
      expect(telling(await everyAnswerAbout(world, world.keys.a4), HIDDEN_FACTS)).toEqual([]);
    });
  });

  test.concurrent('keeps a state that was typed, without anything read', async ({ expect }) => {
    await withAccessWorld('one', async (world) => {
      await readHiddenPull(world);

      await linkHiddenPull(world, world.keys.a4, 'open');

      expect((await pageOf(world, world.keys.a4)).links).toEqual([
        expect.objectContaining({ url: HIDDEN_PULL, state: 'open', title: null, author: null, evidence: null }),
      ]);
      expect(await rowOf(world, world.keys.a4)).toMatchObject({ pullRequest: null, untoldPull: true });
      expect(telling(await everyAnswerAbout(world, world.keys.a4), HIDDEN_FACTS)).toEqual([]);
    });
  });

  test.concurrent('tells no state the desk read, on the link or in the history', async ({ expect }) => {
    await withAccessWorld('one', async (world) => {
      const deps = { db: world.db, clock: world.clock, ids: world.newId, access: SYSTEM_ACCESS };
      const read = {
        repo: 'acme/quokka-app',
        number: 44,
        url: WATCHED_PULL,
        headSha: 'e'.repeat(40),
        targets: [],
        ticketRefs: [{ key: world.keys.a4, fixing: false }],
        merge: null,
        title: 'fix the quokka watcher',
        authorLogin: 'quokka-dev',
      };
      await linkPull(deps, { ...read, state: 'open' });
      await linkPull(deps, { ...read, state: 'closed' });

      const page = await pageOf(world, world.keys.a4);

      expect(page.links).toEqual([expect.objectContaining({ url: WATCHED_PULL, state: null, title: null })]);
      const entries = page.history.filter((entry) => entry.field === 'link' || entry.field === 'link_state');
      expect(entries.map(({ field, from, to }) => ({ field, from, to }))).toEqual([
        { field: 'link', from: null, to: { kind: 'pr', url: WATCHED_PULL } },
        { field: 'link_state', from: { url: WATCHED_PULL }, to: { url: WATCHED_PULL } },
      ]);
      const facts = [
        'fix the quokka watcher',
        'quokka-dev',
        '"state":"closed"',
        '"state":"open","url":"https://github.com/acme/quokka-app',
      ];
      expect(telling(await everyAnswerAbout(world, world.keys.a4), facts)).toEqual([]);
    });
  });

  test.concurrent('learns none over a connection limited to one project', async ({ expect }) => {
    await withAccessWorld(
      'all',
      async (world) => {
        await readHiddenPull(world);
        const linked = await world.tool('link_pr', { key: world.keys.a4, url: HIDDEN_PULL, number: 43 });

        const read = await world.tool('get_ticket', { key: world.keys.a4 });
        const work = await world.tool('get_work_context', { key: world.keys.a4 });

        expect(linked.outcome).toBe('ok');
        expect(telling({ linked: linked.text, ticket: read.text, work: work.text }, HIDDEN_FACTS)).toEqual([]);
      },
      '/mcp?toolsets=all&project=APPA',
    );
  });

  test.concurrent('tells a person who sees every project what it did before', async ({ expect }) => {
    await withAccessWorld('all', async (world) => {
      await readHiddenPull(world);

      await linkHiddenPull(world, world.keys.a4, null);

      const page = await pageOf(world, world.keys.a4);
      expect(page.links).toEqual([
        expect.objectContaining({ url: HIDDEN_PULL, state: 'open', title: 'fix the quokka read' }),
      ]);
      expect(page.untoldPull).toBeUndefined();
      expect(telling(await everyAnswerAbout(world, world.keys.a4), ['fix the quokka read'])).not.toEqual([]);
    });
  });
});
