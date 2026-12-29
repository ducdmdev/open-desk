export const REMOVED_MCP_TOOLS = [
  'issue_comment',
  'issue_set_state',
  'issue_set_labels',
  'list_labels',
  'get_publication',
  'publish_now',
  'retry_ticket_assignee_copy',
] as const;

export const REMOVED_REST_ROUTES = [
  'PUT /api/projects',
  'GET /api/issues/:key',
  'POST /api/issues/:key/publish-now',
  'POST /api/tickets/:key/assignees/retry',
  'POST /api/workflow/released/backfill',
  'POST /api/release-environments/backfill',
  'POST /api/release-environments/place',
  'POST /api/issues/mirror/rescan',
] as const;
