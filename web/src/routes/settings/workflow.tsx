import type { TrackedEnvironment, Workflow } from '@web/api.ts';
import { askedList } from '@web/components/closing-lines.tsx';
import { SettingsFailed, SettingsPage, SettingsWait } from '@web/components/settings-page.tsx';
import { StatusDot } from '@web/components/status-dot.tsx';
import { WorkflowDelete } from '@web/components/workflow-delete.tsx';
import { WorkflowEffects } from '@web/components/workflow-effects.tsx';
import { WorkflowMoves } from '@web/components/workflow-moves.tsx';
import { WorkflowStatusDetails } from '@web/components/workflow-status.tsx';
import { WorkflowRefusal, WorkflowStatuses } from '@web/components/workflow-statuses.tsx';
import { useSession } from '@web/session.tsx';
import { projectName, useShell } from '@web/shell.ts';
import { Button } from '@web/ui/button.tsx';
import { cn } from '@web/ui/cn.ts';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@web/ui/dropdown-menu.tsx';
import { Heading } from '@web/ui/heading.tsx';
import { measuredFoot } from '@web/ui/measured-foot.ts';
import { SaveBar } from '@web/ui/save-bar.tsx';
import { Tick } from '@web/ui/tick.tsx';
import { SAID, Word } from '@web/ui/word.tsx';
import { useListOrder } from '@web/use-list-order.ts';
import { BESIDE, useMediaQuery } from '@web/use-media-query.ts';
import { useResource } from '@web/use-resource.ts';
import { useUnderPointer } from '@web/use-under-pointer.ts';
import { ADD_BUTTON, useWorkflowDraft, type WorkflowDraftState } from '@web/use-workflow-draft.ts';
import { canStart, type Draft, everywhere, PLACES, type Place, statusOf, usesOf } from '@web/workflow-model.ts';
import {
  conflictSay,
  effectsOf,
  lonelySay,
  shownName,
  startSay,
  statusesSay,
  toldSay,
  UNSAVED,
} from '@web/workflow-words-model.ts';
import { Plus } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';

const NAME_FIELD = '[data-testid="workflow-status-name"]';

const rowOf = (key: string, inside: string) => `[data-status="${key}"] ${inside}`;

