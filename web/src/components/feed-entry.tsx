import type { ChangeLine, FeedEntry } from '@web/change-model.ts';
import { Level } from '@web/components/level.tsx';
import { glue } from '@web/say.ts';
import { newsPath } from '@web/ticket-key.ts';
import { earlier } from '@web/today-words.ts';
import { Face } from '@web/ui/face.tsx';
import { When } from '@web/ui/when.tsx';
import { Link } from 'react-router';

const LINES_AT_ONCE = 3;

function Line({ line, now }: { line: ChangeLine; now: string }) {
  const quoteOnly = line.quote !== null && line.text === 'wrote';
  return (
    <div className="mt-1.75 grid grid-cols-[1.5rem_minmax(0,1fr)_auto] items-start gap-x-2.5">
      <Face {...line.face} size={24} />
      <p className="pt-px text-ink-quiet wrap-anywhere">
        {line.who === null ? null : <b className="text-ink">{line.who}</b>} {quoteOnly ? null : `${line.text} `}
        {line.quote === null ? null : <q className="text-ink">{line.quote}</q>}
      </p>
      <When at={line.at} now={now} className="pt-0.5 text-sm whitespace-nowrap text-ink-quiet" />
    </div>
  );
}

export function FeedItem({ entry, whole = false, now }: { entry: FeedEntry; whole?: boolean; now: string }) {
  const { ticket, lines, omitted } = entry;
  const headline = glue(ticket.headline ?? ticket.title);
  const shown = whole ? lines : lines.slice(-LINES_AT_ONCE);
  return (
    <li
      className="relative border-t border-line py-3.5 first:border-t-0"
      data-ticket={ticket.key}
      data-testid="feed-entry"
    >
      <p className="flex items-baseline gap-3 text-md font-bold text-ink-strong">
        <span className="w-7 shrink-0 self-center">
          <Level value={ticket.severity} />
        </span>
        <Link
          to={newsPath(ticket.key)}
          data-row
          title={headline}
          className="min-w-0 truncate underline-offset-4 after:absolute after:inset-0 after:rounded-surface hover:underline focus-visible:outline-none focus-visible:after:outline-[2.5px] focus-visible:after:outline-accent-line focus-visible:after:outline-solid max-tablet:whitespace-normal"
        >
          {headline}
        </Link>
        <span title={ticket.project.name} className="ml-auto shrink-0 text-sm font-normal text-ink-quiet">
          {ticket.key}
        </span>
      </p>
      {shown.map((line) => (
        <Line key={line.id} line={line} now={now} />
      ))}
      {whole && omitted > 0 ? <p className="mt-1.75 pl-8.5 text-sm text-ink-quiet">{earlier(omitted)}</p> : null}
    </li>
  );
}
