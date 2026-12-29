import * as DialogPrimitive from '@radix-ui/react-dialog';
import type { ProjectView, TicketTemplate, TicketTemplates, TicketType } from '@web/api.ts';
import { ProjectWord } from '@web/components/scope.tsx';
import type { ChosenProject, DraftProblems } from '@web/new-ticket-model.ts';
import { cn } from '@web/ui/cn.ts';
import { DropdownMenuItem } from '@web/ui/dropdown-menu.tsx';
import { TOOL_STYLE } from '@web/ui/voice.tsx';
import { Word } from '@web/ui/word.tsx';
import { X } from 'lucide-react';
import { type RefObject, useId, useState } from 'react';

const PROBLEM = 'mt-2 font-semibold';

export function NewTicketHead({
  templates,
  template,
  projects,
  project,
  title,
  titleRef,
  problems,
  notice,
  note,
  hint,
  onType,
  onProject,
  onOpenProjects,
  onTitle,
}: {
  templates: TicketTemplates;
  template: TicketTemplate;
  projects: readonly ProjectView[] | null;
  project: ChosenProject;
  title: string;
  titleRef: RefObject<HTMLInputElement | null>;
  problems: DraftProblems;
  notice: string | null;
  note: string | null;
  hint: string | null;
  onType: (type: TicketType) => void;
  onProject: (project: string) => void;
  onOpenProjects: () => void;
  onTitle: (title: string) => void;
}) {
  const ids = useId();
  const [choosing, setChoosing] = useState(false);
  const described = [
    problems.title === undefined ? null : `${ids}-title`,
    notice === null ? null : `${ids}-notice`,
    hint === null ? null : `${ids}-hint`,
  ]
    .filter(Boolean)
    .join(' ');
  return (
    <div
      data-tone="deep"
      className="relative bg-deep px-7 pt-6 pb-5.5 text-deep-on max-tablet:px-5 max-tablet:pt-5 max-tablet:pb-4.5"
    >
      <p className="pr-10 text-xl font-medium text-deep-quiet">
        <Word
          what="the type"
          items={templates.templates.map((choice) => (
            <DropdownMenuItem
              key={choice.type}
              checked={choice.type === template.type}
              hint={choice.description}
              onSelect={() => onType(choice.type)}
            >
              {choice.label}
            </DropdownMenuItem>
          ))}
        >
          {template.label}
        </Word>
        {projects === null || projects.length < 2 ? null : (
          <>
            {' in '}
            <ProjectWord
              projects={projects}
              value={project.key}
              current={project.name ?? 'which project?'}
              open={choosing}
              onOpenChange={(open) => {
                if (open) onOpenProjects();
                setChoosing(open);
              }}
              onChoose={(key) => {
                if (key !== null) onProject(key);
              }}
              testId="input-project"
              invalid={problems.project === undefined ? undefined : `${ids}-project`}
            />
          </>
        )}
      </p>
      {problems.project === undefined ? null : (
        <p id={`${ids}-project`} role="alert" className={PROBLEM}>
          {problems.project}
        </p>
      )}
      <output className={cn(PROBLEM, 'block empty:hidden')} data-testid="new-ticket-moved">
        {note}
      </output>
      <DialogPrimitive.Close
        aria-label="Close, your text stays"
        className={cn(TOOL_STYLE, 'absolute top-3.5 right-3.5')}
      >
        <X className="size-5" aria-hidden />
      </DialogPrimitive.Close>
      <input
        ref={titleRef}
        type="text"
        value={title}
        onChange={(event) => onTitle(event.target.value)}
        aria-label="Title"
        aria-required
        aria-invalid={problems.title === undefined ? undefined : true}
        aria-describedby={described === '' ? undefined : described}
        placeholder="Title"
        autoComplete="off"
        data-testid="input-title"
        className="mt-2.5 w-full min-w-0 border-b-[2.5px] border-deep-word bg-transparent pb-2 text-say-ticket font-bold text-deep-on placeholder:text-deep-word focus:border-deep-on focus:shadow-[0_1px_0_0_var(--deep-on)] focus-visible:outline-none max-tablet:text-say-phone"
      />
      {problems.title === undefined ? null : (
        <p id={`${ids}-title`} role="alert" className={PROBLEM}>
          {problems.title}
        </p>
      )}
      {notice === null ? null : (
        <p id={`${ids}-notice`} className={PROBLEM} data-testid="new-ticket-notice">
          {notice}
        </p>
      )}
      {hint === null ? null : (
        <p id={`${ids}-hint`} className="mt-1 text-sm text-deep-quiet">
          {hint}
        </p>
      )}
    </div>
  );
}
