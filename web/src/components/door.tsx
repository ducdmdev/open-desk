import { BrandMark } from '@web/components/brand-mark.tsx';
import { useInstallationName } from '@web/installation.ts';
import { Button } from '@web/ui/button.tsx';
import { cn } from '@web/ui/cn.ts';
import { Wait } from '@web/ui/wait.tsx';
import { type ReactNode, type Ref, useEffect, useRef } from 'react';
import { Link } from 'react-router';

export function Door({
  asks = false,
  answers = false,
  home,
  say,
  children,
  foot,
  testId,
}: {
  asks?: boolean;
  answers?: boolean;
  home?: string;
  say: ReactNode;
  children?: ReactNode;
  foot?: ReactNode;
  testId?: string;
}) {
  const name = useInstallationName();
  const headline = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (answers) headline.current?.focus({ preventScroll: true });
  }, [answers]);
  const brand = (
    <>
      <BrandMark className="size-8" />
      <b className="min-w-0 text-2xl font-bold wrap-anywhere">{name}</b>
    </>
  );
  return (
    <main
      data-tone="deep"
      data-testid={testId}
      className="flex min-h-dvh flex-col bg-deep px-[clamp(1.25rem,6vw,6rem)] py-[clamp(1.5rem,5vh,3.25rem)] text-deep-paper"
    >
      {home === undefined ? (
        <p className="flex items-center gap-2.5">{brand}</p>
      ) : (
        <p>
          <Link to={home} className="inline-flex items-center gap-2.5 rounded-entry pointer-coarse:min-h-target">
            {brand}
          </Link>
        </p>
      )}
      <div className={cn('my-auto py-8 max-tablet:py-6.5', asks && 'max-tablet:mt-0')}>
        <Headline asks={asks} ref={headline}>
          {say}
        </Headline>
        {children}
      </div>
      {foot === undefined ? null : <p className="max-w-[60ch] text-md text-deep-quiet">{foot}</p>}
    </main>
  );
}

function Headline({ asks, ref, children }: { asks: boolean; ref: Ref<HTMLHeadingElement>; children: ReactNode }) {
  return (
    <h1
      ref={ref}
      tabIndex={-1}
      className={cn(
        'text-pretty wrap-anywhere outline-none',
        asks
          ? 'max-w-[22em] text-door-ask max-tablet:text-door-ask-phone'
          : 'max-w-[17.5em] text-door max-tablet:text-door-phone',
      )}
    >
      {children}
    </h1>
  );
}

export function DoorMore({ children, className }: { children: ReactNode; className?: string }) {
  return <p className={cn('mt-[0.9em] max-w-[44ch] text-door-more text-deep-quiet', className)}>{children}</p>;
}

export function DoorDeeds({ children }: { children: ReactNode }) {
  return <div className="mt-7 flex flex-wrap items-center gap-2.5">{children}</div>;
}

export const DOOR_BUTTON = 'h-12 min-w-33 border-deep-word px-6 text-md';

export function DoorLoading() {
  return (
    <Door say={<span className="sr-only">Loading</span>}>
      <Wait rows={4} className="max-w-160" />
    </Door>
  );
}

export function DoorUnanswered({
  say,
  more,
  onRetry,
  answers,
}: {
  say: string;
  more: string;
  onRetry: () => void;
  answers: boolean;
}) {
  return (
    <Door answers={answers} say={say} testId="door-unanswered">
      <DoorMore>{more}</DoorMore>
      <DoorDeeds>
        <Button type="button" variant="deep-outline" className={DOOR_BUTTON} onClick={onRetry}>
          Try again
        </Button>
      </DoorDeeds>
    </Door>
  );
}

export function DoorFailure() {
  return (
    <Door say="This page stopped working.">
      <DoorDeeds>
        <Button type="button" variant="deep-outline" className={DOOR_BUTTON} onClick={() => window.location.reload()}>
          Load it again
        </Button>
      </DoorDeeds>
    </Door>
  );
}
