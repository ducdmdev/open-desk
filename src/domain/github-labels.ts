import { tickets } from '@desk/database/schemas/tickets.ts';
import type { DeskTx } from '@desk/domain/ticket-context.ts';
import { allowValue } from '@desk/utilities/allowlist-formats.ts';
import { type ExternalProseDeps, sanitizeExternalProse } from '@desk/utilities/external-prose.ts';
import { eq } from 'drizzle-orm';

export const ENV_LABEL_PREFIX = 'env:';

export function environmentOfLabel(name: string): string | null {
  if (!name.toLowerCase().startsWith(ENV_LABEL_PREFIX)) return null;
  return allowValue('environment', name.slice(ENV_LABEL_PREFIX.length).toLowerCase());
}

export type StoredGithubLabels = { applied: boolean; labelsChanged: boolean };

export function sameList(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

export function sanitizedGithubLabels(deps: ExternalProseDeps, names: readonly string[]): string[] {
  const kept = names.flatMap((name) => {
    const prose = sanitizeExternalProse(deps, 'label', name);
    return prose.status === 'ok' ? [prose.text] : [];
  });
  return [...new Set(kept)].sort();
}

export async function storeGithubLabels(
  tx: DeskTx,
  ticketId: string,
  labels: readonly string[],
  updatedAt: Date,
): Promise<StoredGithubLabels> {
  const [row] = await tx
    .select({ githubLabels: tickets.githubLabels, githubUpdatedAt: tickets.githubUpdatedAt })
    .from(tickets)
    .where(eq(tickets.id, ticketId))
    .limit(1)
    .for('no key update');
  if (row === undefined) return { applied: false, labelsChanged: false };
  if (row.githubUpdatedAt !== null && updatedAt.getTime() < row.githubUpdatedAt.getTime()) {
    return { applied: false, labelsChanged: false };
  }
  const labelsChanged = !sameList(labels, row.githubLabels);
  const timeChanged = row.githubUpdatedAt === null || row.githubUpdatedAt.getTime() !== updatedAt.getTime();
  if (labelsChanged || timeChanged) {
    await tx
      .update(tickets)
      .set({ githubLabels: [...labels], githubUpdatedAt: updatedAt })
      .where(eq(tickets.id, ticketId));
  }
  return { applied: true, labelsChanged };
}
