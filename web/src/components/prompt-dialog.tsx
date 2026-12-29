import { CopyBlock } from '@web/ui/copy-block.tsx';
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@web/ui/dialog.tsx';

export function PromptDialog({ text, onClose }: { text: string; onClose: () => void }) {
  return (
    <Dialog open onOpenChange={(next) => (next ? undefined : onClose())}>
      <DialogContent aria-describedby={undefined} data-testid="prompt-dialog">
        <DialogHeader>
          <DialogTitle>Prompt for your AI client</DialogTitle>
        </DialogHeader>
        <CopyBlock value={text} label="the prompt" />
      </DialogContent>
    </Dialog>
  );
}
