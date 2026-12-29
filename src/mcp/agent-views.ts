import type { ImplementationBrief } from '@desk/domain/implementation-brief.ts';
import type { PullEvidenceView } from '@desk/domain/pull-evidence.ts';
import type { TicketActivity } from '@desk/domain/ticket-activity.ts';
import type { TicketLifecycleView } from '@desk/domain/ticket-lifecycle.ts';
import type { TicketLinkView } from '@desk/domain/tickets.ts';

function agentPull({ staleSince: _since, staleReason: _reason, ...pull }: PullEvidenceView) {
  return pull;
}

export function agentLink({ title: _title, author: _author, evidence, ...link }: TicketLinkView) {
  return { ...link, evidence: evidence === null ? null : agentPull(evidence) };
}

export function agentBriefLinks(links: ImplementationBrief['links']) {
  return {
    pr: links.pr.map(agentLink),
    issue: links.issue.map(agentLink),
    commit: links.commit.map(agentLink),
    trace: links.trace.map(agentLink),
  };
}

export function agentActivity(activity: TicketActivity | null) {
  if (activity === null) return null;
  const { hours: _hours, releases: _releases, environmentTotals: _totals, ...kept } = activity;
  return kept;
}

export function agentLifecycle(lifecycle: TicketLifecycleView) {
  return {
    ...lifecycle,
    environments: lifecycle.environments.map(({ runningSince: _since, ...environment }) => environment),
  };
}
