import type { DbExecutor } from '@desk/domain/ticket-context.ts';
import { sql } from 'drizzle-orm';

export type IssueKey = { repo: string; issueNumber: number };

export async function lockMirroredIssue(tx: DbExecutor, input: IssueKey): Promise<void> {
  const lockKey = `desk.mirror:${input.repo.toLowerCase()}#${input.issueNumber}`;
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${lockKey}))`);
}

export function isUniqueViolation(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current instanceof Error; depth += 1) {
    if ('code' in current && current.code === '23505') return true;
    current = current.cause;
  }
  return false;
}
