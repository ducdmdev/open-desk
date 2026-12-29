import { type ApiClient, type ApiResult, type BoardData, loadBoard } from '@web/api.ts';

export type BoardList = {
  load: (project: string | null) => Promise<ApiResult<BoardData>>;
  peek: (project: string | null) => BoardData | null;
  expire: () => void;
};

type Read = { generation: number; at: number | null; result: Promise<ApiResult<BoardData>>; data: BoardData | null };

export function createBoardList(api: ApiClient, clock: () => number, freshMs: number): BoardList {
  const reads = new Map<string, Read>();
  let generation = 0;
  const expire = () => {
    generation += 1;
  };
  api.onWrite(expire);

  const fresh = (read: Read) => read.generation === generation && (read.at === null || clock() - read.at < freshMs);

  const load = (project: string | null): Promise<ApiResult<BoardData>> => {
    const key = project ?? '';
    const known = reads.get(key);
    if (known !== undefined && fresh(known)) return known.result;
    const read: Read = { generation, at: null, result: loadBoard(api, project), data: known?.data ?? null };
    reads.set(key, read);
    void read.result.then((result) => {
      read.at = clock();
      if (result.ok) read.data = result.data;
      else if (reads.get(key) === read) reads.delete(key);
    });
    return read.result;
  };

  const peek = (project: string | null) => reads.get(project ?? '')?.data ?? null;

  return { load, peek, expire };
}
