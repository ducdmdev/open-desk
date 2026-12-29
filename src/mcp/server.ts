import type { TokenPrincipal } from '@desk/domain/auth.ts';
import { type AuthDeps, canonicalBearer } from '@desk/domain/auth.ts';
import type { IgnoreTally } from '@desk/domain/ignore-tally.ts';
import { loadInstallation } from '@desk/domain/installation.ts';
import { mcpQuery, parseMcpAddress, TOOLSETS, type Toolset } from '@desk/domain/mcp-address.ts';
import { accessOfPeople, type ProjectAccessPort } from '@desk/domain/project-access.ts';
import type { SourceFetch, SourceKind } from '@desk/domain/source-kinds.ts';
import type { AttachmentSurface } from '@desk/domain/ticket-attachments.ts';
import type { TicketDeps, TicketPorts } from '@desk/domain/ticket-context.ts';
import { DISABLED_TRIAGE_QUEUE, type TriageQueue } from '@desk/domain/triage-queue.ts';
import { registerAttachmentTools } from '@desk/mcp/attachment-tools.ts';
import { createTokenVerifier, principalFromAuthInfo } from '@desk/mcp/auth.ts';
import { withCallTelemetry } from '@desk/mcp/call-telemetry.ts';
import {
  CONNECTION_LIMIT,
  type Connection,
  type ConnectionProject,
  isConnectionLimit,
  limitConnection,
  openConnection,
} from '@desk/mcp/connection.ts';
import { registerErrorTools } from '@desk/mcp/error-tools.ts';
import { registerLessonTools } from '@desk/mcp/lesson-tools.ts';
import {
  ATTACHMENT_REQUEST,
  isAttachmentRequest,
  type RequestSlot,
  withBufferSlot,
} from '@desk/mcp/request-body-gate.ts';
import { registerTelemetryTools } from '@desk/mcp/telemetry-tools.ts';
import { type ToolAvailability, toolAvailability } from '@desk/mcp/tool-availability.ts';
import { type DeskMcpToolName, registerDeskTools } from '@desk/mcp/tools.ts';
import { createToolRegistry, MCP_OPTIONS, McpOptions, type McpToolName, TOOLSET_OF } from '@desk/mcp/toolsets.ts';
import { type McpErrorSourcesPort, type McpIssueControl, registerWorkTools } from '@desk/mcp/work-tools.ts';
import type { GithubAppTransports } from '@desk/resources/github-app-transport.ts';
import type { LogUtility } from '@desk/utilities/log.ts';
import type { RedactUtility } from '@desk/utilities/redact.ts';
import {
  type AuthInfo,
  bearerAuthChallengeResponse,
  createMcpHandler,
  INVALID_PARAMS,
  McpServer,
  OAuthError,
  OAuthErrorCode,
  requireBearerAuth,
} from '@modelcontextprotocol/server';
import { z } from 'zod';

export const DESK_MCP_SERVER_NAME = 'desk';

const TOOL_NAMES: readonly string[] = Object.keys(TOOLSET_OF);
const KNOWN_TOOL_NAMES: ReadonlySet<string> = new Set(TOOL_NAMES);

const MAX_NAMED_PROJECTS = 20;

const named = (project: ConnectionProject): string => `${project.key} (${project.name})`;

function projectLine({ limitedTo, projects }: Connection, listed: ReadonlySet<string>): string {
  if (limitedTo !== null) {
    return `This connection is limited to project ${named(limitedTo)}: reads show only it and new tickets go there.`;
  }
  const shown = projects.slice(0, MAX_NAMED_PROJECTS).map(named).join(', ');
  if (projects.length === 0) return 'You see no project yet.';
  if (projects.length === 1) return `Project: ${shown}.`;
  const more = projects.length - MAX_NAMED_PROJECTS;
  const namedBy = listed.has('whoami') ? ' (whoami)' : '';
  const rest = more > 0 ? `, and ${more} more${namedBy}` : '';
  const filing = listed.has('create_ticket') ? '; create_ticket needs it' : '';
  return `Projects: ${shown}${rest}. Lists and searches take project to look at one${filing}.`;
}

type Sentence = { text: string; tools: readonly string[] };

const sentence = (text: string): Sentence => ({
  text,
  tools: TOOL_NAMES.filter((name) => new RegExp(`\\b${name}\\b`).test(text)),
});

