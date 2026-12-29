import type { AccessPolicy } from '@desk/domain/login.ts';
import { everyProject } from '@desk/domain/project-access.ts';
import { createApp } from '@desk/http/app.ts';
import { noSession } from '@desk/http/auth-middleware.ts';
import { createDeskMcpEndpoint } from '@desk/mcp/server.ts';
import {
  createGithubOAuthTransport,
  FAKE_GITHUB_CLIENT_ID,
  FAKE_GITHUB_CLIENT_SECRET,
} from '@desk/resources/github-oauth-transport.ts';
import { SOURCE_KINDS } from '@desk/scan/adapters/kinds.ts';
import { fingerprintUtility } from '@desk/utilities/fingerprint.ts';
import { redactUtility } from '@desk/utilities/redact.ts';
import { createScope } from '@pumped-fn/lite';
import { silentLog } from '@tests/fixtures/log.ts';
import { withRelease } from '@tests/fixtures/release-harness.ts';
import { liveRoutes } from '@tests/fixtures/routes.ts';
import { insertUser, mintTokenFor } from '@tests/foundation.ts';
import { REMOVED_MCP_TOOLS, REMOVED_REST_ROUTES } from '@tests/mcp/removed-tools.ts';
import { describe, expect, test } from 'vitest';
import { z } from 'zod';

const PUBLIC_URL = 'https://desk.example.test';
const SESSION_SECRET = 'session-secret-for-the-rest-parity-spec';
const PROTOCOL = '2026-07-28';
const ACCESS: AccessPolicy = { mode: 'org-or-list', org: 'acme', allowedLogins: [] };

type ExclusionKind =
  | 'session_only'
  | 'admin_config'
  | 'oauth_plumbing'
  | 'collector_ingest'
  | 'credentials'
  | 'operations';

type Coverage = { tool: string } | { exclusion: ExclusionKind; reason: string };

const covered = (tool: string): Coverage => ({ tool });
const excluded = (exclusion: ExclusionKind, reason: string): Coverage => ({ exclusion, reason });

const ERROR_SOURCE_EDITOR = 'Error source registry, edited by an admin in the web settings';
const HTTP_SENDER =
  'What a program sends over HTTP (docs/http-push.md, docs/otlp.md); only the token of that source opens it, and it opens nothing else';
const ADMIN_EDITOR = 'An admin editor of the desk configuration, edited in the web settings only';
const LOGIN_PLUMBING =
  'Sign-in and session plumbing of the web UI; an MCP client signs in with a token or with the MCP OAuth flow';
const MCP_OAUTH =
  'MCP OAuth sign-in plumbing (discovery, registration, authorize, token, consent); it hands out the token an MCP client uses';
const COLLECTOR = 'What a collector sends; a collector token only, and the MCP endpoint refuses a collector token';
const SAVED_BOARD_VIEWS =
  'Filters a person saved for the web board; search_tickets takes the same filters, so an agent has no use for a saved one';
const INBOX =
  'Notifications of the signed-in person, marked read in the web top bar; an agent finds its open work with my_queue';
const WORKFLOW_HALF =
  'Writes one half of the workflow for the web editor; set_workflow replaces both halves in one step';

