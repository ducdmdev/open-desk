import { Button } from '@web/ui/button.tsx';
import { cn } from '@web/ui/cn.ts';
import { useCopy } from '@web/ui/use-copy.ts';
import { Check, Copy } from 'lucide-react';

export function CopyBlock({
  value,
  label,
  secret = false,
  testId,
}: {
  value: string;
  label: string;
  secret?: boolean;
  testId?: string;
}) {
  const { state, copy } = useCopy(value);
  const Icon = state === 'copied' ? Check : Copy;
  return (
    <div
      data-testid={testId}
      className={cn(
        'flex flex-wrap items-start gap-x-2 rounded-control bg-surface-sunken py-2 pr-2 pl-4',
        secret && 'outline-2 -outline-offset-2 outline-accent-line outline-solid',
      )}
    >
      <pre className="min-w-0 flex-1 py-1.75 font-mono text-sm leading-relaxed whitespace-pre-wrap wrap-anywhere">
        <code className="block">{value}</code>
      </pre>
      <Button
        variant="ghost"
        size="icon"
        aria-label={`Copy ${label}`}
        title={`Copy ${label}`}
        onClick={() => void copy()}
      >
        <Icon aria-hidden />
      </Button>
    </div>
  );
}
