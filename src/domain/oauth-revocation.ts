import type { DeskDb } from '@desk/database/schema.ts';
import { apiTokens } from '@desk/database/schemas/api-tokens.ts';
import { oauthGrants } from '@desk/database/schemas/oauth-grants.ts';
import type { DateUtility } from '@desk/utilities/date.ts';
import { and, eq, isNull } from 'drizzle-orm';

export type GrantRevocationReason = 'revoked_by_user' | 'code_replay' | 'refresh_reuse';

export type GrantRevocation = { grantId: string; reason: GrantRevocationReason; actor: string };

export async function revokeGrantRows(
  executor: Pick<DeskDb, 'update'>,
  clock: DateUtility,
  input: GrantRevocation,
): Promise<void> {
  const now = clock.nowDate();
  await executor
    .update(oauthGrants)
    .set({ revokedAt: now, revokedReason: input.reason, updatedAt: now, updatedBy: input.actor })
    .where(and(eq(oauthGrants.id, input.grantId), isNull(oauthGrants.revokedAt)));
  await executor
    .update(apiTokens)
    .set({ revokedAt: now, updatedAt: now, updatedBy: input.actor })
    .where(and(eq(apiTokens.oauthGrantId, input.grantId), isNull(apiTokens.revokedAt)));
}
