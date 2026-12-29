import { useInstallation } from '@web/installation.ts';
import { useEffect } from 'react';

function pageTitle(parts: readonly (string | null | undefined)[]): string {
  return parts.filter(Boolean).join(' · ');
}

export function usePageTitle(...parts: readonly (string | null)[]): void {
  const installation = useInstallation();
  const title = parts.length === 0 ? null : pageTitle([...parts, installation?.name]);
  useEffect(() => {
    if (title !== null) document.title = title;
  }, [title]);
}
