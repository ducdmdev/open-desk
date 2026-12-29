import type { TokenPrincipal } from '@desk/domain/auth.ts';
import {
  type AttachResult,
  attachTicket,
  detachTicket,
  ticketIdByKey,
  ticketKeyById,
} from '@desk/domain/canonical-tickets.ts';
import {
  countClosedErrors,
  getErrorDetail,
  getEvidence,
  listOccurrences,
  MAX_ERROR_PAGE,
  MAX_OCCURRENCE_PAGE,
  searchErrors,
  ticketKeyForRef,
} from '@desk/domain/errors.ts';
import { githubDetailsVisible } from '@desk/domain/github-visibility.ts';
import type { SourceKind } from '@desk/domain/source-kinds.ts';
import type { TicketDeps } from '@desk/domain/ticket-context.ts';
import { actorForPrincipal } from '@desk/domain/tickets.ts';
import { type Connection, chosenProject } from '@desk/mcp/connection.ts';
import { headlinedFor } from '@desk/mcp/headlines.ts';
import { errorRefField, instantInput, projectField, toolInput } from '@desk/mcp/inputs.ts';
import { type DeskMcpToolName, fail, ok, refMissed, unknownProject } from '@desk/mcp/tools.ts';
import type { ToolRegistrar } from '@desk/mcp/toolsets.ts';
import type { CallToolResult } from '@modelcontextprotocol/server';
import { z } from 'zod';

export type ErrorToolsContext = {
  tickets: TicketDeps;
  sourceKinds: readonly SourceKind[];
  principal: TokenPrincipal;
  connection: Connection;
  onToolError(tool: DeskMcpToolName, error: unknown): void;
};

const DEFAULT_ERROR_LIMIT = 25;
const DEFAULT_OCCURRENCE_LIMIT = 20;

const SearchErrorsInput = z
  .object({
    project: z.string().nullish(),
    environment: z
      .string()
      .nonempty()
      .max(64)
      .nullish()
      .describe(
        'Environment of the error source ("dev", "staging"), its environment tag or the environment value of the event ("development"), any case. With since: seen in that environment at or after it',
      ),
    service: z.string().nonempty().max(120).nullish().describe('Service name, e.g. "shop-backend"'),
    state: z.enum(['open', 'closed', 'all']).nullish().describe('Default "open"'),
    text: z.string().max(200).nullish().describe('All words: key, ref, texts, error, service, labels, people, numbers'),
    since: instantInput
      .nullish()
      .describe(
        'Only errors last seen at or after this ISO 8601 instant; together with environment, last seen in that environment',
      ),
    limit: z.number().int().min(1).max(MAX_ERROR_PAGE).nullish().describe(`Default ${DEFAULT_ERROR_LIMIT}`),
  })
  .strict();

const ErrorKeyInput = z.object({ key: z.string() }).strict();

const OccurrencesInput = z
  .object({
    key: z.string(),
    limit: z.number().int().min(1).max(MAX_OCCURRENCE_PAGE).nullish().describe(`Default ${DEFAULT_OCCURRENCE_LIMIT}`),
  })
  .strict();

const GroupInput = z
  .object({
    key: z.string(),
    under: z.string(),
  })
  .strict();

const errorNotFound = (): CallToolResult => fail('error_not_found');
const ticketNotFound = (): CallToolResult => fail('ticket_not_found');
const underNotFound = (): CallToolResult => fail('under_not_found');

