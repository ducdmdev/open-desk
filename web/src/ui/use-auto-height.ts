import { type Ref, useCallback, useLayoutEffect, useRef } from 'react';

export function useAutoHeight(ref: Ref<HTMLTextAreaElement> | undefined) {
  const own = useRef<HTMLTextAreaElement | null>(null);

  const attach = useCallback(
    (node: HTMLTextAreaElement | null) => {
      own.current = node;
      if (typeof ref === 'function') return ref(node);
      if (ref !== null && ref !== undefined) ref.current = node;
      return undefined;
    },
    [ref],
  );

  const grow = useCallback(() => {
    const node = own.current;
    const holder = node?.parentElement;
    if (node === null || holder === null || holder === undefined || node.scrollHeight === 0) return;
    const held = holder.style.minHeight;
    holder.style.minHeight = `${holder.offsetHeight}px`;
    node.style.height = 'auto';
    node.style.height = `${node.scrollHeight + node.offsetHeight - node.clientHeight}px`;
    holder.style.minHeight = held;
  }, []);

  useLayoutEffect(() => {
    grow();
  });

  useLayoutEffect(() => {
    const node = own.current;
    if (node === null) return undefined;
    let width = node.clientWidth;
    let frame = 0;
    const observer = new ResizeObserver(() => {
      if (node.clientWidth === width) return;
      width = node.clientWidth;
      frame = window.requestAnimationFrame(grow);
    });
    observer.observe(node);
    return () => {
      observer.disconnect();
      window.cancelAnimationFrame(frame);
    };
  }, [grow]);

  return { attach, grow };
}
