import type { SetupState } from '@web/api.ts';
import { type Extra, stillToAdd } from '@web/first-run-model.ts';
import { Button, linkButtonStyle } from '@web/ui/button.tsx';
import { Heading } from '@web/ui/heading.tsx';
import { Row, RowLink, Rows } from '@web/ui/row.tsx';
import { usePutAway } from '@web/use-put-away.ts';
import { Link } from 'react-router';

export function StillToAdd({
  extras,
  main,
  onPutAway,
}: {
  extras: readonly Extra[];
  main: boolean;
  onPutAway?: (from: Element) => void;
}) {
  if (extras.length === 0) return null;
  return (
    <section aria-label="Still to add" data-testid="next-steps">
      <Heading
        actions={
          onPutAway === undefined ? undefined : (
            <Button
              type="button"
              variant="text"
              onClick={(event) => onPutAway(event.currentTarget)}
              data-testid="next-steps-close"
            >
              Do not show this again
            </Button>
          )
        }
      >
        Still to add
      </Heading>
      <Rows>
        {extras.map((extra, at) => (
          <Row
            key={extra.name}
            title={extra.name}
            actions={
              main && at === 0 ? (
                <Link to={extra.to} className={linkButtonStyle('default')}>
                  {extra.deed}
                </Link>
              ) : (
                <RowLink to={extra.to}>{extra.deed}</RowLink>
              )
            }
          >
            <p>{extra.why}</p>
          </Row>
        ))}
      </Rows>
    </section>
  );
}

export function DeskStillToAdd({
  project,
  setup,
  onClosed,
}: {
  project: string | null;
  setup: SetupState;
  onClosed: () => void;
}) {
  const putAway = usePutAway(onClosed);
  const extras = stillToAdd({
    project,
    connected: setup.source !== null,
    have: setup.have,
    aiClientUsed: setup.aiClientUsed,
  });
  return <StillToAdd extras={extras} main={false} onPutAway={(from) => putAway(from, false)} />;
}
