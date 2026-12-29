import type { SourceKindView } from '@web/api.ts';
import { offeredKinds } from '@web/source-form-model.ts';
import { ChevronRight } from 'lucide-react';

export function SourceOffers({
  kinds,
  onChoose,
}: {
  kinds: readonly SourceKindView[];
  onChoose: (kind: SourceKindView) => void;
}) {
  return (
    <ul className="mt-2 grid max-w-180 gap-2.5" aria-label="What you have">
      {offeredKinds(kinds).map((kind) => (
        <li key={kind.kind}>
          <button
            type="button"
            className="grid w-full cursor-pointer grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 rounded-surface bg-surface-sunken py-4 pr-4.5 pl-5.5 text-left transition-colors hover:bg-surface-active max-tablet:pl-4.5"
            onClick={() => onChoose(kind)}
            data-testid={`offer-${kind.kind}`}
          >
            <span className="min-w-0">
              <span className="block text-lg font-bold text-ink-strong wrap-anywhere">{kind.offer ?? kind.label}</span>
              {kind.offerHint == null ? null : <span className="mt-px block text-ink-quiet">{kind.offerHint}</span>}
            </span>
            <ChevronRight className="size-5 shrink-0 text-ink-quiet" aria-hidden />
          </button>
        </li>
      ))}
    </ul>
  );
}
