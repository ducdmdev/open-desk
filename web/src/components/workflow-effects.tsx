import { cn } from '@web/ui/cn.ts';
import { SAID } from '@web/ui/word.tsx';
import { useState } from 'react';

function numbered(lines: readonly string[]): { id: string; line: string }[] {
  const seen = new Map<string, number>();
  return lines.map((line) => {
    const times = (seen.get(line) ?? 0) + 1;
    seen.set(line, times);
    return { id: `${times} ${line}`, line };
  });
}

export function WorkflowEffects({
  lines,
  few,
  testId = 'workflow-effects',
}: {
  lines: readonly string[];
  few: number;
  testId?: string;
}) {
  const [all, setAll] = useState(false);
  const listed = numbered(lines);
  const shown = all ? listed : listed.slice(0, few);
  return (
    <span className="block" data-testid={testId}>
      {shown.map(({ id, line }) => (
        <span key={id} className="mt-1 block first:mt-0">
          {line}
        </span>
      ))}
      {listed.length > shown.length ? (
        <button type="button" data-word className={cn(SAID, 'mt-1 block')} onClick={() => setAll(true)}>
          {listed.length - shown.length} more
        </button>
      ) : null}
    </span>
  );
}