export function registerErrorTools(server: ToolRegistrar, context: ErrorToolsContext): void {
  const { tickets, principal, connection } = context;
  const actor = actorForPrincipal(principal, 'mcp');
  const errorRef = errorRefField(connection);
  const errorKeyInput = toolInput(ErrorKeyInput.extend({ key: errorRef }));
  const reads = { ...tickets, sourceKinds: context.sourceKinds };
  const headlined = async (rows: readonly { key: string; title: string }[], visible: boolean) =>
    headlinedFor(tickets, rows, { visible, forms: 'fixed' });

  const guarded =
    <A>(tool: DeskMcpToolName, run: (args: A) => Promise<CallToolResult>) =>
    async (args: A): Promise<CallToolResult> => {
      try {
        return await run(args);
      } catch (error) {
        context.onToolError(tool, error);
        return fail('internal_error');
      }
    };

  const groupRefusal = async (result: Exclude<AttachResult, { status: 'attached' | 'unchanged' }>) => {
    switch (result.status) {
      case 'not_found':
        return fail('ticket_not_found');
      case 'canonical_not_found':
        return fail('under_not_found');
      case 'not_an_error_ticket':
        return fail('not_an_error_ticket', {
          hint: 'Only errors are grouped. Relate other tickets with add_ticket_relation.',
        });
      case 'canonical_not_an_error_ticket':
        return fail('under_not_an_error_ticket', {
          hint: 'Name an error ticket in under (search_errors); relate other tickets with add_ticket_relation.',
        });
      case 'self':
        return fail('cannot_group_with_self');
      case 'cycle':
        return fail('would_create_cycle');
      case 'different_project':
        return fail('different_project', {
          hint: 'Errors of two projects are never grouped; relate the tickets with add_ticket_relation instead.',
        });
      case 'canonical_attached':
        return fail('under_is_grouped', {
          root: await ticketKeyById(tickets.db, result.rootTicketId, tickets.access),
          hint: 'Group under the root error instead.',
        });
      case 'already_attached':
        return fail('already_grouped', {
          under: await ticketKeyById(tickets.db, result.canonicalTicketId, tickets.access),
          hint: 'Call ungroup_ticket first to move it.',
        });
      default:
        return result satisfies never;
    }
  };

  server.registerTool(
    'search_errors',
    {
      description:
        'Search production errors (one row per fingerprint) by environment, service, state, text or last-seen time. environment with since finds the errors seen there since then. Rows carry the ticket key, ref, facts, counts and environmentLastSeen.',
      inputSchema: toolInput(SearchErrorsInput.extend({ project: projectField(connection) })),
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    guarded('search_errors', async (args: z.infer<typeof SearchErrorsInput>) => {
      const chosen = chosenProject(connection, args.project);
      if (chosen.status === 'unknown_project') return unknownProject(chosen.keys);
      const visible = await githubDetailsVisible(tickets, principal);
      const filter = {
        ...(chosen.key === undefined ? {} : { project: chosen.key }),
        ...(args.environment == null ? {} : { environment: args.environment }),
        ...(args.service == null ? {} : { service: args.service }),
        ...(args.text == null ? {} : { text: args.text, githubVisible: visible }),
        ...(args.since == null ? {} : { since: tickets.clock.toDate(tickets.clock.parseIso(args.since)) }),
      };
      const errors = await searchErrors(reads, {
        ...filter,
        state: args.state ?? 'open',
        limit: args.limit ?? DEFAULT_ERROR_LIMIT,
      });
      const closedMatches = args.state == null && errors.length === 0 ? await countClosedErrors(reads, filter) : 0;
      const closed = closedMatches === 0 ? {} : { closedMatches, hint: 'Call again with state: all.' };
      const named = await headlined(errors, visible);
      return ok({ errors: errors.map(named), count: errors.length, ...closed });
    }),
  );

  server.registerTool(
    'get_error',
    {
      description:
        'One error: structured facts, counts, environments, first and last seen, the AI guess and last run. Evidence is in get_evidence.',
      inputSchema: errorKeyInput,
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    guarded('get_error', async (args: z.infer<typeof ErrorKeyInput>) => {
      const found = await getErrorDetail(tickets, args.key);
      if (found.kind !== 'found') return refMissed(found, errorNotFound);
      const named = await headlined([found.value], await githubDetailsVisible(tickets, principal));
      return ok({ error: named(found.value) });
    }),
  );

  server.registerTool(
    'list_occurrences',
    {
      description:
        'Recent occurrences of an error, newest first: redacted message (null for a structured error source), frames, environment, version, trace and span ids with a trace link when there is one. Never sent to GitHub.',
      inputSchema: toolInput(OccurrencesInput.extend({ key: errorRef })),
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    guarded('list_occurrences', async (args: z.infer<typeof OccurrencesInput>) => {
      const result = await listOccurrences(reads, { ref: args.key, limit: args.limit ?? DEFAULT_OCCURRENCE_LIMIT });
      if (result.kind !== 'found') return refMissed(result, errorNotFound);
      const { ref, occurrences } = result.value;
      return ok({ key: ref.ticketKey, occurrences, count: occurrences.length });
    }),
  );

  server.registerTool(
    'get_evidence',
    {
      description:
        'The stored, redacted evidence of an error: message template and excerpt (null for a structured error source: the excerpt is then the stack frames), error code, exception type, latest frames and trace ids. Never sent to GitHub.',
      inputSchema: errorKeyInput,
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    guarded('get_evidence', async (args: z.infer<typeof ErrorKeyInput>) => {
      const found = await getEvidence(reads, args.key);
      return found.kind === 'found' ? ok({ evidence: found.value }) : refMissed(found, errorNotFound);
    }),
  );

  server.registerTool(
    'group_ticket',
    {
      description:
        'Declare an error a duplicate of another: `key` is attached under `under`. Desk only. Refused across projects, for a ticket already grouped, for cycles and for a ticket that is not an error.',
      inputSchema: toolInput(
        GroupInput.extend({
          key: errorRef.describe('The duplicate, as ticket key or ref: it is attached under `under`'),
          under: errorRef.describe('The error that stays, as ticket key or ref'),
        }),
      ),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    guarded('group_ticket', async (args: z.infer<typeof GroupInput>) => {
      const key = await ticketKeyForRef(tickets, args.key);
      if (key.kind !== 'found') return refMissed(key, ticketNotFound);
      const under = await ticketKeyForRef(tickets, args.under);
      if (under.kind !== 'found') return refMissed(under, underNotFound);
      const ticketId = await ticketIdByKey(tickets.db, key.value, tickets.access);
      if (ticketId === null) return ticketNotFound();
      const canonicalTicketId = await ticketIdByKey(tickets.db, under.value, tickets.access);
      if (canonicalTicketId === null) return underNotFound();
      const result = await attachTicket(
        { db: tickets.db, clock: tickets.clock, ids: tickets.ids, access: tickets.access },
        { ticketId, canonicalTicketId, reason: 'manual', actor },
      );
      if (result.status !== 'attached' && result.status !== 'unchanged') return groupRefusal(result);
      return ok({
        grouped: true,
        key: result.ticketKey,
        under: result.canonicalKey,
        movedKeys: result.status === 'attached' ? result.movedKeys : [],
        unchanged: result.status === 'unchanged',
      });
    }),
  );

  server.registerTool(
    'ungroup_ticket',
    {
      description:
        'Take an error out of its group again. The ticket is its own canonical error from now on and keeps its own record. Desk only: nothing is written to GitHub.',
      inputSchema: errorKeyInput,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    guarded('ungroup_ticket', async (args: z.infer<typeof ErrorKeyInput>) => {
      const key = await ticketKeyForRef(tickets, args.key);
      if (key.kind !== 'found') return refMissed(key, ticketNotFound);
      const ticketId = await ticketIdByKey(tickets.db, key.value, tickets.access);
      if (ticketId === null) return ticketNotFound();
      const result = await detachTicket(
        { db: tickets.db, clock: tickets.clock, ids: tickets.ids, access: tickets.access },
        { ticketId, reason: 'manual', actor },
      );
      switch (result.status) {
        case 'detached':
          return ok({ ungrouped: true, key: result.ticketKey });
        case 'not_attached':
          return fail('not_grouped');
        case 'not_found':
          return fail('ticket_not_found');
        default:
          return result satisfies never;
      }
    }),
  );
}
