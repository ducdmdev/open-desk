import { githubMirrorCursors } from '@desk/database/schemas/github-mirror-cursors.ts';
import { type IssueTaker, issuesOf } from '@desk/domain/repo-routing.ts';
import type { DeskTx, TicketDeps } from '@desk/domain/ticket-context.ts';
import { and, eq, isNull } from 'drizzle-orm';

type Taker = Pick<IssueTaker, 'repos' | 'issueLabels'>;

type Intake = { all: boolean; labels: ReadonlySet<string> };

function intakeOf(projects: readonly Taker[], repo: string): Intake {
  const taking = projects.filter((project) => (issuesOf(project.repos, repo) ?? 'off') !== 'off');
  return {
    all: taking.some((project) => issuesOf(project.repos, repo) === 'all'),
    labels: new Set(taking.flatMap((project) => project.issueLabels)),
  };
}

export function reposTakingMore(before: readonly Taker[], after: readonly Taker[]): string[] {
  const listed = new Set(after.flatMap((project) => project.repos.map((setting) => setting.repo)));
  return [...listed].filter((repo) => {
    const was = intakeOf(before, repo);
    const is = intakeOf(after, repo);
    return !was.all && (is.all || [...is.labels].some((label) => !was.labels.has(label)));
  });
}

export async function restartIssueIntake(
  tx: DeskTx,
  deps: Pick<TicketDeps, 'clock' | 'ids'>,
  repos: readonly string[],
  by: string,
): Promise<void> {
  const now = deps.clock.nowDate();
  for (const repo of repos) {
    const [replaced] = await tx
      .update(githubMirrorCursors)
      .set({ deletedAt: now, deletedBy: by, updatedAt: now, updatedBy: by })
      .where(
        and(
          eq(githubMirrorCursors.repo, repo),
          eq(githubMirrorCursors.resource, 'issues'),
          isNull(githubMirrorCursors.deletedAt),
        ),
      )
      .returning({
        since: githubMirrorCursors.since,
        bootstrapState: githubMirrorCursors.bootstrapState,
        createdAt: githubMirrorCursors.createdAt,
      });
    if (replaced === undefined) continue;
    const readUpTo = replaced.since ?? (replaced.bootstrapState === 'done' ? replaced.createdAt : null);
    await tx.insert(githubMirrorCursors).values({
      id: deps.ids.generate(),
      repo,
      resource: 'issues',
      since: readUpTo,
      createdAt: now,
      createdBy: by,
    });
  }
}
