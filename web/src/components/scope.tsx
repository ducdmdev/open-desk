import type { ProjectView } from '@web/api.ts';
import { FILTER_PROJECTS_FROM, matchingProjects } from '@web/project-scope-model.ts';
import { projectName, useShell } from '@web/shell.ts';
import { cn } from '@web/ui/cn.ts';
import { Input } from '@web/ui/input.tsx';
import { Popover, PopoverContent, PopoverTrigger } from '@web/ui/popover.tsx';
import { SAID } from '@web/ui/word.tsx';
import { Check } from 'lucide-react';
import { type KeyboardEvent, useEffect, useRef, useState } from 'react';

const ENTRY =
  'flex min-h-row w-full cursor-pointer items-center gap-2.5 rounded-entry px-2.75 py-1.5 text-left font-medium text-ink hover:bg-surface-sunken active:bg-surface-active pointer-coarse:min-h-target';

function Entry({
  label,
  projectKey,
  chosen,
  onChoose,
}: {
  label: string;
  projectKey: string | null;
  chosen: boolean;
  onChoose: () => void;
}) {
  return (
    <li>
      <button
        type="button"
        onClick={onChoose}
        aria-current={chosen ? 'true' : undefined}
        className={ENTRY}
        data-entry
        data-testid={`project-entry-${projectKey ?? 'all'}`}
      >
        <span className="min-w-0 flex-1 wrap-anywhere">{label}</span>
        {projectKey === null ? null : <span className="shrink-0 font-normal text-ink-quiet">{projectKey}</span>}
        {chosen ? <Check className="size-4 shrink-0 text-accent-ink" aria-hidden /> : null}
      </button>
    </li>
  );
}

function moveFocus(event: KeyboardEvent<HTMLDivElement>): void {
  const entries = [...event.currentTarget.querySelectorAll<HTMLElement>('[data-entry]')];
  const at = entries.findIndex((entry) => entry.matches(':focus'));
  const targets: Partial<Record<string, number>> = {
    ArrowDown: at + 1,
    ArrowUp: at - 1,
    Home: 0,
    End: entries.length - 1,
  };
  const target = targets[event.key];
  if (target === undefined) return;
  if (document.activeElement instanceof HTMLInputElement && event.key !== 'ArrowDown') return;
  event.preventDefault();
  entries[Math.min(Math.max(target, 0), entries.length - 1)]?.focus();
}

function ProjectChoices({
  projects,
  value,
  all,
  testId,
  onChoose,
}: {
  projects: readonly ProjectView[];
  value: string | null;
  all: boolean;
  testId: string;
  onChoose: (project: string | null) => void;
}) {
  const [filter, setFilter] = useState('');
  const found = matchingProjects(projects, filter);
  const filtering = projects.length >= FILTER_PROJECTS_FROM;
  return (
    <div className="flex min-h-0 flex-col gap-1">
      {filtering ? (
        <Input
          value={filter}
          onChange={(event) => setFilter(event.target.value)}
          onKeyDown={(event) => {
            const only = found[0];
            if (event.key !== 'Enter' || filter.trim() === '' || only === undefined) return;
            event.preventDefault();
            onChoose(only.key);
          }}
          aria-label="Find a project"
          placeholder="Find a project"
          autoComplete="off"
          data-testid={`${testId}-filter`}
        />
      ) : null}
      <ul className="max-h-[min(24rem,50vh)] overflow-y-auto" aria-label="Projects">
        {all && filter.trim() === '' ? (
          <>
            <Entry label="All projects" projectKey={null} chosen={value === null} onChoose={() => onChoose(null)} />
            <li aria-hidden className="mx-2 my-1.5 h-px bg-line" />
          </>
        ) : null}
        {found.map((project) => (
          <Entry
            key={project.key}
            label={project.name}
            projectKey={project.key}
            chosen={value === project.key}
            onChoose={() => onChoose(project.key)}
          />
        ))}
      </ul>
      {found.length === 0 ? (
        <output className="block px-2.75 py-1 text-xs text-ink-quiet" data-testid={`${testId}-none`}>
          No project has this name.
        </output>
      ) : null}
    </div>
  );
}

export function ProjectWord({
  projects,
  value,
  current,
  all = false,
  open,
  onOpenChange,
  onChoose,
  testId,
  invalid,
}: {
  projects: readonly ProjectView[];
  value: string | null;
  current: string;
  all?: boolean;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onChoose: (project: string | null) => void;
  testId: string;
  invalid?: string | undefined;
}) {
  return (
    <Popover open={open} onOpenChange={onOpenChange}>
      <PopoverTrigger asChild>
        <button
          type="button"
          data-word
          aria-label={`${current}, change the project`}
          aria-describedby={invalid}
          data-invalid={invalid === undefined ? undefined : true}
          title="Change the project"
          className={cn('hit-target text-left wrap-anywhere', SAID)}
          data-testid={testId}
        >
          {current}
        </button>
      </PopoverTrigger>
      <PopoverContent
        align="start"
        className="flex w-72 flex-col p-1.75"
        aria-label="Choose a project"
        data-testid={`${testId}-list`}
        onKeyDown={moveFocus}
        onOpenAutoFocus={(event) => {
          if (!(event.currentTarget instanceof HTMLElement)) return;
          const target =
            event.currentTarget.querySelector<HTMLElement>('input') ??
            event.currentTarget.querySelector<HTMLElement>('[aria-current="true"]');
          if (target === null) return;
          event.preventDefault();
          target.focus();
        }}
      >
        <ProjectChoices
          projects={projects}
          value={value}
          all={all}
          testId={testId}
          onChoose={(key) => {
            onOpenChange(false);
            onChoose(key);
          }}
        />
      </PopoverContent>
    </Popover>
  );
}

export function Scope({ inline = false }: { inline?: boolean }) {
  const shell = useShell();
  const { projects, offerScope } = shell;
  const [open, setOpen] = useState(false);
  const several = (projects?.length ?? 0) > 1;
  const reload = useRef(shell.reloadProjects);
  reload.current = shell.reloadProjects;

  useEffect(() => {
    if (!several) return;
    return offerScope(() => {
      reload.current();
      setOpen(true);
    });
  }, [several, offerScope]);

  if (!several || projects === null) return null;
  const word = (
    <ProjectWord
      projects={projects}
      value={shell.project}
      current={projectName(shell, shell.project) ?? (inline ? 'all projects' : 'All projects')}
      all
      open={open}
      onOpenChange={(next) => {
        if (next) shell.reloadProjects();
        setOpen(next);
      }}
      onChoose={shell.choose}
      testId="project-switcher"
    />
  );
  return inline ? word : <p className="mb-3 text-md max-tablet:mb-2">{word}</p>;
}
