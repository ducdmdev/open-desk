import {
  type ApiClient,
  type ApiResult,
  type BodySearchCoverage,
  type ChoicesQuery,
  MAX_BOARD_TICKETS,
  type Ticket,
} from '@web/api.ts';

export type Found = {
  tickets: Ticket[];
  total: number;
  coverage: BodySearchCoverage | null;
  statusTotals: Readonly<Record<string, number>> | null;
};

type BoardWords = { words: string; project: string | null; bodies: boolean };

export async function searchBoard(
  api: Pick<ApiClient, 'searchBoard'>,
  query: ChoicesQuery,
  current: () => boolean = () => true,
): Promise<ApiResult<Found>> {
  const tickets: Ticket[] = [];
  let total = 0;
  let coverage: BodySearchCoverage | null = null;
  let statusTotals: Found['statusTotals'] = null;
  do {
    const page = await api.searchBoard({ ...query, offset: tickets.length });
    if (!page.ok) return page;
    tickets.push(...page.data.tickets);
    total = page.data.total;
    statusTotals = page.data.statusTotals ?? statusTotals;
    if (coverage === null || coverage === 'complete') coverage = page.data.githubBodySearch ?? coverage;
    if (page.data.tickets.length === 0) break;
  } while (tickets.length < Math.min(total, MAX_BOARD_TICKETS) && current());
  return { ok: true, data: { tickets, total, coverage, statusTotals } };
}

export function searchBoardWords(
  api: Pick<ApiClient, 'searchBoard'>,
  { words, project, bodies }: BoardWords,
  current: () => boolean = () => true,
): Promise<ApiResult<Found>> {
  const query = {
    text: words,
    project,
    source: null,
    assignee: null,
    createdBy: null,
    label: null,
    severity: null,
    priority: null,
    environment: null,
    muted: false,
    ...(bodies ? {} : { bodies }),
  };
  return searchBoard(api, query, current);
}
