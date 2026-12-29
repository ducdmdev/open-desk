import { useShell } from '@web/shell.ts';
import { findKeysLabel, SHORTCUTS, type Shortcut } from '@web/shortcuts-model.ts';
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@web/ui/dialog.tsx';
import { Kbd } from '@web/ui/kbd.tsx';
import { Tick } from '@web/ui/tick.tsx';
import { setShortcutsEnabled, useShortcutsEnabled } from '@web/use-shortcuts.ts';

function Keys({ shortcut }: { shortcut: Shortcut }) {
  const single = shortcut.keys.map((key) => <Kbd key={key}>{key}</Kbd>);
  if (shortcut.action !== 'find') return single;
  return (
    <>
      <Kbd>{findKeysLabel(navigator.userAgent)}</Kbd>
      <span className="px-0.5 text-xs text-ink-quiet">or</span>
      {single}
    </>
  );
}

export function ShortcutList({ onClose }: { onClose: () => void }) {
  const enabled = useShortcutsEnabled();
  const { projects } = useShell();
  const alone = projects !== null && projects.length < 2;
  const offered = SHORTCUTS.filter((shortcut) => !(alone && shortcut.action === 'switch-project'));
  return (
    <Dialog open onOpenChange={(next) => (next ? undefined : onClose())}>
      <DialogContent data-testid="shortcut-list" className="max-w-md" aria-describedby={undefined}>
        <DialogHeader>
          <DialogTitle>Keyboard shortcuts</DialogTitle>
        </DialogHeader>
        <Tick checked={enabled} onChange={setShortcutsEnabled} hint="Switch them off for dictation or screen readers.">
          Use single keys
        </Tick>
        <dl className="flex flex-col">
          {offered.map((shortcut) => (
            <div
              key={shortcut.action}
              className="grid min-h-9 grid-cols-[7.5rem_minmax(0,1fr)] items-center gap-3.5 border-t border-line"
            >
              <dt className="flex items-center gap-1">
                <Keys shortcut={shortcut} />
              </dt>
              <dd>{shortcut.label}</dd>
            </div>
          ))}
        </dl>
      </DialogContent>
    </Dialog>
  );
}
