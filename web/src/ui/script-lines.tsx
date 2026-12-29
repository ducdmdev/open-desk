import { Button } from '@web/ui/button.tsx';
import { cn } from '@web/ui/cn.ts';
import { useCopy } from '@web/ui/use-copy.ts';
import { Check, ClipboardCopy } from 'lucide-react';
import { type ReactNode, type Ref, useRef } from 'react';

export function ScriptLines({
  text,
  file = false,
  secret = false,
  label,
  testId,
  ref,
}: {
  text: string;
  file?: boolean;
  secret?: boolean;
  label: string;
  testId?: string | undefined;
  ref?: Ref<HTMLFieldSetElement>;
}) {
  const lines = text.split('\n').map((line, at) => ({ at, line }));
  return (
    <fieldset
      ref={ref}
      aria-label={label}
      tabIndex={file ? 0 : undefined}
      data-testid={testId}
      className={cn(
        'm-0 min-w-0 rounded-control border-0 bg-surface-sunken px-5.5 py-4.25 max-tablet:px-4 max-tablet:py-3.5',
        file && 'overflow-x-auto',
        secret && 'outline-2 -outline-offset-2 outline-accent-line outline-solid',
      )}
    >
      <code className={cn('grid font-mono text-base leading-normal', file ? 'w-max' : 'gap-1')}>
        {lines.map(({ at, line }) => (
          <span
            key={at}
            className={file ? 'whitespace-pre' : 'block pl-[2ch] -indent-[2ch] whitespace-pre-wrap wrap-anywhere'}
          >
            {`${line}\n`}
          </span>
        ))}
      </code>
    </fieldset>
  );
}

export function CopyScript({
  text,
  file = false,
  secret = false,
  label,
  name,
  quiet = false,
  onCopy,
  testId,
  children,
}: {
  text: string;
  file?: boolean;
  secret?: boolean;
  label: string;
  name: string;
  quiet?: boolean;
  onCopy?: (worked: boolean) => void;
  testId?: string | undefined;
  children?: ReactNode;
}) {
  const box = useRef<HTMLFieldSetElement>(null);
  const { state, copy } = useCopy(text);
  const Icon = state === 'copied' ? Check : ClipboardCopy;
  const press = async () => {
    const worked = await copy();
    const code = box.current?.querySelector('code');
    if (!worked && code != null) window.getSelection()?.selectAllChildren(code);
    onCopy?.(worked);
  };
  return (
    <div>
      <ScriptLines ref={box} text={text} file={file} secret={secret} label={label} testId={testId} />
      <div className="mt-3.5 flex flex-wrap items-center gap-x-4.5 gap-y-2 max-tablet:mt-3">
        <Button
          type="button"
          variant={quiet ? 'outline' : 'default'}
          className="h-11 px-5.5 text-md max-tablet:w-full"
          onClick={() => void press()}
          data-testid={testId === undefined ? undefined : `copy-${testId}`}
        >
          <Icon aria-hidden />
          {state === 'copied' ? 'Copied' : name}
        </Button>
        {children === undefined ? null : <p className="min-w-0 text-ink-quiet">{children}</p>}
      </div>
    </div>
  );
}
