import { installationAccent, lastLook, loadInstallation, useInstallation } from '@web/installation.ts';
import { useApi } from '@web/session.tsx';
import { applyAccent } from '@web/theme/theme.ts';
import { type ReactNode, useEffect, useLayoutEffect, useState } from 'react';

const GRACE_MS = 300;

export function InstallationGate({ children }: { children: ReactNode }) {
  const api = useApi();
  const installation = useInstallation();
  const [open, setOpen] = useState(() => lastLook() !== null);

  useEffect(() => {
    const show = () => setOpen(true);
    const timer = window.setTimeout(show, GRACE_MS);
    void loadInstallation(api).finally(show);
    return () => window.clearTimeout(timer);
  }, [api]);

  useLayoutEffect(() => {
    applyAccent(installation?.accent ?? installationAccent());
  }, [installation]);

  return open ? children : null;
}
