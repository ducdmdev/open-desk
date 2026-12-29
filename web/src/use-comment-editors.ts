import {
  type CommentEditOutcome,
  type CommentEditors,
  createCommentEditors,
  type HeldEdits,
} from '@web/comment-model.ts';
import { useEffect, useRef, useState } from 'react';

type Wiring = {
  save: (commentId: string, body: string) => Promise<CommentEditOutcome>;
  send: (body: string) => Promise<CommentEditOutcome>;
  overtaken: (commentId: string) => string | null;
  held: HeldEdits;
};

export function useCommentEditors(wiring: Wiring): CommentEditors {
  const latest = useRef(wiring);
  latest.current = wiring;
  const [editors] = useState(() =>
    createCommentEditors({
      save: (commentId, body) => latest.current.save(commentId, body),
      send: (body) => latest.current.send(body),
      overtaken: (commentId) => latest.current.overtaken(commentId),
      held: {
        read: (commentId) => latest.current.held.read(commentId),
        write: (commentId, edit) => latest.current.held.write(commentId, edit),
      },
    }),
  );
  useEffect(() => {
    editors.present(true);
    return () => editors.present(false);
  }, [editors]);
  return editors;
}
