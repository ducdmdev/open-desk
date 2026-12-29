import { Code, withCitations } from '@web/components/cited-text.tsx';
import { type Block, blocksOf, clippedBlocks, type Inline, ledBy } from '@web/markdown-model.ts';
import { Button } from '@web/ui/button.tsx';
import { Fragment, type ReactNode, useId, useMemo, useState } from 'react';

type Render = (text: string) => ReactNode;

const asTyped: Render = (text) => text;

function numbered<T>(items: readonly T[]): [number, T][] {
  return items.map((item, at) => [at, item]);
}

function Inlines({ parts, render }: { parts: readonly Inline[]; render: Render }): ReactNode {
  return numbered(parts).map(([at, part]) => {
    switch (part.kind) {
      case 'text':
        return <Fragment key={at}>{render(part.text)}</Fragment>;
      case 'code':
        return <Code key={at} text={part.text} />;
      case 'bold':
        return (
          <b key={at}>
            <Inlines parts={part.parts} render={render} />
          </b>
        );
      case 'link':
        return (
          <a key={at} href={part.href} title={part.href} target="_blank" rel="noreferrer" className="desk-link">
            <Inlines parts={part.parts} render={asTyped} />
          </a>
        );
      default:
        return part satisfies never;
    }
  });
}

function List({ block, render }: { block: Extract<Block, { kind: 'list' }>; render: Render }) {
  const Tag = block.ordered ? 'ol' : 'ul';
  return (
    <Tag className="flex flex-col" {...(block.ordered ? { start: block.start } : {})}>
      {numbered(block.items).map(([at, item]) => (
        <li key={at} className="flex gap-2.75">
          {block.ordered ? (
            <span aria-hidden className="min-w-4.25 text-ink-quiet">
              {block.start + at}.
            </span>
          ) : (
            <span aria-hidden className="mt-2.5 size-1.5 shrink-0 rounded-full bg-line-control" />
          )}
          <div className="flex min-w-0 flex-1 flex-col gap-1">
            <Blocks blocks={item} render={render} />
          </div>
        </li>
      ))}
    </Tag>
  );
}

function One({ block, render }: { block: Block; render: Render }) {
  switch (block.kind) {
    case 'text':
      return (
        <p className="whitespace-pre-wrap wrap-anywhere">
          <Inlines parts={block.parts} render={render} />
        </p>
      );
    case 'heading':
      return (
        <p className="wrap-anywhere text-ink-strong">
          <b>
            <Inlines parts={block.parts} render={render} />
          </b>
        </p>
      );
    case 'code':
      return (
        <pre className="rounded-control bg-surface-sunken px-3.5 py-2.5 font-mono text-sm leading-6 whitespace-pre-wrap wrap-anywhere">
          <code>{block.text}</code>
        </pre>
      );
    case 'list':
      return <List block={block} render={render} />;
    default:
      return block satisfies never;
  }
}

function Blocks({ blocks, render }: { blocks: readonly Block[]; render: Render }) {
  return numbered(blocks).map(([at, block]) => <One key={at} block={block} render={render} />);
}

export function MarkedLine({ parts }: { parts: readonly Inline[] }) {
  return <Inlines parts={parts} render={asTyped} />;
}

export function ClampedBlocks({
  blocks,
  cited,
  testId,
}: {
  blocks: Block[];
  cited?: boolean | undefined;
  testId?: string | undefined;
}) {
  const id = useId();
  const [open, setOpen] = useState(false);
  const clipped = useMemo(() => clippedBlocks(blocks), [blocks]);
  return (
    <div className="flex min-w-0 flex-col items-start gap-1">
      <div id={id} className="flex w-full min-w-0 flex-col gap-2" data-testid={testId}>
        <Blocks blocks={open ? blocks : clipped.blocks} render={cited === true ? withCitations : asTyped} />
      </div>
      {clipped.cut ? (
        <Button variant="text" aria-expanded={open} aria-controls={id} onClick={() => setOpen(!open)}>
          {open ? 'Show less' : 'Show all'}
        </Button>
      ) : null}
    </div>
  );
}

export function ClampedMarkdown({
  text,
  lead,
  cited,
  testId,
}: {
  text: string;
  lead?: string | undefined;
  cited?: boolean | undefined;
  testId?: string | undefined;
}) {
  const blocks = useMemo(() => {
    const read = blocksOf(text);
    return lead === undefined ? read : ledBy(read, lead);
  }, [text, lead]);
  return <ClampedBlocks blocks={blocks} cited={cited} testId={testId} />;
}
