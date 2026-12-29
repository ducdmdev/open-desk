import type { ClosingTickets, TrackingRuleInput } from '@web/api.ts';
import { conflictRules } from '@web/release-tracking-model.ts';
import { useSession } from '@web/session.tsx';
import { useSessionBack } from '@web/use-session-back.ts';
import { useEffect, useRef, useState } from 'react';

const PREVIEW_AFTER_MS = 300;

export type Preview = { state: 'none' } | { state: 'unknown' } | { state: 'answered'; closing: ClosingTickets };

type Answer = { asked: string; closing: ClosingTickets | null };

export function useClosingPreview(rules: readonly TrackingRuleInput[] | null, revision: string): Preview {
  const { api } = useSession();
  const [returns, setReturns] = useState(0);
  const asked = rules === null ? null : JSON.stringify([returns, rules]);
  const latest = useRef(rules);
  latest.current = rules;
  const [answer, setAnswer] = useState<Answer | null>(null);

  useEffect(() => {
    const sent = latest.current;
    if (asked === null || sent === null) return;
    let wanted = true;
    const timer = window.setTimeout(async () => {
      const first = await api.previewReleaseTrackingRules({ revision, rules: sent });
      const moved = first.ok ? null : conflictRules(first.error);
      const result =
        moved === null ? first : await api.previewReleaseTrackingRules({ revision: moved.revision, rules: sent });
      if (wanted) setAnswer({ asked, closing: result.ok ? result.data : null });
    }, PREVIEW_AFTER_MS);
    return () => {
      wanted = false;
      window.clearTimeout(timer);
    };
  }, [api, asked, revision]);

  useSessionBack(() => {
    if (answer !== null && answer.closing === null) setReturns((current) => current + 1);
  });

  if (answer === null || answer.asked !== asked) return { state: 'none' };
  return answer.closing === null ? { state: 'unknown' } : { state: 'answered', closing: answer.closing };
}
