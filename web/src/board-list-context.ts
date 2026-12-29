import type { BoardList } from '@web/board-list.ts';
import { createContext, useContext } from 'react';

export const BoardListContext = createContext<BoardList | null>(null);

export function useBoardList(): BoardList {
  const list = useContext(BoardListContext);
  if (list === null) throw new Error('useBoardList outside BoardListContext');
  return list;
}
