import type { ClosingTickets, MovePreview, MoveRow, ProjectView } from '@web/api.ts';
import { done, failed } from '@web/bar.ts';
import {
  ANOTHER_MOVE,
  arrivalNote,
  belongsTitle,
  CHANGED_SINCE,
  choiceWords,
  closingQuestion,
  finishedWords,
  isGoing,
  keysSentence,
  LIST_CHANGED,
  movedSentence,
  moveLabel,
  moveProblem,
  moverName,
  staysTitle,
  stricterHint,
} from '@web/move-matching-model.ts';
import { useSession } from '@web/session.tsx';
import { useShell } from '@web/shell.ts';
import { Button } from '@web/ui/button.tsx';
import { DropdownMenuItem } from '@web/ui/dropdown-menu.tsx';
import { Fold, foldToggle } from '@web/ui/fold.tsx';
import { Hint } from '@web/ui/hint.tsx';
import { Row, Rows } from '@web/ui/row.tsx';
import { Wait } from '@web/ui/wait.tsx';
import { Word } from '@web/ui/word.tsx';
import type { MoveList } from '@web/use-move-list.ts';
import { focusingHeading, focusingNear } from '@web/use-page-focus.ts';
import { useQuestionAbout } from '@web/use-question-about.ts';
import { useResource } from '@web/use-resource.ts';
import { type RefObject, useEffect, useRef, useState } from 'react';

const PAGE = 200;

type Named = (handle: string) => string;

function useNamed(): Named {
  const { api, me } = useSession();
  const { resource } = useResource(() => api.people(), 'move-people');
  const people = (resource.state === 'ready' ? resource.data : []).map((person) => ({
    handle: person.handle,
    name: person.displayName ?? '',
  }));
  return (handle) => moverName(handle, me, people);
}

function TicketRow({ row, named }: { row: MoveRow; named: Named }) {
  const note = arrivalNote(row);
  return (
    <Row
      data-testid="move-ticket"
      data-key={row.key}
      title={row.title}
      to={`/tickets/${row.key}`}
      meta={
        <>
          <span>{row.key}</span>
          <span>{row.status.name}</span>
          {row.assignees.length === 0 ? null : (
            <span>{row.assignees.map((person) => named(person.handle)).join(', ')}</span>
          )}
        </>
      }
    >
      {note === null ? undefined : (
        <p>
          <span className={note.tone === 'warning' ? 'text-warning-ink' : undefined}>{note.text}</span>
        </p>
      )}
    </Row>
  );
}

function Stays({ preview, projects, named }: { preview: MovePreview; projects: readonly ProjectView[]; named: Named }) {
  const { api } = useSession();
  const total = preview.skipped.count;
  const { resource, reload } = useResource(async () => {
    const rows: MoveRow[] = [];
    for (let offset = preview.rows.total - total; offset < preview.rows.total; offset += PAGE) {
      const limit = Math.min(PAGE, preview.rows.total - offset);
      const result = await api.movePreview(preview.project.key, preview.includeFinished, { offset, limit });
      if (!result.ok) return result;
      rows.push(...result.data.rows.tickets);
    }
    return { ok: true as const, data: rows };
  }, `move-stays:${preview.digest}`);
  if (resource.state === 'loading') return <Wait rows={2} />;
  if (resource.state === 'error') {
    return (
      <Button type="button" variant="text" onClick={focusingNear(foldToggle, () => void reload())}>
        Try again
      </Button>
    );
  }
  const nameOf = (key: string) => projects.find((project) => project.key === key)?.name ?? key;
  return (
    <Rows data-testid="move-stays">
      {resource.data
        .filter((row) => row.outcome === 'chosen')
        .map((row) => (
          <Row
            key={row.key}
            data-testid="move-stay"
            title={row.title}
            to={`/tickets/${row.key}`}
            meta={<span>{row.key}</span>}
          >
            <p>{choiceWords(chosen(row, named), nameOf(row.from))}</p>
          </Row>
        ))}
    </Rows>
  );
}

function chosen({ chosenBy }: MoveRow, named: Named): MoveRow['chosenBy'] {
  return chosenBy?.by == null ? chosenBy : { ...chosenBy, by: named(chosenBy.by) };
}

function FinishedWord({ preview, list, changed }: { preview: MovePreview; list: MoveList; changed: () => void }) {
  if (preview.finished.count === 0) return null;
  const choose = (included: boolean) => {
    if (included === preview.includeFinished) return;
    changed();
    void list.show(included);
  };
  return (
    <>
      <Word
        what="whether finished tickets move"
        items={[false, true].map((included) => (
          <DropdownMenuItem
            key={String(included)}
            checked={included === preview.includeFinished}
            onSelect={() => choose(included)}
          >
            {included ? 'With finished tickets' : 'Without finished tickets'}
          </DropdownMenuItem>
        ))}
      >
        {finishedWords(preview.includeFinished, preview.finished.count)}
      </Word>
      .{' '}
    </>
  );
}

