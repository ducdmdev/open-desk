import type { ListedErrorSource } from '@web/api.ts';
import { tokenEnded } from '@web/error-sources-model.ts';
import { nowIso } from '@web/format.ts';
import type { Resource } from '@web/resource-controller.ts';
import { count } from '@web/say.ts';
import { useSession } from '@web/session.tsx';
import { Button } from '@web/ui/button.tsx';
import { Fold } from '@web/ui/fold.tsx';
import { useQuestionAbout } from '@web/use-question-about.ts';
import { useResource } from '@web/use-resource.ts';
import { Trash2 } from 'lucide-react';
import { useRef } from 'react';

function ticketsKept(held: Resource<{ ticketCount: number }>): string | null {
  if (held.state === 'loading') return null;
  if (held.state === 'error') return 'The desk could not count its tickets.';
  const { ticketCount } = held.data;
  if (ticketCount === 0) return 'No ticket came from it.';
  return ticketCount === 1 ? 'Its ticket stays.' : `Its ${count(ticketCount, 'ticket')} stay.`;
}

function stopping(source: ListedErrorSource): string {
  const now = nowIso();
  const working = (source.tokens ?? []).filter((token) => !tokenEnded(token, now)).length;
  if (working === 0) return '';
  return working === 1 ? ' Its token stops now.' : ` Its ${count(working, 'token')} stop now.`;
}

function End({
  projectKey,
  source,
  onSwitch,
  onDelete,
}: {
  projectKey: string;
  source: ListedErrorSource;
  onSwitch: () => void;
  onDelete: () => void;
}) {
  const { api } = useSession();
  const { resource } = useResource(
    () => api.errorSourceStatus(projectKey, source.key),
    `source-end:${projectKey}:${source.key}`,
  );
  const kept = ticketsKept(resource);
  const question = useQuestionAbout(() => JSON.stringify([source.revision, stopping(source)]));
  const askToDelete = () =>
    question.put({
      text: `Delete ${source.displayName}?${stopping(source)}`,
      yes: { name: 'Delete it', run: onDelete },
      no: { name: 'Keep it', main: true, escape: true, run: () => undefined },
      again: () => latest.current(),
    });
  const latest = useRef(askToDelete);
  latest.current = askToDelete;
  return (
    <div className="flex flex-col gap-3" data-testid="source-end">
      {source.enabled ? (
        <div className="flex flex-wrap items-center gap-x-3.5 gap-y-2">
          <Button type="button" variant="outline" onClick={onSwitch}>
            Switch off
          </Button>
          <p className="min-w-60 flex-1 text-ink-quiet">It takes no errors until you switch it on.</p>
        </div>
      ) : null}
      <div className="flex flex-wrap items-center gap-x-3.5 gap-y-2">
        <Button type="button" variant="destructive" onClick={askToDelete} data-testid="error-source-delete">
          <Trash2 aria-hidden />
          Delete error source
        </Button>
        <p className="min-w-60 flex-1 text-ink-quiet" data-testid="source-end-kept">
          {kept} The key {source.key} is never free again.
        </p>
      </div>
    </div>
  );
}

export function SourceEnd(props: {
  projectKey: string;
  source: ListedErrorSource;
  onSwitch: () => void;
  onDelete: () => void;
}) {
  return (
    <Fold title={props.source.enabled ? 'Switch off or delete' : 'Delete this error source'}>
      <End {...props} />
    </Fold>
  );
}
