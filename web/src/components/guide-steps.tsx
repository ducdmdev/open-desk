import type { GuideStep, StepState } from '@web/first-run-model.ts';
import { cn } from '@web/ui/cn.ts';
import { Check } from 'lucide-react';
import { Link } from 'react-router';

const MARKS: Record<StepState, string> = {
  done: 'border-transparent bg-deep-lift text-deep-on',
  now: 'border-transparent bg-deep-paper text-deep-ink',
  failing: 'border-transparent bg-deep-paper text-deep-ink',
  later: 'border-deep-line',
};

const ALSO_SAID: Record<StepState, string | null> = {
  done: ', done',
  now: null,
  later: null,
  failing: ', does not work',
};

const current = (state: StepState) => state === 'now' || state === 'failing';

export function GuideSteps({ steps }: { steps: readonly GuideStep[] }) {
  return (
    <ol
      className="mt-6 grid gap-0.5 text-lg text-deep-quiet max-tablet:mt-3.5 max-tablet:gap-0 max-tablet:text-md"
      aria-label="First steps"
    >
      {steps.map((step) => (
        <li
          key={step.number}
          className={cn('flex min-h-9.5 items-center gap-3', current(step.state) && 'font-semibold text-deep-on')}
          aria-current={current(step.state) ? 'step' : undefined}
          data-testid={`guide-step-${step.number}`}
          data-state={step.state}
        >
          <span
            aria-hidden
            className={cn(
              'grid size-6.5 shrink-0 place-items-center rounded-full border-[1.5px] text-sm font-bold',
              MARKS[step.state],
            )}
          >
            {step.state === 'done' ? <Check className="size-3.75" /> : null}
            {step.state === 'failing' ? '!' : null}
            {step.state === 'now' || step.state === 'later' ? step.number : null}
          </span>
          <span className="min-w-0 wrap-anywhere">
            {step.to === null ? (
              step.label
            ) : (
              <Link
                to={step.to}
                className="underline decoration-deep-line decoration-[1.5px] underline-offset-4 hover:text-deep-on hover:decoration-current pointer-coarse:inline-flex pointer-coarse:min-h-target pointer-coarse:items-center"
              >
                {step.label}
              </Link>
            )}
            <span className="sr-only">{ALSO_SAID[step.state]}</span>
          </span>
        </li>
      ))}
    </ol>
  );
}
