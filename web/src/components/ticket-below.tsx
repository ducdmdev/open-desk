import { COMMENT_BOX, focusAfterRemoval } from '@web/focus-after-removal.ts';
import type { Details, TogetherList } from '@web/ticket-panel-model.ts';
import { Button } from '@web/ui/button.tsx';
import { Fold } from '@web/ui/fold.tsx';
import { useCopy } from '@web/ui/use-copy.ts';
import { When } from '@web/ui/when.tsx';
import { Fragment, type ReactNode } from 'react';
import { Link } from 'react-router';

const ITEM =
  'grid grid-cols-[auto_minmax(0,1fr)_auto_auto] items-baseline gap-x-3.5 max-tablet:grid-cols-[auto_minmax(0,1fr)] max-tablet:gap-y-0.5 max-tablet:py-1';

function Together({ list, onTakeOut }: { list: TogetherList; onTakeOut: (list: TogetherList, key: string) => void }) {
  const takeOut = (from: HTMLElement, key: string) => {
    const refocus = focusAfterRemoval(from, `[data-list="${list.id}"] button[aria-expanded], ${COMMENT_BOX}`);
    onTakeOut(list, key);
    window.setTimeout(refocus, 0);
  };
  return (
    <Fold title={list.title}>
      <ul className="flex flex-col gap-1" data-testid={list.id === 'same' ? 'section-grouped' : `together-${list.id}`}>
        {list.items.map((item) => (
          <li key={item.key} className={ITEM} data-testid={`${list.id === 'same' ? 'grouped' : list.id}-${item.key}`}>
            <Link to={`/tickets/${item.key}`} className="desk-link pointer-coarse:min-h-target">
              {item.key}
            </Link>
            <span className="min-w-0 truncate max-tablet:whitespace-normal" title={item.title}>
              {item.title}
            </span>
            <span className="text-ink-quiet max-tablet:col-start-2">{item.note}</span>
            <Button
              variant="text"
              className="justify-self-start max-tablet:col-start-2"
              aria-label={`Take it out: ${item.key}`}
              onClick={(event) => takeOut(event.currentTarget, item.key)}
            >
              Take it out
            </Button>
          </li>
        ))}
      </ul>
    </Fold>
  );
}

function Fingerprint({ value }: { value: string }) {
  const { copy } = useCopy(value);
  return (
    <Button variant="text" className="font-mono text-sm" title="Copy" onClick={() => void copy()}>
      <span className="wrap-anywhere">{value}</span>
      <span className="sr-only">, copy the fingerprint</span>
    </Button>
  );
}

function Row({ name, children }: { name: string; children: ReactNode }) {
  return (
    <div className="contents">
      <dt className="text-ink-quiet">{name}</dt>
      <dd className="min-w-0 wrap-anywhere max-tablet:mb-2.5">{children}</dd>
    </div>
  );
}

function DetailList({ details, now }: { details: Details; now: string }) {
  return (
    <dl
      className="grid grid-cols-[auto_minmax(0,1fr)] items-baseline gap-x-6 gap-y-1.75 max-tablet:grid-cols-1 max-tablet:gap-y-0"
      data-testid="ticket-details"
    >
      <Row name="Project">
        <Link to={details.project.to} className="desk-link" data-testid="project-board">
          {details.project.name}
        </Link>
      </Row>
      {details.labels.length === 0 ? null : (
        <Row name="Labels">
          {details.labels.map((label, index) => (
            <Fragment key={label.name}>
              {index === 0 ? null : ', '}
              <Link to={label.to} className="desk-link">
                {label.name}
              </Link>
            </Fragment>
          ))}
        </Row>
      )}
      {details.component === null ? null : <Row name="Component">{details.component}</Row>}
      {details.release === null ? null : <Row name="Release">{details.release}</Row>}
      <Row name="Made">{details.made}</Row>
      {details.changed === null ? null : (
        <Row name="Changed">
          <When at={details.changed} now={now} />
        </Row>
      )}
      {details.fingerprint === null ? null : (
        <Row name="Fingerprint">
          <Fingerprint value={details.fingerprint} />
        </Row>
      )}
    </dl>
  );
}

export function TicketBelow({
  lists,
  details,
  now,
  onTakeOut,
}: {
  lists: readonly TogetherList[];
  details: Details;
  now: string;
  onTakeOut: (list: TogetherList, key: string) => void;
}) {
  return (
    <div className="flex min-w-0 flex-col items-stretch gap-1 pl-10.75 tablet:pl-32" data-lines="">
      {lists.map((list) => (
        <div key={list.id} data-list={list.id}>
          <Together list={list} onTakeOut={onTakeOut} />
        </div>
      ))}
      <Fold title="Details">
        <DetailList details={details} now={now} />
      </Fold>
    </div>
  );
}