const PARITY: Record<string, Coverage> = {
  'GET /health': excluded('operations', 'Liveness probe of the process, no desk data'),
  'GET /health/version': excluded('operations', 'The version of the process, for a desk that polls it, no desk data'),
  'ALL /mcp': excluded('operations', 'The MCP endpoint itself'),

  'GET /api/installation': excluded(
    'admin_config',
    'Name and accent of the installation, read by the web UI before anyone signs in',
  ),
  'PUT /api/installation': excluded('admin_config', ADMIN_EDITOR),

  'GET /api/agent': excluded(
    'admin_config',
    'Administration: model, daily limit and cost of today of the triage agent, read by a signed-in admin in the web settings',
  ),
  'PUT /api/agent': excluded(
    'admin_config',
    'Administration: decides what the triage agent may spend, so only a signed-in admin changes it, never a token',
  ),

  'POST /api/auth/bootstrap': excluded(
    'session_only',
    'Creates the first admin from the bootstrap token and opens a session',
  ),
  'GET /api/auth/github/start': excluded('oauth_plumbing', LOGIN_PLUMBING),
  'GET /api/auth/github/callback': excluded('oauth_plumbing', LOGIN_PLUMBING),
  'POST /api/auth/logout': excluded('session_only', LOGIN_PLUMBING),
  'GET /api/sessions': excluded('session_only', 'Lists the browser sessions of the signed-in person'),
  'DELETE /api/sessions/:id': excluded('session_only', 'Ends a browser session'),
  'GET /api/me': covered('whoami'),
  'GET /api/me/queue': covered('my_queue'),
  'GET /api/activity': covered('list_activity'),
  'GET /api/me/notifications': excluded('session_only', INBOX),
  'POST /api/me/notifications/:id/read': excluded('session_only', INBOX),
  'POST /api/me/notifications/read-all': excluded('session_only', INBOX),
  'GET /api/me/board-views': excluded('session_only', SAVED_BOARD_VIEWS),
  'POST /api/me/board-views': excluded('session_only', SAVED_BOARD_VIEWS),
  'DELETE /api/me/board-views/:id': excluded('session_only', SAVED_BOARD_VIEWS),
  'GET /api/people': covered('list_people'),

  'GET /.well-known/oauth-authorization-server': excluded('oauth_plumbing', MCP_OAUTH),
  'GET /.well-known/oauth-protected-resource': excluded('oauth_plumbing', MCP_OAUTH),
  'GET /.well-known/oauth-protected-resource/mcp': excluded('oauth_plumbing', MCP_OAUTH),
  'POST /oauth/register': excluded('oauth_plumbing', MCP_OAUTH),
  'GET /oauth/authorize': excluded('oauth_plumbing', MCP_OAUTH),
  'POST /oauth/token': excluded('oauth_plumbing', MCP_OAUTH),
  'GET /api/oauth/authorizations/:request': excluded(
    'oauth_plumbing',
    'The consent page of the MCP OAuth sign-in, answered by a person in the browser',
  ),
  'POST /api/oauth/authorizations/:request/decision': excluded(
    'oauth_plumbing',
    'The consent decision of the MCP OAuth sign-in, made by a person in the browser',
  ),

  'GET /api/users': excluded(
    'admin_config',
    'People of the desk: invite, change role, disable; an admin in the web settings',
  ),
  'POST /api/users': excluded('admin_config', 'Invites a person; an admin in the web settings'),
  'PATCH /api/users/:id': excluded(
    'admin_config',
    'Changes the role or disables a person; an admin in the web settings',
  ),

  'GET /api/tokens': excluded(
    'credentials',
    'An MCP credential must not manage MCP credentials; tokens are listed on the Connect page',
  ),
  'POST /api/tokens': excluded('credentials', 'A token must not mint tokens; minting needs a session'),
  'DELETE /api/tokens/:id': excluded(
    'credentials',
    'An MCP credential must not manage MCP credentials; tokens are revoked on the Connect page',
  ),

  'GET /api/ticket-templates': covered('list_ticket_templates'),
  'GET /api/tickets': covered('search_tickets'),
  'GET /api/tickets/choices': excluded(
    'session_only',
    'Counts for the filter menu of the web board above 2,000 tickets; search_tickets says the total of what an agent asks for',
  ),
  'POST /api/tickets': covered('create_ticket'),
  'POST /api/tickets/archive': covered('update_ticket_status'),
  'GET /api/tickets/:key': covered('get_ticket'),
  'GET /api/tickets/:key/lifecycle': covered('get_ticket'),
  'GET /api/tickets/:key/history': covered('get_ticket_history'),
  'GET /api/tickets/:key/brief': covered('get_implementation_brief'),
  'PATCH /api/tickets/:key': covered('update_ticket_fields'),
  'GET /api/tickets/:key/project-move': excluded(
    'session_only',
    'What the web asks a person to confirm before a project change; an MCP client gets the status in the answer of update_ticket_fields',
  ),
  'PUT /api/tickets/:key/assignees': covered('set_ticket_assignees'),
  'PUT /api/tickets/:key/labels': covered('update_ticket_fields'),
  'GET /api/users/assignable': covered('list_assignable_users'),
  'POST /api/tickets/:key/status': covered('update_ticket_status'),
  'POST /api/tickets/:key/comments': covered('add_comment'),
  'PATCH /api/tickets/:key/comments/:id': covered('edit_comment'),
  'POST /api/tickets/:key/links': covered('link_ticket'),
  'PUT /api/tickets/:key/relations/:kind/:relatedKey': covered('add_ticket_relation'),
  'GET /api/tickets/:key/link-candidates': covered('search_tickets'),
  'DELETE /api/tickets/:key/relations/:kind/:relatedKey': covered('remove_ticket_relation'),
  'PUT /api/tickets/:key/fixes/required': covered('set_fix_required'),
  'POST /api/tickets/:key/retriage': covered('retriage'),
  'PUT /api/tickets/:key/mute': covered('mute_fingerprint'),
  'PUT /api/tickets/:key/group': covered('group_ticket'),
  'DELETE /api/tickets/:key/group': covered('ungroup_ticket'),
  'GET /api/tickets/:key/triage-runs': covered('list_triage_runs'),
  'POST /api/tickets/:key/attachments': covered('add_attachment'),
  'GET /api/tickets/:key/attachments': covered('list_attachments'),
  'GET /api/tickets/:key/attachments/:id': covered('get_attachment'),
  'DELETE /api/tickets/:key/attachments/:id': covered('remove_attachment'),

  'GET /api/workflow': covered('list_statuses'),
  'PUT /api/workflow': covered('set_workflow'),
  'PUT /api/workflow/statuses': excluded('admin_config', WORKFLOW_HALF),
  'PUT /api/workflow/transitions': excluded('admin_config', WORKFLOW_HALF),
  'DELETE /api/workflow/statuses/:key': covered('delete_workflow_status'),

  'GET /api/release-tracking/rules': covered('list_release_tracking_rules'),
  'PUT /api/release-tracking/rules': covered('set_release_tracking_rules'),

  'GET /api/project-overview': excluded(
    'admin_config',
    'The list of projects in the web settings: what is broken at a glance; an agent reads list_projects and search_tickets',
  ),
  'GET /api/setup': excluded('admin_config', 'Where the first-run guide of the web UI stands'),
  'GET /api/projects/key-suggestion': excluded('admin_config', 'Proposes a free key while the web form is filled in'),
  'GET /api/projects/work-rules': excluded('admin_config', 'Shown on the General page; agents read get_work_context'),
  'PUT /api/setup/closed': excluded('admin_config', 'Closes the first-run guide of the web UI for good'),

  'GET /api/projects': covered('list_projects'),
  'GET /api/projects/:key': covered('list_projects'),
  'POST /api/projects': covered('create_project'),
  'PATCH /api/projects/:key': covered('update_project'),
  'DELETE /api/projects/:key': covered('remove_project'),
  'GET /api/projects/:key/move-matching': covered('move_matching_tickets'),
  'POST /api/projects/:key/move-matching': covered('move_matching_tickets'),

  'GET /api/projects/:key/ignore-rules': covered('list_ignore_rules'),
  'POST /api/projects/:key/ignore-rules': covered('create_ignore_rule'),
  'DELETE /api/projects/:key/ignore-rules/:id': covered('delete_ignore_rule'),
  'POST /api/projects/:key/ignore-rules/preview': excluded(
    'admin_config',
    'What a rule would have ignored, shown by the web form before an admin saves it',
  ),
  'PATCH /api/projects/:key/ignore-rules/:id': excluded(
    'admin_config',
    'Switches a rule off and on again in the web settings; an agent deletes or creates one',
  ),
  'GET /api/tickets/:key/ignore-suggestion': excluded(
    'admin_config',
    'Fills the web form of an ignore rule from a ticket; an agent reads the same with get_error',
  ),

  'GET /api/release-environments': covered('list_release_environments'),
  'GET /api/projects/:key/environments': covered('list_release_environments'),
  'PUT /api/projects/:key/environments': excluded('admin_config', ADMIN_EDITOR),
  'POST /api/projects/:key/environments/:environment/read-now': excluded(
    'admin_config',
    'Asks one version address now for the web settings page; an agent reads the answer with list_release_environments',
  ),

  'POST /api/issues/:key/sync-now': covered('sync_issue_now'),

  'GET /api/lessons/stats': covered('lessons_stats'),

  'GET /api/projects/:key/error-sources': covered('list_error_sources'),
  'GET /api/projects/:key/error-sources/:source/status': covered('get_error_source_status'),
  'POST /api/projects/:key/error-sources': excluded('admin_config', ERROR_SOURCE_EDITOR),
  'PATCH /api/projects/:key/error-sources/:source': excluded('admin_config', ERROR_SOURCE_EDITOR),
  'DELETE /api/projects/:key/error-sources/:source': excluded('admin_config', ERROR_SOURCE_EDITOR),
  'POST /api/projects/:key/error-sources/:source/scan-now': excluded(
    'admin_config',
    'Starts a scan of one error source the desk reads, run by an admin',
  ),

  'POST /api/projects/:key/error-sources/:source/tokens': excluded(
    'credentials',
    'Credential: makes a token of an error source, shown once, by an admin in the web settings; an MCP token must not make tokens',
  ),
  'DELETE /api/projects/:key/error-sources/:source/tokens/:token': excluded(
    'credentials',
    'Credential: revokes a token of an error source, by an admin in the web settings; an MCP token must not manage tokens',
  ),

  'OPTIONS /api/ingest/errors': excluded('collector_ingest', HTTP_SENDER),
  'POST /api/ingest/errors': excluded('collector_ingest', HTTP_SENDER),
  'OPTIONS /otlp/v1/logs': excluded('collector_ingest', HTTP_SENDER),
  'OPTIONS /otlp/v1/metrics': excluded('collector_ingest', HTTP_SENDER),
  'OPTIONS /otlp/v1/traces': excluded('collector_ingest', HTTP_SENDER),
  'POST /otlp/v1/logs': excluded('collector_ingest', HTTP_SENDER),
  'POST /otlp/v1/metrics': excluded('collector_ingest', HTTP_SENDER),
  'POST /otlp/v1/traces': excluded('collector_ingest', HTTP_SENDER),
  'POST /api/ingest/heartbeat': excluded('collector_ingest', COLLECTOR),
  'POST /api/ingest/events': excluded('collector_ingest', COLLECTOR),
};

