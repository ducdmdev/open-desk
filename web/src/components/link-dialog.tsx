import type { ApiClient, LinkCandidate, LinkKind } from '@web/api.ts';
import { ErrorPanel } from '@web/components/feedback.tsx';
import { FindSheet, type FoundGroup, TicketLine } from '@web/components/find-sheet.tsx';
import { count } from '@web/say.ts';
import { Dialog } from '@web/ui/dialog.tsx';
import { Spinner } from '@web/ui/spinner.tsx';
import { useFocusReturn } from '@web/ui/use-focus-return.ts';
import { PHONE, useMediaQuery } from '@web/use-media-query.ts';
import { useResource } from '@web/use-resource.ts';
import { useEffect, useState } from 'react';

const TYPING_PAUSE_MS = 250;

const QUESTIONS: Readonly<Record<LinkKind, string>> = {
  same: 'Which ticket has the same failure?',
  parent: 'Which ticket is this a part of?',
  blocked_by: 'Which ticket blocks this one?',
};

const REFUSALS: Readonly<Record<NonNullable<LinkCandidate['refusal']>, string>> = {
  self: 'It is this ticket.',
  listed: 'Already in this list.',
  closed: 'It is closed.',
  grouped: 'It belongs to another group.',
  part: 'It is a part of this one.',
  waits: 'It waits for this one.',
  other_project: 'It is in another project.',
  no_error: 'It is not an error.',
};

function useSettled(value: string): string {
  const [settled, setSettled] = useState(value);
  useEffect(() => {
    const timer = window.setTimeout(() => setSettled(value), TYPING_PAUSE_MS);
    return () => window.clearTimeout(timer);
  }, [value]);
  return settled;
}

function about(candidate: LinkCandidate, project: string): string {
  const errors = candidate.errors === null ? null : count(candidate.errors.count, 'error');
  const elsewhere = candidate.project.key === project ? null : candidate.project.name;
  const facts = [candidate.key, candidate.status.name, errors, elsewhere].filter(Boolean).join(', ');
  return candidate.refusal == null ? facts : `${facts}. ${REFUSALS[candidate.refusal]}`;
}

function listed(candidates: readonly LinkCandidate[], project: string): FoundGroup[] {
  if (candidates.length === 0) return [];
  const rows = candidates.map((candidate) => ({
    id: candidate.key,
    testId: `link-candidate-${candidate.key}`,
    disabled: candidate.refusal != null,
    body: <TicketLine severity={candidate.severity} title={candidate.headline} about={about(candidate, project)} />,
  }));
  return [{ name: 'Tickets', rows }];
}

export function LinkDialog({
  ticketKey,
  project,
  kind,
  api,
  onPick,
  onClose,
}: {
  ticketKey: string;
  project: string;
  kind: LinkKind;
  api: Pick<ApiClient, 'linkCandidates'>;
  onPick: (candidate: LinkCandidate) => void;
  onClose: () => void;
}) {
  const [term, setTerm] = useState('');
  const query = useSettled(term.trim());
  const found = useResource(() => api.linkCandidates(ticketKey, kind, query), `${kind}:${query}`);
  const focus = useFocusReturn();
  const phone = useMediaQuery(PHONE);
  const candidates = found.resource.state === 'ready' ? found.resource.data : [];

  const pick = (key: string) => {
    const candidate = candidates.find((entry) => entry.key === key);
    if (candidate === undefined || candidate.refusal != null) return;
    onClose();
    window.setTimeout(() => onPick(candidate), 0);
  };

  const nothing = found.resource.state === 'ready' && candidates.length === 0;
  const between = (() => {
    if (found.resource.state === 'loading') {
      return (
        <div className="border-t border-line px-6 py-3">
          <Spinner label="Searching" />
        </div>
      );
    }
    if (found.resource.state !== 'error') return null;
    return (
      <div className="border-t border-line px-2.5 py-2.5">
        <ErrorPanel
          title="The search did not work."
          error={found.resource.error}
          onRetry={() => void found.reload()}
          testId="link-search-error"
        />
      </div>
    );
  })();

  return (
    <Dialog open onOpenChange={(open) => (open ? undefined : onClose())}>
      <FindSheet
        title={QUESTIONS[kind]}
        asked={phone}
        placeholder={phone ? 'Key or word' : QUESTIONS[kind]}
        typed={term}
        onType={setTerm}
        groups={listed(candidates, project)}
        onRun={pick}
        enterRuns={query === term.trim()}
        nothing={
          nothing ? (
            <span data-testid="link-nothing">
              {query === '' ? 'No ticket can be linked here.' : 'Nothing has these words.'}
            </span>
          ) : null
        }
        between={between}
        testId="link-dialog"
        inputTestId="link-search"
        {...focus}
      />
    </Dialog>
  );
}