const moreTools = (held: readonly Toolset[]): string =>
  `The list holds the tool sets core, errors and attachments unless the server address says otherwise: add toolsets=all to its query for every tool, or name sets, e.g. toolsets=core,workflow; the sets are ${held.join(', ')}.`;

const READ_ONLY = 'This connection is read-only: tools that change something are neither listed nor run.';

const WORKING_SENTENCES = [
  sentence('For errors use search_errors, get_error, then get_evidence or list_occurrences (redacted).'),
  sentence('For tickets use search_tickets, my_queue and get_implementation_brief (all you need to build one).'),
  sentence('link_pr links a pull request to a ticket.'),
  sentence(
    'Ask a person with ask_person only when ticket, code and errors cannot answer it; my_queue shows the answers.',
  ),
  sentence('list_statuses shows the workflow with its revision.'),
  sentence('list_projects shows the projects.'),
];

const ADMIN_SENTENCE = sentence(
  'Admin tools: set_workflow, delete_workflow_status, set_release_tracking_rules, create_project, update_project, remove_project, move_matching_tickets, sync_issue_now, list_ignore_rules, create_ignore_rule and delete_ignore_rule; changes to the workflow, rules and projects take the revision their list gave.',
);

const LIMITED_ADMIN_SENTENCE: Sentence = {
  text: 'The workflow and the release tracking rules reach every project, so this connection cannot change them.',
  tools: ['set_workflow', 'delete_workflow_status', 'set_release_tracking_rules'],
};

const ATTACHMENT_SENTENCES = [
  sentence(
    'list_attachments and get_attachment read the files of a ticket (images, PDF, markdown, HTML, A2UI); get_attachment hands you the file, so it may reach your model provider.',
  ),
  sentence('add_attachment and remove_attachment add and remove such files.'),
];

const TELEMETRY_SENTENCE = sentence(
  'query_logs, search_traces and get_trace read redacted logs and traces around an error. It is internal telemetry: do not paste it into GitHub, a pull request or a chat outside the team.',
);

export type DeskMcpDeps = {
  auth: AuthDeps;
  tickets: TicketPorts;
  projectAccess: ProjectAccessPort;
  sourceKinds: readonly SourceKind[];
  version: string;
  redact: RedactUtility;
  attachments?: AttachmentSurface | null;
  issueControl?: McpIssueControl | null;
  errorSources?: McpErrorSourcesPort | null;
  github?: Pick<GithubAppTransports, 'statusOf'> | null;
  triage?: TriageQueue;
  telemetry?: { fetch: SourceFetch } | null;
  resourceMetadataUrl?: string | null;
  publicUrl?: string | null;
  ignoreTally?: IgnoreTally;
  log: LogUtility;
};

export type DeskMcpEndpoint = {
  fetch(request: Request): Promise<Response>;
  close(): Promise<void>;
};

const ErrorCode = z.object({ code: z.union([z.string(), z.number()]) });

