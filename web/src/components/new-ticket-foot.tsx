import type { DeskPerson, Severity } from '@web/api.ts';
import { ATTACHMENT_ACCEPT } from '@web/attachments-model.ts';
import { SignInLink } from '@web/components/session-ended.tsx';
import { PeopleItems, SeverityItems } from '@web/components/ticket-words.tsx';
import { peopleSentence, type RefusalLine } from '@web/new-ticket-model.ts';
import type { Resource } from '@web/resource-controller.ts';
import { besideTryAgain, count } from '@web/say.ts';
import { peopleChoices } from '@web/ticket-choices-model.ts';
import { Button } from '@web/ui/button.tsx';
import { DropdownMenuItem } from '@web/ui/dropdown-menu.tsx';
import { Word } from '@web/ui/word.tsx';
import { focusingNear, menuOf } from '@web/use-page-focus.ts';
import { Paperclip } from 'lucide-react';
import { useRef } from 'react';

export type Sending = { step: 'filing' } | { step: 'files'; at: number; of: number };

function PeopleMenu({
  people,
  chosen,
  meId,
  onToggle,
  onRetry,
}: {
  people: Resource<DeskPerson[]>;
  chosen: readonly string[];
  meId: string;
  onToggle: (id: string) => void;
  onRetry: () => void;
}) {
  if (people.state === 'loading') return <DropdownMenuItem disabled>Loading people</DropdownMenuItem>;
  if (people.state === 'error') {
    return (
      <DropdownMenuItem stay hint="Try again" onSelect={focusingNear(menuOf, onRetry)}>
        The people could not be loaded.
      </DropdownMenuItem>
    );
  }
  const listed = new Set(people.data.map((person) => person.id));
  const gone = chosen.filter((id) => !listed.has(id)).map((id) => ({ id, handle: 'Somebody' }));
  const choices = peopleChoices({ people: people.data, assignees: gone, chosen, lockedOut: [], meId });
  return <PeopleItems choices={choices} meId={meId} onToggle={onToggle} />;
}

function Attach({ onFiles, hint }: { onFiles: (files: File[]) => void; hint: string }) {
  const picker = useRef<HTMLInputElement>(null);
  return (
    <>
      <input
        ref={picker}
        type="file"
        multiple
        hidden
        accept={ATTACHMENT_ACCEPT}
        onChange={(event) => {
          onFiles(Array.from(event.target.files ?? []));
          event.target.value = '';
        }}
        data-testid="new-ticket-file"
      />
      <Button
        type="button"
        variant="ghost"
        size="icon"
        aria-label="Attach files"
        title={hint}
        onClick={() => picker.current?.click()}
        data-testid="new-ticket-attach"
      >
        <Paperclip aria-hidden />
      </Button>
    </>
  );
}

export function NewTicketFoot({
  people,
  assignees,
  meId,
  severity,
  severityProblem,
  restart,
  sending,
  line,
  onToggle,
  onRetryPeople,
  onSeverity,
  files,
  onRetry,
}: {
  people: Resource<DeskPerson[]>;
  assignees: readonly string[];
  meId: string;
  severity: { value: Severity | null } | null;
  severityProblem: string | undefined;
  restart: { label: string; run: () => void } | null;
  sending: Sending | null;
  line: RefusalLine | null;
  onToggle: (id: string) => void;
  onRetryPeople: () => void;
  onSeverity: (value: Severity | null) => void;
  files: { add: (files: File[]) => void; hint: string } | null;
  onRetry: () => void;
}) {
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-2.5 border-t border-line bg-surface-raised px-7 pt-3.75 pb-5 max-tablet:px-5 max-tablet:pt-3.5 max-tablet:pb-4.5">
      <p className="mr-auto min-w-0 text-ink-quiet">
        <Word
          what="who is on it"
          items={
            <PeopleMenu people={people} chosen={assignees} meId={meId} onToggle={onToggle} onRetry={onRetryPeople} />
          }
        >
          {peopleSentence(assignees, people.state === 'ready' ? people.data : null, meId)}
        </Word>
        {severity === null ? null : (
          <>
            {', '}
            <span data-invalid={severityProblem === undefined ? undefined : true} tabIndex={-1}>
              <Word what="the severity" items={<SeverityItems value={severity.value} onSelect={onSeverity} />}>
                {severity.value ?? 'no severity'}
              </Word>
            </span>
          </>
        )}
        .
      </p>
      {restart === null ? null : (
        <Button type="button" variant="text" onClick={restart.run}>
          {restart.label}
        </Button>
      )}
      {files === null ? null : <Attach onFiles={files.add} hint={files.hint} />}
      <Button type="submit" loading={sending !== null} data-testid="new-ticket-submit">
        File ticket
      </Button>
      {severityProblem === undefined ? null : (
        <p role="alert" className="w-full text-sm font-medium text-danger-ink">
          {severityProblem}
        </p>
      )}
      <output className="w-full text-sm text-ink-quiet empty:sr-only">
        {sending?.step === 'files' ? `Adding ${sending.at} of ${count(sending.of, 'file')}` : ''}
      </output>
      {line === null ? null : (
        <p role="alert" className="w-full font-semibold text-danger-ink" data-testid="new-ticket-error">
          {line.retry ? besideTryAgain(line.text) : line.text}{' '}
          {line.retry ? (
            <Button type="button" variant="text" onClick={onRetry}>
              Try again
            </Button>
          ) : null}
          {line.signedOut ? <SignInLink className="desk-link" /> : null}
        </p>
      )}
    </div>
  );
}
