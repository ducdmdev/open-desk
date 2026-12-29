import type { RepoIssues, RepoSetting, RepoStatus } from '@web/api.ts';
import { type MenuAction, RowMenu } from '@web/components/row-menu.tsx';
import { ISSUE_CHOICES, ISSUE_ORDER, issuesRest, readingOf } from '@web/repositories-model.ts';
import { Button } from '@web/ui/button.tsx';
import { cn } from '@web/ui/cn.ts';
import { DropdownMenuItem } from '@web/ui/dropdown-menu.tsx';
import { Row } from '@web/ui/row.tsx';
import { Word } from '@web/ui/word.tsx';
import { useAfterClose } from '@web/use-after-close.ts';
import { ExternalLink } from 'lucide-react';

function choiceHint(issues: RepoIssues, takenBy: string | null, read: boolean): string | undefined {
  if (issues === 'all' && takenBy !== null) return `${takenBy} has them.`;
  return !read && issues === 'off' ? undefined : ISSUE_CHOICES[issues].hint;
}

export function IssueWord({
  what,
  value,
  takenBy,
  onChoose,
  className,
  read,
}: {
  what: string;
  value: RepoIssues;
  takenBy: string | null;
  onChoose: (issues: RepoIssues) => void;
  className?: string;
  read: boolean;
}) {
  const closing = useAfterClose();
  return (
    <Word
      what={what}
      className={cn('text-left', className)}
      onCloseAutoFocus={closing.onCloseAutoFocus}
      items={ISSUE_ORDER.map((issues) => {
        const off = issues === 'all' && takenBy !== null;
        return (
          <DropdownMenuItem
            key={issues}
            checked={issues === value}
            disabled={off}
            hint={choiceHint(issues, takenBy, read)}
            onSelect={closing.after(() => {
              if (issues !== value) onChoose(issues);
            })}
          >
            {ISSUE_CHOICES[issues].name}
          </DropdownMenuItem>
        );
      })}
    >
      {ISSUE_CHOICES[value].name}
    </Word>
  );
}

const TONES = { warn: 'text-warning-ink', bad: 'text-danger-ink', calm: undefined } as const;

function Problem({ status, now }: { status: RepoStatus; now: string }) {
  const reading = readingOf(status, now);
  if (reading.tone === 'calm') return null;
  return (
    <p data-testid="repository-problem">
      <span className={TONES[reading.tone]}>{reading.text}</span> {reading.advice}
      {reading.link === null ? null : (
        <>
          {' '}
          <a
            href={reading.link}
            target="_blank"
            rel="noreferrer"
            className="hit-target font-semibold text-accent-ink underline decoration-accent-line underline-offset-3 hover:decoration-current"
          >
            Open GitHub
          </a>
        </>
      )}
    </p>
  );
}

function metaOf(status: RepoStatus | undefined, now: string): string | null {
  if (status === undefined) return null;
  const reading = readingOf(status, now);
  return reading.tone === 'calm' ? reading.text : reading.last;
}

export function RepositoryRow({
  setting,
  status,
  now,
  shared,
  takenBy,
  unnamed,
  unlisted,
  onChoose,
  onName,
  onRemove,
  read,
}: {
  setting: RepoSetting;
  status: RepoStatus | undefined;
  now: string;
  shared: string | null;
  takenBy: string | null;
  unnamed: boolean;
  unlisted: boolean;
  read: boolean;
  onChoose: (issues: RepoIssues) => void;
  onName: () => void;
  onRemove: (from: HTMLElement | null) => void;
}) {
  const { repo, issues } = setting;
  const meta = metaOf(status, now);
  const actions: (MenuAction | null)[] = [
    unnamed && issues !== 'off' ? { name: 'Name issue labels', run: onName } : null,
    unlisted ? { name: 'Change issue labels', run: onName } : null,
    { name: 'Remove', danger: true, run: onRemove },
  ];
  return (
    <Row
      data-testid="repository"
      data-repo={repo}
      title={repo}
      meta={meta === null ? undefined : <span data-testid="repository-read">{meta}</span>}
      actionsClassName="max-sm:col-span-1 max-sm:col-start-2 max-sm:row-start-1 max-sm:justify-self-end"
      actions={
        <RowMenu
          label={`More for ${repo}`}
          testId="repository-menu"
          first={
            <DropdownMenuItem asChild>
              <a href={`https://github.com/${repo}`} target="_blank" rel="noreferrer">
                Open on GitHub
                <ExternalLink className="ml-auto" aria-hidden />
              </a>
            </DropdownMenuItem>
          }
          actions={actions}
        />
      }
    >
      <p data-testid="repository-issues">
        <IssueWord
          what={`which issues of ${repo} become tickets`}
          value={issues}
          takenBy={takenBy}
          onChoose={onChoose}
          read={read}
        />{' '}
        {issuesRest(issues, read)}
        {shared === null ? null : ` ${shared}`}
      </p>
      {status === undefined ? null : <Problem status={status} now={now} />}
      {read && issues === 'labelled' && unnamed ? (
        <p data-testid="repository-unnamed">
          <span className="text-warning-ink">No issue comes in before you name</span>{' '}
          <Button type="button" variant="text" onClick={onName}>
            a label
          </Button>
          .
        </p>
      ) : null}
    </Row>
  );
}
