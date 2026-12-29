import { breakableParts } from '@web/card-model.ts';
import { Fragment } from 'react';

export function BreakableText({ text, after }: { text: string; after?: RegExp }) {
  return breakableParts(text, after).map((part) => (
    <Fragment key={part.at}>
      {part.at === 0 ? null : <wbr />}
      {part.text}
    </Fragment>
  ));
}
