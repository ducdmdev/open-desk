import type { PullIssueRef } from '@desk/database/schemas/pull-evidence.ts';
import type { JsonValue } from '@desk/database/schemas/ticket-history.ts';
import { loadPullFacts, PR_LINK_STATE_FIELD, type PullFactsView } from '@desk/domain/pull-evidence.ts';
import { parseGithubPullUrl } from '@desk/domain/pull-url.ts';
import type { TicketDeps } from '@desk/domain/ticket-context.ts';
import { FIXES_HISTORY_FIELD } from '@desk/domain/ticket-fixes.ts';
import type { PrivacyProfile } from '@desk/utilities/redact.ts';

export type PullChangeView = PullFactsView & { repo: string; number: number };

type Change = { field: string; from: JsonValue; to: JsonValue };

const FIX_REF = /^(?<repo>.+)#(?<number>[1-9]\d*)$/;

function isRecord(value: JsonValue): value is { [key: string]: JsonValue } {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function held(value: JsonValue, name: string): JsonValue {
  return isRecord(value) ? (value[name] ?? null) : null;
}

function pullAt(url: JsonValue): PullIssueRef | null {
  const pull = typeof url === 'string' ? parseGithubPullUrl(url) : null;
  return pull === null ? null : { repo: `${pull.owner}/${pull.repo}`, number: pull.number };
}

function liveIn(value: JsonValue): string[] {
  const live = held(value, 'live');
  return Array.isArray(live) ? live.filter((ref) => typeof ref === 'string') : [];
}

function changedFix(change: Change): PullIssueRef | null {
  const before = liveIn(change.from);
  const after = liveIn(change.to);
  const ref = after.find((fix) => !before.includes(fix)) ?? before.find((fix) => !after.includes(fix));
  const found = ref === undefined ? undefined : FIX_REF.exec(ref)?.groups;
  return found?.repo === undefined ? null : { repo: found.repo, number: Number(found.number) };
}

export function pullRefOf(change: Change): PullIssueRef | null {
  switch (change.field) {
    case 'link': {
      const link = change.to ?? change.from;
      return held(link, 'kind') === 'pr' ? pullAt(held(link, 'url')) : null;
    }
    case PR_LINK_STATE_FIELD:
      return pullAt(held(change.to, 'url'));
    case FIXES_HISTORY_FIELD:
      return changedFix(change);
    default:
      return null;
  }
}

export async function withPulls<E extends Change>(
  deps: Pick<TicketDeps, 'db' | 'access'>,
  changes: readonly E[],
  privacyOf: (change: E) => PrivacyProfile | null,
): Promise<(E & { pull?: PullChangeView })[]> {
  const refs = changes.map((change) => pullRefOf(change));
  const wanted = refs.flatMap((ref) => ref ?? []);
  if (wanted.length === 0) return [...changes];
  const factsOf = await loadPullFacts(deps, wanted);
  return changes.map((change, index) => {
    const ref = refs[index];
    if (ref === undefined || ref === null) return change;
    return { ...change, pull: { repo: ref.repo, number: ref.number, ...factsOf(ref, privacyOf(change)) } };
  });
}
