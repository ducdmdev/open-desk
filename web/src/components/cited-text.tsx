import { rootCauseSegments } from '@web/board-model.ts';
import { PATH_BREAKS } from '@web/card-model.ts';
import { BreakableText } from '@web/components/breakable-text.tsx';
import type { ReactNode } from 'react';

export function Code({ text }: { text: string }) {
  return (
    <code className="rounded-check bg-surface-sunken px-1 py-0.5 font-mono text-sm">
      <BreakableText text={text} after={PATH_BREAKS} />
    </code>
  );
}

export function withCitations(text: string): ReactNode {
  let offset = 0;
  return rootCauseSegments(text).map((segment) => {
    const at = offset;
    offset += segment.value.length;
    return segment.kind === 'code' ? <Code key={at} text={segment.value} /> : <span key={at}>{segment.value}</span>;
  });
}
