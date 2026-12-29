import type { ScanView } from '@web/error-sources-model.ts';
import { Hint } from '@web/ui/hint.tsx';

export function ReadResult({ view }: { view: ScanView | null }) {
  if (view === null) return null;
  const hint = (
    <Hint tone={view.failed ? 'danger' : 'good'}>
      {view.lines.map((line) => (
        <span key={line} className="block">
          {line}
        </span>
      ))}
    </Hint>
  );
  return (
    <div className="mt-3" data-testid="error-source-test-result" data-failed={view.failed}>
      {view.failed ? hint : <output className="block">{hint}</output>}
    </div>
  );
}
