import type { ApiError } from '@web/api.ts';
import { describeApiError } from '@web/board-model.ts';
import { Panel } from '@web/components/panel.tsx';
import { besideTryAgain } from '@web/say.ts';
import { Button } from '@web/ui/button.tsx';
import { cn } from '@web/ui/cn.ts';
import { Heading } from '@web/ui/heading.tsx';
import { Say, Sub, Warn, Warnings } from '@web/ui/voice.tsx';
import { Wait } from '@web/ui/wait.tsx';
import { focusingHeading } from '@web/use-page-focus.ts';
import { usePageTitle } from '@web/use-page-title.ts';
import { ArrowLeft } from 'lucide-react';
import type { ReactNode } from 'react';
import { Link } from 'react-router';

export function SettingsPage({
  name,
  title,
  heading,
  of,
  say,
  sub,
  warnings = [],
  warn,
  actions,
  note,
  back,
  wide = false,
  testId,
  children,
}: {
  name: string;
  title?: string | undefined;
  heading?: string | undefined;
  of?: string | undefined;
  say: ReactNode;
  sub?: ReactNode;
  warnings?: readonly (string | null)[];
  warn?: ReactNode;
  actions?: ReactNode;
  note?: ReactNode;
  back?: { to: string; label: string } | undefined;
  wide?: boolean;
  testId: string;
  children: ReactNode;
}) {
  usePageTitle(title ?? null, of === undefined ? name : `${name} · ${of}`, 'Settings');
  return (
    <div className={cn('flex min-w-0 flex-col', wide ? 'max-w-206' : 'max-w-160')} data-testid={testId}>
      <Panel>
        <Say>{say}</Say>
        {sub === undefined || sub === null ? null : <Sub>{sub}</Sub>}
        <Warnings>
          {warnings.map((warning) =>
            warning === null ? null : (
              <Warn key={warning} data-testid="settings-warning">
                {warning}
              </Warn>
            ),
          )}
          {warn === undefined || warn === null ? null : <Warn data-testid="settings-warning">{warn}</Warn>}
        </Warnings>
      </Panel>
      {back === undefined ? null : (
        <Link
          to={back.to}
          className="-mt-2 mb-2 -ml-2 inline-flex min-h-8 items-center gap-1.5 self-start rounded-entry pr-2.5 pl-1.5 font-semibold text-ink-quiet hover:bg-surface-active hover:text-ink pointer-coarse:min-h-target"
        >
          <ArrowLeft className="size-4" aria-hidden />
          {back.label}
        </Link>
      )}
      <Heading note={note} actions={actions}>
        {heading ?? title ?? name}
      </Heading>
      {children}
    </div>
  );
}

export function SettingsWait({ testId }: { testId: string }) {
  return (
    <div data-testid={testId}>
      <Wait rows={7} />
    </div>
  );
}

export function SettingsFailed({
  name,
  error,
  onRetry,
  testId,
}: {
  name: string;
  error: ApiError;
  onRetry: () => void;
  testId: string;
}) {
  usePageTitle(name, 'Settings');
  return (
    <Panel>
      <div data-testid={testId}>
        <Say>{`${name} could not be loaded.`}</Say>
        {error.kind === 'unauthorized' ? null : <Sub>{besideTryAgain(describeApiError(error))}</Sub>}
        <div className="mt-4.5">
          <Button type="button" variant="deep" onClick={focusingHeading(onRetry)}>
            Try again
          </Button>
        </div>
      </div>
    </Panel>
  );
}
