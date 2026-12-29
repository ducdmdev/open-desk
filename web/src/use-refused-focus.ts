import { useEffect, useRef } from 'react';

export function useRefusedFocus<T extends HTMLElement>(refusal: unknown) {
  const ref = useRef<T>(null);
  useEffect(() => {
    if (refusal === null || refusal === undefined) return;
    ref.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus();
  }, [refusal]);
  return ref;
}