const Data = z.record(z.string(), z.unknown());
const ToolList = z.object({ result: z.object({ tools: z.array(z.object({ name: z.string() })) }) });

async function withLiveDesk(run: (desk: { routes: string[]; tools: string[] }) => Promise<void>): Promise<void> {
  const scope = createScope();
  try {
    const redact = await scope.resolve(redactUtility);
    const fingerprint = await scope.resolve(fingerprintUtility);
    await withRelease(async (h) => {
      const auth = { ...h.auth, clock: h.clock };
      const oauth = createGithubOAuthTransport(
        {
          oauthBaseUrl: PUBLIC_URL,
          apiBaseUrl: PUBLIC_URL,
          clientId: FAKE_GITHUB_CLIENT_ID,
          clientSecret: FAKE_GITHUB_CLIENT_SECRET,
        },
        async () => new Response('unused', { status: 503 }),
      );
      const app = createApp({
        ...auth,
        version: 'test',
        publicUrl: PUBLIC_URL,
        bootstrapToken: null,
        resolveSession: noSession,
        login: { oauth, access: ACCESS, sessionSecret: SESSION_SECRET },
        ingest: { redact, fingerprint },
        mcp: () => ({ fetch: async () => new Response(null, { status: 204 }) }),
        projectAccess: everyProject,
      });
      const endpoint = createDeskMcpEndpoint({
        auth,
        tickets: h.ticketDeps,
        version: 'test',
        sourceKinds: SOURCE_KINDS,
        redact,
        log: silentLog,
        projectAccess: everyProject,
      });
      try {
        const token = await mintTokenFor(auth, await insertUser(auth, { login: 'root', role: 'admin' }));
        const response = await endpoint.fetch(
          new Request(`${PUBLIC_URL}/mcp?toolsets=all`, {
            method: 'POST',
            headers: {
              authorization: `Bearer ${token}`,
              accept: 'application/json, text/event-stream',
              'content-type': 'application/json',
              'mcp-protocol-version': PROTOCOL,
              'mcp-method': 'tools/list',
            },
            body: JSON.stringify({
              jsonrpc: '2.0',
              id: 1,
              method: 'tools/list',
              params: {
                _meta: {
                  'io.modelcontextprotocol/protocolVersion': PROTOCOL,
                  'io.modelcontextprotocol/clientInfo': { name: 'rest-parity-spec', version: '1' },
                  'io.modelcontextprotocol/clientCapabilities': {},
                },
              },
            }),
          }),
        );
        const listed = ToolList.parse(Data.parse(await response.json()));
        await run({ routes: liveRoutes(app), tools: listed.result.tools.map((entry) => entry.name).sort() });
      } finally {
        await endpoint.close();
      }
    });
  } finally {
    await scope.dispose();
  }
}

