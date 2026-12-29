import { TOOLSETS, type Toolset } from '@desk/domain/mcp-address.ts';
import type { AttachmentMcpToolName } from '@desk/mcp/attachment-tools.ts';
import type { TelemetryMcpToolName } from '@desk/mcp/telemetry-tools.ts';
import type { DeskMcpToolName } from '@desk/mcp/tools.ts';
import type { WorkMcpToolName } from '@desk/mcp/work-tools.ts';
import type {
  McpServer,
  StandardSchemaWithJSON,
  Tool,
  ToolAnnotations,
  ToolCallback,
} from '@modelcontextprotocol/server';
import { z } from 'zod';

export type McpToolName = DeskMcpToolName | WorkMcpToolName | AttachmentMcpToolName | TelemetryMcpToolName;

export const TOOLSET_OF = {
  whoami: 'core',
  list_statuses: 'core',
  search_tickets: 'core',
  get_ticket: 'core',
  get_ticket_history: 'core',
  get_work_context: 'core',
  get_implementation_brief: 'core',
  my_queue: 'core',
  list_activity: 'core',
  update_ticket_status: 'core',
  add_comment: 'core',
  ask_person: 'core',
  link_pr: 'core',

  search_errors: 'errors',
  get_error: 'errors',
  list_occurrences: 'errors',
  get_evidence: 'errors',
  list_triage_runs: 'errors',
  group_ticket: 'errors',
  ungroup_ticket: 'errors',

  add_attachment: 'attachments',
  list_attachments: 'attachments',
  get_attachment: 'attachments',
  remove_attachment: 'attachments',

  list_projects: 'workflow',
  list_release_tracking_rules: 'workflow',
  list_ticket_templates: 'workflow',
  list_people: 'workflow',
  list_assignable_users: 'workflow',
  create_ticket: 'workflow',
  update_ticket_fields: 'workflow',
  set_ticket_assignees: 'workflow',
  edit_comment: 'workflow',
  link_ticket: 'workflow',
  add_ticket_relation: 'workflow',
  remove_ticket_relation: 'workflow',

  mute_fingerprint: 'triage',
  retriage: 'triage',
  triage_feedback: 'triage',
  lessons_stats: 'triage',
  list_error_sources: 'triage',
  get_error_source_status: 'triage',

  list_release_environments: 'releases',
  set_fix_required: 'releases',

  query_logs: 'telemetry',
  search_traces: 'telemetry',
  get_trace: 'telemetry',

  set_workflow: 'admin',
  delete_workflow_status: 'admin',
  set_release_tracking_rules: 'admin',
  create_project: 'admin',
  update_project: 'admin',
  remove_project: 'admin',
  move_matching_tickets: 'admin',
  list_ignore_rules: 'admin',
  create_ignore_rule: 'admin',
  delete_ignore_rule: 'admin',
  sync_issue_now: 'admin',
} as const satisfies Record<McpToolName, Toolset>;

export const MCP_OPTIONS = 'mcpOptions';

export const McpOptions = z.object({ toolsets: z.array(z.enum(TOOLSETS)), readOnly: z.boolean() });

type ToolDefinition<Input extends StandardSchemaWithJSON> = {
  description: string;
  inputSchema: Input;
  annotations: ToolAnnotations;
};

export type ToolRegistrar = {
  registerTool<Input extends StandardSchemaWithJSON>(
    name: McpToolName,
    definition: ToolDefinition<Input>,
    callback: ToolCallback<Input>,
  ): void;
};

type AvailableTool = {
  name: McpToolName;
  listing(): Tool;
  bind(server: McpServer): void;
};

export function createToolRegistry(readOnly: boolean): { registrar: ToolRegistrar; tools: readonly AvailableTool[] } {
  const tools: AvailableTool[] = [];
  const registrar: ToolRegistrar = {
    registerTool(name, definition, callback) {
      if (readOnly && definition.annotations.readOnlyHint !== true) return;
      tools.push({
        name,
        listing: () => ({
          name,
          description: definition.description,
          inputSchema: {
            type: 'object',
            ...definition.inputSchema['~standard'].jsonSchema.input({ target: 'draft-2020-12' }),
          },
          annotations: definition.annotations,
        }),
        bind: (server) => {
          server.registerTool(name, definition, callback);
        },
      });
    },
  };
  return { registrar, tools };
}
