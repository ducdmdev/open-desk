import { BackToToday, DeadEnd } from '@web/components/dead-end.tsx';
import { Panel } from '@web/components/panel.tsx';
import { SettingsIndex } from '@web/components/settings-index.tsx';
import { UnsavedGuard } from '@web/components/unsaved-guard.tsx';
import { askAdmins } from '@web/say.ts';
import { useSession } from '@web/session.tsx';
import { canAdminister } from '@web/settings-model.ts';
import { settingsProjectOf } from '@web/settings-pages-model.ts';
import { SettingsProjectContext } from '@web/settings-project.ts';
import { useShell } from '@web/shell.ts';
import { useResource } from '@web/use-resource.ts';
import { useEffect, useState } from 'react';
import { Outlet, useLocation } from 'react-router';

function ForAdmins() {
  const { api } = useSession();
  const { todayPath } = useShell();
  const { resource } = useResource(() => api.setup(), 'settings-admins');
  const names = resource.state === 'ready' ? resource.data.admins : [];
  return (
    <DeadEnd title="Settings are for admins" say="Settings are for admins." testId="settings-forbidden">
      {names.length === 0 ? null : `${askAdmins(names)} `}
      <BackToToday to={todayPath} />
    </DeadEnd>
  );
}

function useLastProjectPage(): string | null {
  const { pathname } = useLocation();
  const { projects } = useShell();
  const addressed = settingsProjectOf(pathname)?.key;
  const known = projects?.find((project) => project.key === addressed)?.key;
  const [last, setLast] = useState<string | null>(known ?? null);
  useEffect(() => {
    if (known !== undefined) setLast(known);
  }, [known]);
  return last;
}

export function SettingsLayout() {
  const { me } = useSession();
  const project = useLastProjectPage();
  if (!canAdminister(me)) return <ForAdmins />;
  return (
    <SettingsProjectContext.Provider value={project}>
      <UnsavedGuard queryViews>
        <Panel foot={<SettingsIndex />} />
        <Outlet />
      </UnsavedGuard>
    </SettingsProjectContext.Provider>
  );
}
