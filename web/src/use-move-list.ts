import type { MovePreview } from '@web/api.ts';
import { useSession } from '@web/session.tsx';
import { useCallback, useEffect, useRef, useState } from 'react';

export type MoveList = {
  shown: MovePreview | null;
  failed: boolean;
  show: (includeFinished: boolean) => Promise<void>;
  replace: (preview: MovePreview) => void;
  reload: () => Promise<void>;
};

export function useMoveList(projectKey: string, revision: number): MoveList {
  const { api } = useSession();
  const [shown, setShown] = useState<MovePreview | null>(null);
  const [failed, setFailed] = useState(false);
  const turn = useRef(0);
  const chosen = useRef<{ project: string; includeFinished: boolean } | null>(null);

  const load = useCallback(
    async (includeFinished: boolean | null): Promise<void> => {
      turn.current += 1;
      const mine = turn.current;
      const held = chosen.current?.project === projectKey ? chosen.current.includeFinished : null;
      const asked = includeFinished ?? held;
      const result = await api.movePreview(projectKey, asked ?? false);
      if (mine !== turn.current) return;
      if (!result.ok) {
        setFailed(true);
        return;
      }
      const { count, finished } = result.data;
      if (asked === null && count === 0 && finished.count > 0) return load(true);
      chosen.current = { project: projectKey, includeFinished: result.data.includeFinished };
      const unnamed = count === 0 && finished.count > 0;
      const whole = unnamed ? await api.movePreview(projectKey, true) : null;
      if (mine !== turn.current) return;
      setFailed(false);
      setShown(whole?.ok === true ? { ...result.data, from: whole.data.from } : result.data);
    },
    [api, projectKey],
  );

  useEffect(() => {
    if (revision > 0) void load(null);
  }, [load, revision]);

  const show = useCallback((includeFinished: boolean) => load(includeFinished), [load]);
  const reload = useCallback(() => load(null), [load]);
  return { shown, failed, show, replace: setShown, reload };
}
