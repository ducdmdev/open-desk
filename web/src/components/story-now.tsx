import type { TicketDetail, TicketLifecycle, Workflow } from '@web/api.ts';
import {
  hiddenLinksLine,
  type MoreLink,
  moreLinks,
  type OtherVersion,
  type Standing,
  type StandingRow,
  standingOf,
} from '@web/now-model.ts';
import type { Resource } from '@web/resource-controller.ts';
import { count, exact } from '@web/say.ts';
import { projectSettingsPath } from '@web/settings-pages-model.ts';
import { Button } from '@web/ui/button.tsx';
import { cn } from '@web/ui/cn.ts';
import { Fold } from '@web/ui/fold.tsx';
import { useCopy } from '@web/ui/use-copy.ts';
import { Wait } from '@web/ui/wait.tsx';
import { When } from '@web/ui/when.tsx';
import { focusingHeading } from '@web/use-page-focus.ts';
import type { ReactNode } from 'react';
import { Link } from 'react-router';

const ROW =
  'border-line not-first:border-t max-tablet:grid max-tablet:grid-cols-[minmax(0,1fr)_auto] max-tablet:gap-x-3 max-tablet:py-2';
const CELL = 'py-1.5 pr-4 align-top text-ink-quiet max-tablet:p-0 max-tablet:even:text-right';

function At({ at, now, children }: { at: string | null; now: string; children: ReactNode }) {
  if (at === null) return children;
  return (
    <time dateTime={at} title={exact(at, now)}>
      {children}
    </time>
  );
}

function Row({ row, now }: { row: StandingRow; now: string }) {
  const onlyErrors = row.version === '' && row.fix === '' && 'max-tablet:empty:hidden';
  return (
    <tr
      className={cn(ROW, 'max-tablet:grid-cols-[auto_minmax(0,1fr)]')}
      data-testid="release-environment"
      data-key={row.key}
    >
      <th scope="row" className="py-1.5 pr-4 text-left align-top font-semibold whitespace-nowrap max-tablet:p-0">
        {row.name}
      </th>
      <td className={cn(CELL, 'wrap-anywhere', onlyErrors)}>{row.version}</td>
      <td className={cn(CELL, row.good && 'text-success-ink', onlyErrors)}>{row.fix}</td>
      <td className={cn(CELL, 'max-tablet:text-right')}>
        <At at={row.lastAt} now={now}>
          {row.errors}
        </At>
      </td>
    </tr>
  );
}

function Versions({
  others,
  now,
  noun = 'other version',
}: {
  others: readonly OtherVersion[];
  now: string;
  noun?: string;
}) {
  if (others.length === 0) return null;
  return (
    <Fold title={count(others.length, noun)}>
      <table className="w-full" data-testid="other-versions">
        <tbody>
          {others.map((other) => (
            <tr key={other.id} className={ROW}>
              <th scope="row" className="py-1.5 pr-4 text-left align-top font-semibold wrap-anywhere max-tablet:p-0">
                {other.version}
              </th>
              <td className={CELL}>{other.environment}</td>
              <td className={CELL}>{other.count}</td>
              <td className={CELL}>
                <At at={other.lastAt} now={now}>
                  {other.last}
                </At>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </Fold>
  );
}

function Stands({ standing, project, now }: { standing: Standing; project: string; now: string }) {
  if (standing.kind === 'empty') {
    return (
      <>
        <p className="pt-1.25 font-semibold" data-testid="release-none">
          {standing.say}{' '}
          {standing.canAdd ? (
            <Link to={projectSettingsPath(project, 'environments')} className="desk-link">
              {standing.paused === true ? 'Open environments' : 'Add environments'}
            </Link>
          ) : null}
        </p>
        <Versions others={standing.others} noun="version" now={now} />
      </>
    );
  }
  if (standing.kind === 'quiet') {
    return (
      <p className="pt-1.25 font-semibold" data-testid="release-quiet">
        {standing.say}
        {standing.at === null ? null : (
          <>
            {' '}
            <When at={standing.at} now={now} />
          </>
        )}
      </p>
    );
  }
  return (
    <>
      <table className="w-full" data-testid="release-environments">
        <tbody>
          {standing.rows.map((row) => (
            <Row key={row.key} row={row} now={now} />
          ))}
        </tbody>
      </table>
      <Versions others={standing.others} now={now} />
    </>
  );
}

function TraceCopy({ link }: { link: MoreLink }) {
  const { copy } = useCopy(link.trace ?? '');
  return (
    <Button variant="text" onClick={() => void copy()} title={link.trace ?? undefined}>
      {link.label}
    </Button>
  );
}

function OtherLink({ link }: { link: MoreLink }) {
  if (link.trace !== null) return <TraceCopy link={link} />;
  if (link.url === null) return <span className="wrap-anywhere">{link.label}</span>;
  return (
    <a href={link.url} target="_blank" rel="noreferrer" className="desk-link wrap-anywhere">
      {link.label}
    </a>
  );
}

function Links({ ticket }: { ticket: TicketDetail }) {
  const links = moreLinks(ticket);
  const hidden = ticket.hiddenLinks?.count ?? 0;
  return (
    <>
      {links.length === 0 ? null : (
        <Fold title={count(links.length, 'more link')}>
          <ul className="flex flex-col items-start gap-1" data-testid="links-list">
            {links.map((link) => (
              <li key={link.id}>
                <OtherLink link={link} />
              </li>
            ))}
          </ul>
        </Fold>
      )}
      {hidden === 0 ? null : (
        <p className="mt-2 text-ink-quiet" data-testid="links-hidden">
          {hiddenLinksLine(hidden)}
        </p>
      )}
    </>
  );
}

export function StoryNow({
  ticket,
  lifecycle,
  workflow,
  admin,
  now,
  onRetry,
}: {
  ticket: TicketDetail;
  lifecycle: Resource<TicketLifecycle>;
  workflow: Workflow;
  admin: boolean;
  now: string;
  onRetry: () => void;
}) {
  const environments = (() => {
    if (lifecycle.state === 'loading') {
      return (
        <div aria-busy="true" data-testid="release-loading">
          <Wait rows={2} />
        </div>
      );
    }
    if (lifecycle.state === 'error') {
      return (
        <p className="pt-1.25 font-semibold" data-testid="release-error">
          The environments could not be loaded.{' '}
          <Button variant="text" onClick={focusingHeading(onRetry)}>
            Try again
          </Button>
        </p>
      );
    }
    const standing = standingOf({ ticket, lifecycle: lifecycle.data, workflow, now, admin });
    return <Stands standing={standing} project={ticket.project.key} now={now} />;
  })();
  return (
    <>
      {environments}
      <Links ticket={ticket} />
    </>
  );
}
