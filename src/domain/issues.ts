export type SyncNowResult =
  | { status: 'synced'; issueState: 'open' | 'closed' }
  | { status: 'not_modified' }
  | { status: 'not_found' }
  | { status: 'rate_limited'; retryAfterMs: number }
  | { status: 'http_error'; code: number | null };
