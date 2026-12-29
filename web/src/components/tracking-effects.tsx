import type { ClosingTickets } from '@web/api.ts';
import { NAMED_IN_A_SENTENCE } from '@web/closing-model.ts';
import { Closes, TicketKeys } from '@web/components/closing-lines.tsx';
import { count, number } from '@web/say.ts';
import { SAID } from '@web/ui/word.tsx';
import type { Preview } from '@web/use-closing-preview.ts';
import { useState } from 'react';

const LISTED_AT_FIRST = 10;

function closingOf(preview: Preview): ClosingTickets | null {
  return preview.state === 'answered' && preview.closing.count > 0 ? preview.closing : null;
}

export function saysSomething(preview: Preview, blank: boolean): boolean {
  return blank || preview.state === 'unknown' || closingOf(preview) !== null;
}

export function ClosingLines({ preview, blank }: { preview: Preview; blank: boolean }) {
  const closing = closingOf(preview);
  return (
    <>
      {closing === null ? null : <Closes closing={closing} />}
      {preview.state === 'unknown' ? <span className="block">The desk cannot tell what would close.</span> : null}
      {blank ? <span className="mt-1 block">A rule without a condition takes every ticket.</span> : null}
    </>
  );
}

function Listed({ keys, one, many, then = '' }: { keys: readonly string[]; one: string; many: string; then?: string }) {
  const [all, setAll] = useState(false);
  if (keys.length <= NAMED_IN_A_SENTENCE) {
    return (
      <span className="block">
        <TicketKeys keys={keys} /> {keys.length === 1 ? one : many}.{then}
      </span>
    );
  }
  const shown = all ? keys : keys.slice(0, LISTED_AT_FIRST);
  const hidden = keys.length - shown.length;
  return (
    <>
      <span className="block">
        {count(keys.length, 'ticket')} {many}.{then}
      </span>
      <span className="mt-1 block text-base">
        <TicketKeys keys={shown} />
        {hidden > 0 ? (
          <>
            {' '}
            <button type="button" className={SAID} onClick={() => setAll(true)}>
              {number(hidden)} more
            </button>
          </>
        ) : null}
      </span>
    </>
  );
}

export function ClosedLines({ closed, failed }: { closed: readonly string[]; failed: readonly string[] }) {
  return (
    <>
      {closed.length === 0 ? null : <Listed keys={closed} one="was closed" many="were closed" />}
      {failed.length === 0 ? null : (
        <Listed
          keys={failed}
          one="could not be closed yet"
          many="could not be closed yet"
          then=" The desk tries again."
        />
      )}
    </>
  );
}
