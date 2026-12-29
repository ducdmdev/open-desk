import { UnsavedContext } from '@web/unsaved-work.ts';
import { leftQuestion } from '@web/upload-queue.ts';
import { useContext, useEffect } from 'react';

export const SIGN_OUT_QUESTION = 'What you typed is not sent. Leave?';

export function useSignOutAsks({ typed, unsaved, files }: { typed: boolean; unsaved: boolean; files: number }): void {
  const place = useContext(UnsavedContext);
  const warns = unsaved || files > 0;

  useEffect(() => {
    if (!typed && files === 0) return;
    const work = (typedElsewhere: boolean) => ({
      question: typed || typedElsewhere ? SIGN_OUT_QUESTION : leftQuestion(files),
      leave: () => undefined,
    });
    place.current = work;
    return () => {
      if (place.current === work) place.current = null;
    };
  }, [place, typed, files]);

  useEffect(() => {
    if (!warns) return;
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [warns]);
}
