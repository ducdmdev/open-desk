import { useInstallation } from '@web/installation.ts';
import { DEFAULT_ACCENT, readableMark } from '@web/theme/accent.ts';
import { cn } from '@web/ui/cn.ts';
import type { CSSProperties } from 'react';

type MarkStyle = CSSProperties & { '--status-light': string; '--status-dark': string };

export function StatusDot({ color, className }: { color: string; className?: string | undefined }) {
  const mark = readableMark(color, useInstallation()?.accent ?? DEFAULT_ACCENT);
  const style: MarkStyle = { '--status-light': mark.light, '--status-dark': mark.dark };
  return (
    <span
      aria-hidden
      className={cn('status-dot inline-block size-2.5 shrink-0 rounded-full', className)}
      style={style}
    />
  );
}
