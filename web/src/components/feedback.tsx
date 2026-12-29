import type { ApiError } from '@web/api.ts';
import { describeApiError } from '@web/board-model.ts';
import { besideTryAgain } from '@web/say.ts';
import { Alert } from '@web/ui/alert.tsx';
import { Button } from '@web/ui/button.tsx';
import { Skeleton } from '@web/ui/skeleton.tsx';
import { Say, Sub, Warnings } from '@web/ui/voice.tsx';
import { focusingHeading } from '@web/use-page-focus.ts';
import { RotateCw } from 'lucide-react';

export function ErrorPanel({
  title,
  error,
  onRetry,
  testId,
  describe = describeApiError,
}: {
  title: string;
  error: ApiError;
  onRetry?: (event: { currentTarget: Element }) => void;
  testId: string;
  describe?: (error: ApiError) => string;
}) {
  return (
    <Alert
      tone="danger"
      title={title}
      data-testid={testId}
      actions={
        onRetry === undefined ? null : (
          <Button variant="outline" size="sm" onClick={onRetry}>
            <RotateCw aria-hidden />
            Try again
          </Button>
        )
      }
    >
      {error.kind === 'unauthorized' ? null : (
        <p>{onRetry === undefined ? describe(error) : besideTryAgain(describe(error))}</p>
      )}
    </Alert>
  );
}

export function RefreshWarning({ error, testId }: { error: ApiError | null; testId: string }) {
  return (
    <Warnings>
      {error === null || error.kind === 'unauthorized' ? null : (
        <Alert tone="warning" role="none" data-testid={testId}>
          <p>{describeApiError(error)}</p>
        </Alert>
      )}
    </Warnings>
  );
}

export function LoadFailure({
  what,
  error,
  onRetry,
  testId,
}: {
  what: string;
  error: ApiError;
  onRetry: () => void;
  testId: string;
}) {
  return (
    <div data-testid={testId}>
      <Say>{`${what} could not be loaded.`}</Say>
      <Sub>{besideTryAgain(describeApiError(error))}</Sub>
      <div className="mt-4.5">
        <Button type="button" variant="deep" onClick={focusingHeading(onRetry)}>
          Try again
        </Button>
      </div>
    </div>
  );
}

export function BoardSkeleton({ columns }: { columns: number }) {
  return (
    <div data-testid="board-loading" className="flex min-h-0 flex-1 gap-2 overflow-hidden" aria-busy="true">
      <span className="sr-only">Loading the board</span>
      {Array.from({ length: columns }, (_, index) => `column-${index}`).map((id) => (
        <div
          key={id}
          className="flex min-w-56 flex-1 basis-0 flex-col gap-2 rounded-surface bg-surface-sunken p-2 max-sm:not-first-of-type:hidden"
        >
          <Skeleton className="h-6 w-32" />
          <Skeleton className="h-20 w-full" />
          <Skeleton className="h-20 w-full" />
          <Skeleton className="h-20 w-full" />
        </div>
      ))}
    </div>
  );
}
