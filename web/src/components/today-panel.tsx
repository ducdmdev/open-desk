import type { Ticket } from '@web/api.ts';
import { Panel } from '@web/components/panel.tsx';
import { Scope } from '@web/components/scope.tsx';
import { StepText } from '@web/components/step-text.tsx';
import { glue, moment } from '@web/say.ts';
import { newsPath } from '@web/ticket-key.ts';
import { headlineOf, type Piles, type Standing, type TodayView, type TroublePart } from '@web/today-model.ts';
import * as words from '@web/today-words.ts';
import { cn } from '@web/ui/cn.ts';
import { Line, Lines, Say, Sub, Warn, Warnings } from '@web/ui/voice.tsx';
import { SAID } from '@web/ui/word.tsx';
import type { ReactNode } from 'react';
import { Link } from 'react-router';

export function TroubleWords({ parts, admin }: { parts: readonly TroublePart[]; admin: boolean }) {
  return parts.map((part) => {
    if (typeof part === 'string') return part;
    if (!admin) return part.name;
    const to = `/settings/projects/${encodeURIComponent(part.project)}/sources`;
    return (
      <Link key={`${part.project}:${part.key}`} to={to} className={SAID}>
        {part.name}
      </Link>
    );
  });
}

type PanelNews = { changes: number; since: string } | null;

export type PanelWaiting = { says: string; to: string | null };

export type PanelFacts = {
  standings: Piles;
  openS1: readonly Standing[];
  worst: Standing | null;
  trouble: readonly TroublePart[];
  admins: readonly string[];
  quiet: string;
  sourcesAt: string | null;
  muted: number;
  news: PanelNews;
  waiting: PanelWaiting | null;
  counted: { shown: number; total: number } | null;
  clientMissing: boolean;
  stale: string | null;
};

const HEADLINE_LINK = 'text-deep-on';

function Headline({ facts, told }: { facts: PanelFacts; told: ReactNode }) {
  const { worst, openS1, trouble, quiet, sourcesAt } = facts;
  if (worst !== null) {
    const { what, rest } = headlineOf(worst.ticket);
    const link = (
      <Link to={newsPath(worst.ticket.key)} className={HEADLINE_LINK}>
        {glue(what)}
      </Link>
    );
    return (
      <Say data-testid="today-headline">
        {link}
        {rest === null ? null : ` ${rest}`}
      </Say>
    );
  }
  if (trouble.length > 0) return <Say data-testid="today-headline">{told}</Say>;
  if (openS1.length > 0) return <Say data-testid="today-headline">{words.openS1(openS1.length)}</Say>;
  if (sourcesAt === null) return <Say data-testid="today-headline">{quiet}</Say>;
  return (
    <Say data-testid="today-headline">
      <Link to={sourcesAt} className={SAID}>
        {quiet}
      </Link>
    </Say>
  );
}

function Below({
  facts,
  seesGithub,
  boardLink,
  now,
}: {
  facts: PanelFacts;
  seesGithub: boolean;
  boardLink: (params: string) => string;
  now: string;
}) {
  const { worst, openS1, trouble } = facts;
  if (worst === null) {
    return trouble.length > 0 && openS1.length > 0 ? (
      <Sub data-testid="today-sub">{words.openS1(openS1.length)}</Sub>
    ) : null;
  }
  const pull: Ticket['pullRequest'] = seesGithub ? worst.ticket.pullRequest : null;
  const more = openS1.length - 1;
  return (
    <Sub data-testid="today-sub" className="[&_a]:underline [&_a]:decoration-deep-line [&_a]:underline-offset-4">
      {headlineOf(worst.ticket).rest === null ? `${words.lately(worst.ticket, now)} ` : null}
      <StepText text={worst.step.text} pull={pull} />
      {more === 0 ? null : (
        <>
          {' '}
          <Link to={boardLink('severity=S1')} className={SAID}>
            {words.moreOpen(more).link}
          </Link>{' '}
          {words.moreOpen(more).tail}
        </>
      )}
    </Sub>
  );
}