describe('REST routes and MCP tools stay in step', () => {
  test.concurrent(
    'every route of the live desk has an MCP tool or a named exclusion with a reason, and no entry is left over',
    async () => {
      await withLiveDesk(async ({ routes, tools }) => {
        const listed = new Set(Object.keys(PARITY));
        const mapped = Object.values(PARITY).flatMap((coverage) => ('tool' in coverage ? [coverage.tool] : []));
        const reasons = Object.entries(PARITY).flatMap(([route, coverage]) =>
          'exclusion' in coverage ? [{ route, reason: coverage.reason }] : [],
        );

        expect({
          withoutEntry: routes.filter((route) => !listed.has(route)),
          withoutRoute: [...listed].filter((entry) => !routes.includes(entry)),
          unknownTools: mapped.filter((name) => !tools.includes(name)),
          withoutReason: reasons.filter((entry) => entry.reason.trim().length < 20).map((entry) => entry.route),
          removedRoutes: routes.filter((route) => REMOVED_REST_ROUTES.some((removed) => removed === route)),
          removedTools: tools.filter((name) => REMOVED_MCP_TOOLS.some((removed) => removed === name)),
        }).toEqual({
          withoutEntry: [],
          withoutRoute: [],
          unknownTools: [],
          withoutReason: [],
          removedRoutes: [],
          removedTools: [],
        });
      });
    },
  );
});
