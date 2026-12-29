import { linesOf, WAYS, type Way } from '@web/source-lines-model.ts';
import { CopyBlock } from '@web/ui/copy-block.tsx';
import { DropdownMenuItem } from '@web/ui/dropdown-menu.tsx';
import { Word } from '@web/ui/word.tsx';
import { useState } from 'react';

export function SendWays({ address, token, testId }: { address: string; token: string; testId: string }) {
  const [way, setWay] = useState<Way>('curl');
  return (
    <div>
      <h3 className="font-semibold text-ink-strong">
        Send an error with{' '}
        <Word
          what="the language"
          items={WAYS.map((entry) => (
            <DropdownMenuItem key={entry.way} checked={entry.way === way} onSelect={() => setWay(entry.way)}>
              {entry.name}
            </DropdownMenuItem>
          ))}
        >
          {WAYS.find((entry) => entry.way === way)?.name ?? way}
        </Word>
      </h3>
      <div className="mt-1.75">
        <CopyBlock value={linesOf(way, address, token)} label="these lines" testId={testId} />
      </div>
      <p className="mt-1.75 text-ink-quiet">
        Only message is needed. Also: type, operation, service, version, environment, stacktrace.
      </p>
    </div>
  );
}
