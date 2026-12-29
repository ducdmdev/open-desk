import { ago, exact } from '@web/say.ts';

export function When({ at, now, className }: { at: string; now: string; className?: string }) {
  return (
    <time dateTime={at} title={exact(at, now)} className={className}>
      {ago(at, now)}
    </time>
  );
}
