export type NotShippedReason = 'duplicate' | 'not_planned';

function pullReference(label: string, number: number): string {
  return `${label} #${number}`;
}

export function fixMergedPullComment(label: string, number: number): string {
  return `Fix merged: ${pullReference(label, number)}.`;
}

export function pullOpenComment(label: string, number: number): string {
  return `Pull request ${pullReference(label, number)} is open for review.`;
}

export function mergedWithoutFixComment(label: string, number: number, statusName: string): string {
  return `Pull request ${pullReference(label, number)} merged without a fix reference. Back to ${statusName}.`;
}

export function fixMergedComment(label: string, references: readonly string[], issueNumber: number): string {
  return `Fix merged in ${label}: ${references.join(', ')}. Issue #${issueNumber} is closed.`;
}

export function closedNotShippedComment(label: string, reason: NotShippedReason, issueNumber: number): string {
  const phrase = reason === 'duplicate' ? 'a duplicate' : 'not planned';
  return `Closed as ${phrase} (${label} issue #${issueNumber}): not shipped.`;
}

const NAMES = new Intl.ListFormat('en', { style: 'long', type: 'conjunction' });

export type FollowedMove = {
  status: string;
  project: string;
  reason: 'none_deploys' | 'not_recorded' | 'recorded';
  recorded: readonly string[];
};

export function followedProjectComment({ status, project, reason, recorded }: FollowedMove): string {
  if (reason === 'none_deploys') return `Moved to ${status}. No environment of ${project} deploys its fix.`;
  if (reason === 'recorded') return `Moved to ${status}. Its fix runs on ${NAMES.format(recorded)} in ${project}.`;
  return `Moved to ${status}. Its fix does not run in ${project} yet.`;
}

export function followedEnvironmentsComment({ status, project, reason, recorded }: FollowedMove): string {
  const changed = `Moved to ${status}. The environments of ${project} changed.`;
  if (reason === 'none_deploys') return `${changed} None deploys its fix.`;
  return `${changed} Its fix runs on ${NAMES.format(recorded)}.`;
}

export function untrackedCloseComment(why: string, status: string): string {
  return `Nothing follows its release any more: ${why}. ${status}.`;
}

export function reopenedComment(label: string, issueNumber: number): string {
  return `Reopened (${label} issue #${issueNumber}).`;
}

export function closedComment(label: string, issueNumber: number): string {
  return `Closed (${label} issue #${issueNumber}).`;
}