function Waiting({ waiting, onShow }: { waiting: PanelWaiting; onShow: () => void }) {
  const said = cn('inline-flex min-h-7 items-center text-left pointer-coarse:min-h-target', SAID);
  return (
    <p className="mt-4 text-lg max-tablet:mt-3" data-testid="today-waiting">
      {waiting.to === null ? (
        <button type="button" className={said} onClick={onShow}>
          {waiting.says}
        </button>
      ) : (
        <Link to={waiting.to} className={said}>
          {waiting.says}
        </Link>
      )}
    </p>
  );
}

export function TodayPanel({
  facts,
  view,
  onView,
  onWaiting,
  admin,
  seesGithub,
  boardLink,
  now,
}: {
  facts: PanelFacts;
  view: TodayView;
  onView: (view: TodayView) => void;
  onWaiting: () => void;
  admin: boolean;
  seesGithub: boolean;
  boardLink: (params: string) => string;
  now: string;
}) {
  const { standings, trouble, worst, news, counted } = facts;
  const told = (
    <>
      <TroubleWords parts={trouble} admin={admin} />
      {admin ? null : ` ${words.tellAdmins(facts.admins)}`}
    </>
  );
  const bare = standings.nobody.filter((standing) => standing.ticket.severity === 'S1').length;
  const line = (
    pile: keyof Piles,
    long: (value: number) => string,
    short: (value: number) => string,
    more?: ReactNode,
  ) => {
    const value = standings[pile].length;
    if (value === 0) return null;
    return (
      <Line on={view === pile} onClick={() => onView(view === pile ? null : pile)} short={short(value)} more={more}>
        {long(value)}
      </Line>
    );
  };
  return (
    <Panel>
      <Scope />
      <Headline facts={facts} told={told} />
      <Below facts={facts} seesGithub={seesGithub} boardLink={boardLink} now={now} />
      {counted === null ? null : (
        <p className="mt-2.5 text-md text-deep-quiet" data-testid="today-counted">
          {words.counted(counted.shown, counted.total)}
        </p>
      )}
      {facts.waiting === null ? null : <Waiting waiting={facts.waiting} onShow={onWaiting} />}
      <Lines data-testid="today-lines">
        {line('you', words.yours, words.SHORT.yours)}
        {line('review', words.needReview, words.SHORT.needReview)}
        {line(
          'nobody',
          words.unassigned,
          words.SHORT.unassigned,
          bare === 0 ? undefined : (
            <Link
              to={boardLink('severity=S1&who=nobody')}
              className="ml-0.5 text-deep-quiet underline decoration-deep-word decoration-2 underline-offset-5 hover:text-deep-on max-tablet:hidden"
            >
              {words.s1At(bare)}
            </Link>
          ),
        )}
        {line('others', words.withOthers, words.SHORT.withOthers)}
        {line('way', words.onTheWay, words.SHORT.onTheWay)}
        {news === null || news.changes === 0 ? null : (
          <Line
            on={view === 'news'}
            onClick={() => onView(view === 'news' ? null : 'news')}
            short={words.SHORT.changes(news.changes)}
          >
            {words.changesSince(news.changes, moment(news.since, now))}
          </Line>
        )}
      </Lines>
      {facts.muted === 0 ? null : (
        <p className="mt-2.5 text-md text-deep-quiet">
          <Link to={boardLink('muted=1')} className="hover:text-deep-on hover:underline">
            {words.muted(facts.muted)}
          </Link>
        </p>
      )}
      <Warnings>
        {worst !== null && trouble.length > 0 ? <Warn data-testid="today-trouble">{told}</Warn> : null}
        {facts.stale === null ? null : <Warn data-testid="today-refresh-error">{facts.stale}</Warn>}
        {facts.clientMissing ? (
          <Warn data-testid="today-client">
            <Link to="/connect" className={SAID}>
              Connect your AI client
            </Link>{' '}
            to work on tickets.
          </Warn>
        ) : null}
      </Warnings>
    </Panel>
  );
}
