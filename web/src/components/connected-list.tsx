import { startingSentence } from '@web/client-names.ts';
import { isolatedNames } from '@web/components/isolated-names.tsx';
import type { Connected, Ended } from '@web/connect-model.ts';
import { number } from '@web/say.ts';
import { Button } from '@web/ui/button.tsx';
import { Fold } from '@web/ui/fold.tsx';
import { Heading } from '@web/ui/heading.tsx';
import { Row, Rows } from '@web/ui/row.tsx';

type Ending = (entry: Connected, from: HTMLElement) => void;

function LiveRow({ entry, onEnd }: { entry: Connected; onEnd: Ending }) {
  return (
    <Row
      title={isolatedNames(startingSentence(entry.said))}
      data-testid="connected-row"
      meta={entry.meta.length === 0 ? undefined : entry.meta.map((text) => <span key={text}>{text}</span>)}
      actions={
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="max-sm:bg-surface-active"
          aria-label={`End it, ${entry.label}`}
          onClick={(event) => onEnd(entry, event.currentTarget)}
        >
          End it
        </Button>
      }
    >
      <p>
        {entry.used}{' '}
        <span className={entry.ends.soon ? 'font-semibold text-warning-ink' : undefined}>{entry.ends.words}</span>
      </p>
    </Row>
  );
}

function EndedFold({ ended }: { ended: readonly Ended[] }) {
  if (ended.length === 0) return null;
  const title = ended.length === 1 ? '1 has ended' : `${number(ended.length)} have ended`;
  return (
    <Fold title={title}>
      <Rows>
        {ended.map((entry) => (
          <Row key={entry.key} title={isolatedNames(startingSentence(entry.said))} data-testid="ended-row">
            <p>{entry.words}</p>
          </Row>
        ))}
      </Rows>
    </Fold>
  );
}

export function ConnectedList({
  live,
  ended,
  onEnd,
}: {
  live: readonly Connected[];
  ended: readonly Ended[];
  onEnd: Ending;
}) {
  if (live.length + ended.length === 0) return null;
  return (
    <section data-testid="connected">
      <Heading>Connected</Heading>
      {live.length === 0 ? (
        <p className="text-ink-quiet">Nothing acts as you.</p>
      ) : (
        <Rows>
          {live.map((entry) => (
            <LiveRow key={entry.key} entry={entry} onEnd={onEnd} />
          ))}
        </Rows>
      )}
      <EndedFold ended={ended} />
    </section>
  );
}
