import type { ClosingTickets } from '@web/api.ts';
import { NAMED_IN_A_SENTENCE } from '@web/closing-model.ts';
import { count, number } from '@web/say.ts';
import { SAID } from '@web/ui/word.tsx';
import { Fragment } from 'react';
import { Link } from 'react-router';

function separator(index: number, total: number): string {
  if (index === 0) return '';
  return index === total - 1 ? ' and ' : ', ';
}

export function TicketKeys({ keys, more = 0 }: { keys: readonly string[]; more?: number }) {
  const total = keys.length + (more > 0 ? 1 : 0);
  return (
    <>
      {keys.map((key, index) => (
        <Fragment key={key}>
          {separator(index, total)}
          <Link to={`/tickets/${encodeURIComponent(key)}`} className={`whitespace-nowrap ${SAID}`}>
            {key}
          </Link>
        </Fragment>
      ))}
      {more > 0 ? `${separator(keys.length, total)}${number(more)} more` : null}
    </>
  );
}

export function Closes({ closing }: { closing: ClosingTickets }) {
  if (closing.count <= NAMED_IN_A_SENTENCE) {
    return (
      <span className="block">
        Closes <TicketKeys keys={closing.tickets} />.
      </span>
    );
  }
  return (
    <>
      <span className="block">Closes {count(closing.count, 'ticket')}.</span>
      <span className="mt-1 block text-base">
        <TicketKeys keys={closing.tickets} more={closing.count - closing.tickets.length} />
      </span>
    </>
  );
}

export function askedList(asked: ClosingTickets | null) {
  return asked === null || asked.count <= NAMED_IN_A_SENTENCE ? null : <Closes closing={asked} />;
}