const SAFE_REASON = /^[A-Za-z][A-Za-z ,.:;'()/_-]{0,159}$/;

function describe(error: unknown): string {
  if (!(error instanceof Error)) return 'non-error thrown';
  const code = ErrorCode.safeParse(error);
  const base = code.success ? `${error.name} (code ${code.data.code})` : error.name;
  return SAFE_REASON.test(error.message) ? `${base}: ${error.message}` : base;
}

const MALFORMED_AUTHORIZATION = new OAuthError(
  OAuthErrorCode.InvalidToken,
  "Authorization header must be exactly 'Bearer <token>'",
);

type Availability = ToolAvailability<{ fetch: SourceFetch }>;

type InstructionContext = {
  installationName: string;
  connection: Connection;
  readOnly: boolean;
  attachmentStorage: boolean;
  listed: ReadonlySet<string>;
  toolsets: readonly Toolset[];
};

function instructionsFor({
  installationName,
  connection,
  readOnly,
  attachmentStorage,
  listed,
  toolsets,
}: InstructionContext): string {
  const held = (sentences: readonly Sentence[]): string[] =>
    sentences.filter(({ tools }) => tools.every((name) => listed.has(name))).map(({ text }) => text);
  return [
    `${installationName}: a ticket desk. It groups errors from running systems into tickets by fingerprint, holds the tickets people file and mirrors GitHub issues.`,
    moreTools(toolsets),
    ...(readOnly ? [READ_ONLY] : []),
    projectLine(connection, listed),
    `A ticket key is <project>-<number>, e.g. ${connection.exampleKey}, and stays when the ticket moves; an error also has a fingerprint ref ed-<16 hex>.`,
    'Where an answer has a headline, the pages show it in place of the title: call the ticket that when you write to a person.',
    ...held(WORKING_SENTENCES),
    'The desk writes nothing to GitHub issues. It reads GitHub: an issue a project takes (by its repository and issue labels) becomes a ticket, and a pull request that names a ticket key in its title, body or branch is linked and moves that ticket.',
    `Changes to tickets are recorded under your name, with via: mcp. Evidence (messages, frames, trace ids) stays in ${installationName}.`,
    ...held([ADMIN_SENTENCE, ...(connection.limited ? [LIMITED_ADMIN_SENTENCE] : [])]),
    ...(attachmentStorage ? held(ATTACHMENT_SENTENCES) : []),
    ...held([TELEMETRY_SENTENCE]),
  ].join(' ');
}

function addressRefused(message: string): Response {
  return Response.json({ jsonrpc: '2.0', id: null, error: { code: INVALID_PARAMS, message } }, { status: 400 });
}

const DEFAULT_MAX_REQUEST_BODY_BYTES = 4 * 1024 * 1024;
const ENVELOPE_ALLOWANCE_BYTES = 64 * 1024;

function requestBodyLimit(deps: DeskMcpDeps): { maxRequestBodySize?: number } {
  const surface = deps.attachments;
  if (surface == null || surface.deps.store === null) return {};
  const encoded = Math.ceil((surface.deps.limits.maxBytes * 4) / 3) + ENVELOPE_ALLOWANCE_BYTES;
  return { maxRequestBodySize: Math.max(DEFAULT_MAX_REQUEST_BODY_BYTES, encoded) };
}

export function createDeskMcpEndpoint(deps: DeskMcpDeps): DeskMcpEndpoint {
  const { log } = deps;
  const verifiedPrincipal = (authInfo: AuthInfo | undefined): TokenPrincipal => {
    const principal = principalFromAuthInfo(deps.tickets.clock, authInfo);
    if (principal === null) throw new Error('desk mcp request reached the server without a verified principal');
    return principal;
  };
  const handler = createMcpHandler(
    async (ctx) => {
      const principal = verifiedPrincipal(ctx.authInfo);
      const limit = ctx.authInfo?.extra?.[CONNECTION_LIMIT];
      if (!isConnectionLimit(limit)) throw new Error('desk mcp request reached the server without its project limit');
      const availability: Availability = toolAvailability(deps, principal);
      const { toolsets, readOnly } = McpOptions.parse(ctx.authInfo?.extra?.[MCP_OPTIONS]);
      const connection = await openConnection(deps.tickets.db, limit);
      const { access } = connection;
      const tickets: TicketDeps = { ...deps.tickets, access };
      const { name: installationName } = await loadInstallation(deps.tickets.db);
      const { registrar, tools } = createToolRegistry(readOnly);
      const onToolError = (tool: DeskMcpToolName, error: unknown) =>
        log.error('desk mcp tool failed', {
          'error.source': 'mcp.tool',
          tool,
          'exception.type': describe(error),
        });
      registerDeskTools(registrar, {
        tickets,
        accessOf: accessOfPeople(deps.projectAccess, () => deps.tickets.clock.now()),
        publicUrl: deps.publicUrl ?? null,
        principal,
        triage: deps.triage ?? DISABLED_TRIAGE_QUEUE,
        desk: { redact: deps.redact },
        github: deps.github ?? null,
        adminTools: availability.admin,
        connection,
        log,
        ignoreTally: deps.ignoreTally,
        onToolError,
      });
      const attachmentRequest = ctx.authInfo?.extra?.[ATTACHMENT_REQUEST];
      registerAttachmentTools(registrar, {
        attachments: deps.attachments ?? null,
        access,
        principal,
        request: isAttachmentRequest(attachmentRequest) ? attachmentRequest : null,
        connection,
        onBoundaryError: (tool, exceptionType) =>
          log.error('desk mcp attachment tool failed', {
            'error.source': 'attachments.boundary',
            code: 'attachment_tool_failed',
            tool,
            'exception.type': exceptionType,
          }),
      });
      registerErrorTools(registrar, {
        tickets,
        sourceKinds: deps.sourceKinds,
        principal,
        connection,
        onToolError,
      });
      registerLessonTools(registrar, {
        tickets,
        principal,
        installationName,
        redact: deps.redact,
        connection,
        onToolError: (tool, error) =>
          log.error('desk mcp tool failed', {
            'error.source': 'mcp.tool',
            tool,
            'exception.type': describe(error),
          }),
      });
      registerWorkTools(registrar, {
        tickets,
        issues: deps.issueControl ?? null,
        errorSources: deps.errorSources ?? null,
        sourceKinds: deps.sourceKinds,
        adminTools: availability.admin,
        connection,
        ignoreTally: deps.ignoreTally,
        onToolError: (tool, error) =>
          log.error('desk mcp tool failed', {
            'error.source': 'mcp.tool',
            tool,
            'exception.type': describe(error),
          }),
      });
      if (availability.telemetry !== null) {
        registerTelemetryTools(registrar, {
          tickets,
          redact: deps.redact,
          sourceKinds: deps.sourceKinds,
          fetch: availability.telemetry.fetch,
          log,
          connection,
          onToolError: (tool, error) =>
            log.error('desk mcp tool failed', {
              'error.source': 'mcp.tool',
              tool,
              'exception.type': describe(error),
            }),
        });
      }
      const listed = tools.filter((tool) => toolsets.includes(TOOLSET_OF[tool.name]));
      const names = new Set<McpToolName>(listed.map((tool) => tool.name));
      const server = new McpServer(
        { name: DESK_MCP_SERVER_NAME, version: deps.version },
        {
          instructions: instructionsFor({
            installationName,
            connection,
            readOnly,
            attachmentStorage: availability.attachmentStorage,
            listed: names,
            toolsets: TOOLSETS.filter((toolset) => tools.some((tool) => TOOLSET_OF[tool.name] === toolset)),
          }),
          capabilities: { tools: {} },
        },
      );
      for (const tool of tools) tool.bind(server);
      server.server.setRequestHandler('tools/list', () => ({ tools: listed.map((tool) => tool.listing()) }));
      return server;
    },
    {
      responseMode: 'json',
      maxSubscriptions: 0,
      ...requestBodyLimit(deps),
      onerror: (error) => log.warn('desk mcp request rejected', { 'exception.type': describe(error) }),
    },
  );
  const bufferGate = deps.attachments != null && deps.attachments.deps.store !== null ? deps.attachments.gate : null;
  const verifier = createTokenVerifier(deps.auth, { oauthSignIn: deps.resourceMetadataUrl != null });
  const challengeFor = (url: URL) =>
    deps.resourceMetadataUrl == null
      ? {}
      : { resourceMetadataUrl: `${deps.resourceMetadataUrl}${mcpQuery(url.search)}` };
  return {
    async fetch(request) {
      const url = new URL(request.url);
      const challenge = challengeFor(url);
      const authorization = request.headers.get('authorization');
      if (authorization !== null && canonicalBearer(authorization) === null) {
        return bearerAuthChallengeResponse(MALFORMED_AUTHORIZATION, challenge);
      }
      const auth = await requireBearerAuth({ verifier, ...challenge })(request);
      if (auth instanceof Response) return auth;
      const parsed = parseMcpAddress(url.search);
      if (parsed.status === 'refused') return addressRefused(parsed.message);
      const { project, toolsets, readOnly } = parsed.address;
      const granted = await deps.projectAccess(verifiedPrincipal(auth));
      const limited = await limitConnection(deps.tickets.db, granted, project);
      if (limited.status === 'refused') return addressRefused(limited.message);
      const serve = (sized: Request, slot: RequestSlot | null) =>
        handler.fetch(sized, {
          authInfo: {
            ...auth,
            extra: {
              ...auth.extra,
              [CONNECTION_LIMIT]: limited.limit,
              [MCP_OPTIONS]: { toolsets, readOnly },
              [ATTACHMENT_REQUEST]: { slot, signal: request.signal },
            },
          },
        });
      return withCallTelemetry({ clock: deps.tickets.clock, log, knownTools: KNOWN_TOOL_NAMES }, request, (observed) =>
        bufferGate === null ? serve(observed, null) : withBufferSlot(observed, bufferGate, serve),
      );
    },
    close: () => handler.close(),
  };
}
