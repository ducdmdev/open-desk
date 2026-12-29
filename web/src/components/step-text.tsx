import type { Ticket } from '@web/api.ts';
import { safeExternalUrl } from '@web/board-model.ts';

export function StepText({ text, pull }: { text: string; pull: Ticket['pullRequest'] }) {
  const url = pull == null ? null : safeExternalUrl(pull.url);
  const mark = pull == null ? null : `#${pull.number}`;
  const at = mark === null ? -1 : text.indexOf(mark);
  if (url === null || mark === null || at === -1) return text;
  return (
    <>
      {text.slice(0, at)}
      <a href={url} target="_blank" rel="noreferrer" className="underline decoration-1 underline-offset-3">
        {mark}
      </a>
      {text.slice(at + mark.length)}
    </>
  );
}