function useMove(preview: MovePreview, list: MoveList, moved: () => void, box: RefObject<HTMLDivElement | null>) {
  const { api } = useSession();
  const shell = useShell();
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const question = useQuestionAbout(() => JSON.stringify([preview.digest, preview.includeFinished]));

  const run = async (closeTickets: boolean) => {
    setBusy(true);
    setNote(null);
    const since = question.now();
    const result = await api.moveMatching(preview.project.key, {
      digest: preview.digest,
      includeFinished: preview.includeFinished,
      closeTickets,
    });
    setBusy(false);
    if (result.ok) {
      done(movedSentence(result.data, preview.project.name));
      shell.reloadProjects();
      await list.reload();
      requestAnimationFrame(() => {
        if (box.current?.isConnected === true) box.current.focus();
        else moved();
      });
      return;
    }
    const { error } = result;
    if (error.kind === 'unauthorized') return;
    if (error.kind === 'request_failed') {
      const current = error.detail?.movePreview;
      if (current !== undefined) {
        list.replace(current);
        setNote(CHANGED_SINCE);
        box.current?.focus();
        return;
      }
      if (error.code === 'move_in_progress') {
        setNote(ANOTHER_MOVE);
        void list.reload();
        return;
      }
      if (error.detail?.closing !== undefined) {
        askToClose(error.detail.closing, since);
        return;
      }
    }
    failed(moveProblem(error));
    void list.reload();
  };

  const askToClose = (closing: ClosingTickets, since?: string) =>
    question.put({
      text: closingQuestion(closing),
      yes: { name: 'Move and close', run: () => void run(true) },
      no: { name: 'Go back', main: true, escape: true, run: () => undefined },
      since,
      again: () => latest.current(),
    });

  const start = () => (preview.closes.count === 0 ? void run(false) : askToClose(preview.closes));
  const latest = useRef(start);
  latest.current = start;

  return { busy, note, setNote, start, drop: question.drop };
}

const FIRST_NEW = '[data-testid="move-ticket"]:nth-of-type(11) [data-row]';

function useAllRows(preview: MovePreview, list: MoveList, changed: () => void) {
  const { api } = useSession();
  const [all, setAll] = useState<{ digest: string; rows: MoveRow[] } | null>(null);
  const [loading, setLoading] = useState(false);
  const rows = all?.digest === preview.digest ? all.rows : preview.rows.tickets.filter(isGoing);

  const showAll = async () => {
    setLoading(true);
    const found: MoveRow[] = [];
    for (let offset = 0; offset < preview.count; offset += PAGE) {
      const limit = Math.min(PAGE, preview.count - offset);
      const result = await api.movePreview(preview.project.key, preview.includeFinished, { offset, limit });
      if (!result.ok) {
        setLoading(false);
        if (result.error.kind !== 'unauthorized') failed('The list could not be loaded.');
        return;
      }
      if (result.data.digest !== preview.digest) {
        setLoading(false);
        changed();
        await list.show(preview.includeFinished);
        return;
      }
      found.push(...result.data.rows.tickets.filter(isGoing));
    }
    setLoading(false);
    setAll({ digest: preview.digest, rows: found });
  };

  return { rows, loaded: all?.digest === preview.digest, loading, showAll };
}

function Matching({
  preview,
  list,
  projects,
  moved,
}: {
  preview: MovePreview;
  list: MoveList;
  projects: readonly ProjectView[];
  moved: () => void;
}) {
  const box = useRef<HTMLDivElement>(null);
  const named = useNamed();
  const move = useMove(preview, list, moved, box);
  const all = useAllRows(preview, list, () => move.setNote(LIST_CHANGED));
  useEffect(() => {
    if (all.loaded) box.current?.querySelector<HTMLElement>(FIRST_NEW)?.focus();
  }, [all.loaded]);
  return (
    <div ref={box} tabIndex={-1} className="focus:outline-none" data-testid="move-matching">
      {move.note === null ? null : (
        <Hint tone="warning" className="mb-3">
          <span data-testid="move-note">{move.note}</span>
        </Hint>
      )}
      <div className="mt-1 mb-3 flex flex-wrap items-center gap-x-3.5 gap-y-2">
        {preview.count === 0 ? null : (
          <Button type="button" loading={move.busy} onClick={move.start} data-testid="move-run">
            {move.busy ? 'Moving' : moveLabel(preview.count)}
          </Button>
        )}
        <p className="flex-[1_1_16rem] text-ink-quiet">
          <FinishedWord preview={preview} list={list} changed={move.drop} />
          {preview.count === 0 ? null : keysSentence(preview.count)}
        </p>
      </div>
      {preview.stricter ? (
        <Hint className="mb-2">
          <span data-testid="move-stricter">{stricterHint(preview.project.name)}</span>
        </Hint>
      ) : null}
      <Rows aria-label="Tickets that would move">
        {all.rows.map((row) => (
          <TicketRow key={row.key} row={row} named={named} />
        ))}
      </Rows>
      {preview.count > all.rows.length ? (
        <p className="mt-3">
          <Button type="button" variant="text" loading={all.loading} onClick={() => void all.showAll()}>
            Show all {preview.count}
          </Button>
        </p>
      ) : null}
      {preview.skipped.count === 0 ? null : (
        <Fold title={staysTitle(preview.skipped.count)} className="mt-3">
          <Stays preview={preview} projects={projects} named={named} />
        </Fold>
      )}
    </div>
  );
}

export function BelongsHere({
  list,
  projects,
  moved,
}: {
  list: MoveList;
  projects: readonly ProjectView[];
  moved: () => void;
}) {
  const { shown } = list;
  if (shown === null) {
    if (!list.failed) return null;
    return (
      <p className="mt-4.5 text-ink-quiet" data-testid="move-unknown">
        The desk did not look for matching tickets.{' '}
        <Button type="button" variant="text" onClick={focusingHeading(() => void list.reload())}>
          Try again
        </Button>
      </p>
    );
  }
  const moving = shown.includeFinished ? shown.count - shown.finished.count : shown.count;
  if (moving + shown.finished.count === 0) return null;
  const title = belongsTitle(
    moving,
    shown.finished.count,
    shown.from.map((source) => source.name),
    shown.includeFinished,
  );
  return (
    <Fold title={title} className="mt-4.5">
      <Matching preview={shown} list={list} projects={projects} moved={moved} />
    </Fold>
  );
}