function AddStatus({ onAdd }: { onAdd: (place: Place) => void }) {
  const chosen = useRef<Place | null>(null);
  return (
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger asChild>
        <Button type="button" variant="outline" data-testid="workflow-add">
          <Plus aria-hidden />
          Add status
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="end"
        onCloseAutoFocus={(event) => {
          const place = chosen.current;
          chosen.current = null;
          if (place === null) return;
          event.preventDefault();
          onAdd(place);
        }}
      >
        {PLACES.map((place) => (
          <DropdownMenuItem
            key={place.key}
            onSelect={() => {
              chosen.current = place.key;
            }}
          >
            {place.name}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function StartWord({ draft, onStart }: { draft: Draft; onStart: (key: string) => void }) {
  const start = draft.statuses.find((status) => status.initial);
  return (
    <Word
      what="where new tickets start"
      items={draft.statuses.filter(canStart).map((status) => (
        <DropdownMenuItem key={status.key} checked={status.initial} onSelect={() => onStart(status.key)}>
          <StatusDot color={status.color} />
          {shownName(status)}
        </DropdownMenuItem>
      ))}
    >
      {start === undefined ? 'no status' : shownName(start)}
    </Word>
  );
}

function useRowFocus(refused: WorkflowDraftState['state']['refused']) {
  const [wanted, setWanted] = useState<readonly string[] | null>(null);
  useEffect(() => {
    if (wanted === null) return;
    for (const selector of wanted) {
      const found = document.querySelector<HTMLElement>(selector);
      if (found === null || found.matches(':disabled')) continue;
      found.focus();
      break;
    }
    setWanted(null);
  }, [wanted]);
  const turn = refused?.focus === true ? refused.turn : null;
  const key = refused?.key ?? null;
  const field = refused?.field ?? null;
  useEffect(() => {
    if (turn === null || key === null) return;
    setWanted([rowOf(key, field === 'name' ? NAME_FIELD : '[aria-expanded]')]);
  }, [turn, key, field]);
  return setWanted;
}

function useSaveFromName(save: () => void, saving: boolean, focus: (selectors: readonly string[]) => void) {
  const fromName = useRef(false);
  const before = useRef(saving);
  useEffect(() => {
    const ended = before.current && !saving;
    before.current = saving;
    if (!ended || !fromName.current) return;
    fromName.current = false;
    if (document.activeElement === document.body) focus([NAME_FIELD]);
  }, [saving, focus]);
  return () => {
    fromName.current = true;
    save();
  };
}

function WorkflowSettings({
  workflow,
  environments,
}: {
  workflow: Workflow;
  environments: readonly TrackedEnvironment[] | null;
}) {
  const shell = useShell();
  const beside = useMediaQuery(BESIDE);
  const uses = environments === null ? {} : usesOf(environments, (key) => projectName(shell, key) ?? key);
  const editor = useWorkflowDraft(workflow, uses);
  const { state, actions, facts, dirty, saving, asked, deletion } = editor;
  const { base, draft, refused, conflict } = state;
  const box = useRef<HTMLDivElement>(null);
  const [said, setSaid] = useState('');
  const focus = useRowFocus(refused);
  const saveFromName = useSaveFromName(editor.save, saving, focus);
  const under = useUnderPointer(state.open);

  const stepped = (key: string, by: -1 | 1) => {
    const edit = actions.step(key, by);
    if (edit.ok) setSaid(toldSay(edit.draft, key));
  };

  const order = useListOrder(box, {
    start: editor.drag.start,
    over: (key, spot) => {
      const place = PLACES.find((entry) => entry.key === spot.group);
      if (place === undefined) return;
      const edit = editor.drag.put(key, place.key, spot.before);
      if (edit?.ok === true) setSaid(toldSay(edit.draft, key));
    },
    end: () => editor.drag.end(),
    step: stepped,
  });

  const added = (place: Place) => {
    const key = actions.add(place);
    if (key !== null) focus([rowOf(key, NAME_FIELD)]);
  };

  const lines = dirty
    ? effectsOf(base, draft, { tickets: facts.tickets, untracked: editor.untracked, gone: state.gone })
    : [];
  const start = <StartWord draft={draft} onStart={actions.start} />;
  const say = dirty ? (
    UNSAVED
  ) : (
    <>
      {statusesSay(draft.statuses.length)} New tickets start in {start}.
    </>
  );
  const startLine = startSay(draft);
  const closes = askedList(asked);
  const named =
    closes === null ? null : (
      <span className="block" data-testid="workflow-closing-tickets">
        {closes}
      </span>
    );
  const sub = dirty ? (
    <>
      <span className="block">New tickets start in {start}.</span>
      {beside ? (
        <>
          {named}
          <WorkflowEffects lines={lines.filter((line) => line !== startLine)} few={6} />
        </>
      ) : null}
    </>
  ) : undefined;
  const warn =
    conflict === null ? undefined : (
      <span data-testid="workflow-conflict">
        {conflictSay(conflict.by, conflict.left)}
        <WorkflowEffects lines={conflict.lost} few={6} testId="workflow-lost" />
        {dirty ? (
          <button type="button" data-word className={cn(SAID, 'mt-1')} onClick={actions.discard}>
            Discard mine
          </button>
        ) : null}
      </span>
    );
  const saveBar = (
    <SaveBar
      changed={dirty}
      saving={saving}
      onSave={editor.save}
      onDiscard={actions.discard}
      className={beside ? '' : 'static mt-2 pb-4'}
    />
  );

  return (
    <SettingsPage
      name="Workflow"
      heading="Statuses"
      say={say}
      sub={sub}
      warnings={[lonelySay(draft), environments === null ? 'The environments could not be loaded.' : null]}
      warn={warn}
      actions={<AddStatus onAdd={added} />}
      wide
      testId="settings-workflow"
    >
      <div
        className="relative flex min-w-0 flex-col"
        data-testid="workflow-editor"
        data-tickets={editor.ticketsKnown ? 'known' : 'unknown'}
        inert={saving}
      >
        {refused === null || (refused.key !== null && statusOf(draft, refused.key) !== undefined) ? null : (
          <WorkflowRefusal refused={refused} />
        )}
        <WorkflowStatuses
          draft={draft}
          uses={environments === null ? null : uses}
          counts={facts.tickets}
          open={state.open}
          refused={refused}
          order={order}
          box={box}
          said={said}
          onToggle={actions.toggle}
          details={(status, id) => (
            <WorkflowStatusDetails
              status={status}
              draft={draft}
              base={base}
              uses={uses[status.key] ?? []}
              id={id}
              nameError={refused?.key === status.key && refused.field === 'name' ? refused.text : null}
              blocked={dirty}
              counting={deletion.counting === status.key}
              actions={actions}
              onStep={(by, pressed) => {
                const button = `[data-move="${by < 0 ? 'up' : 'down'}"]`;
                under.keep(
                  pressed,
                  () => document.querySelector<HTMLElement>(rowOf(status.key, button)),
                  () => stepped(status.key, by),
                );
                focus([rowOf(status.key, button), rowOf(status.key, '[aria-expanded]')]);
              }}
              onDelete={() => {
                deletion.start(status.key);
                if (!status.saved) focus([ADD_BUTTON]);
              }}
              onSave={saveFromName}
            />
          )}
        />
        <section className="mt-11">
          <Heading note="Members can move tickets only along these. Admins and the desk can move them anywhere.">
            Moves
          </Heading>
          <Tick checked={everywhere(draft)} onChange={actions.everywhere} className="mt-3 mb-4.5 w-fit">
            Members can move tickets anywhere
          </Tick>
          <WorkflowMoves draft={draft} onMove={actions.move} onRow={actions.row} />
        </section>
      </div>
      {beside || !dirty ? (
        saveBar
      ) : (
        <div
          ref={measuredFoot}
          data-foot
          className="sticky bottom-0 z-sticky -mx-5 mt-4 bg-surface-page px-5 pt-3 shadow-[0_-1px_0_var(--line)]"
          data-testid="workflow-foot"
        >
          <p className="max-h-[40dvh] overflow-y-auto text-ink-quiet">
            {named}
            <WorkflowEffects lines={lines} few={3} />
          </p>
          {saveBar}
        </div>
      )}
      <div aria-hidden style={{ height: under.room }} />
      {deletion.deleting === null ? null : (
        <WorkflowDelete
          draft={base}
          statusKey={deletion.deleting.key}
          name={deletion.deleting.name}
          held={deletion.deleting.held}
          removing={deletion.removing}
          onCancel={deletion.cancel}
          onDelete={deletion.confirm}
        />
      )}
    </SettingsPage>
  );
}

export function WorkflowPage() {
  const { api } = useSession();
  const workflow = useResource(() => api.workflow(), 'workflow');
  const environments = useResource(() => api.getReleaseEnvironments(), 'release-environments');

  if (workflow.resource.state === 'error') {
    return (
      <SettingsFailed
        name="Workflow"
        error={workflow.resource.error}
        onRetry={() => void workflow.reload()}
        testId="workflow-error"
      />
    );
  }
  if (workflow.resource.state === 'loading' || environments.resource.state === 'loading') {
    return <SettingsWait testId="workflow-loading" />;
  }
  const known = environments.resource.state === 'ready' ? environments.resource.data : null;
  return <WorkflowSettings workflow={workflow.resource.data} environments={known} />;
}
