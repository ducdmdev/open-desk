import type { ReactNode } from 'react';

export function Awaits({ children }: { children: ReactNode }) {
  return (
    <p className="flex flex-wrap items-center gap-x-3 font-semibold text-ink">
      <span aria-hidden className="size-2.75 shrink-0 animate-breathe rounded-full bg-accent-solid" />
      <span className="min-w-0">{children}</span>
    </p>
  );
}
