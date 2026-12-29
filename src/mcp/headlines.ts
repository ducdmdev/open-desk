import type { TicketDeps } from '@desk/domain/ticket-context.ts';
import { loadHeadlines, type NameForms } from '@desk/domain/ticket-names.ts';
import { titleWithoutIssueNumber } from '@desk/domain/tickets.ts';

type Named = { key: string; title: string };

export type Headlined = <T extends Named>(row: T) => T & { headline?: string };

export async function headlinedFor(
  deps: Pick<TicketDeps, 'db' | 'clock' | 'access'>,
  rows: readonly Named[],
  { visible, forms = 'as_pages' }: { visible: boolean; forms?: NameForms },
): Promise<Headlined> {
  const headlines = await loadHeadlines(
    deps,
    rows.map((row) => row.key),
    forms,
  );
  return (row) => {
    const found = headlines.get(row.key);
    const headline = found === undefined || visible ? found : titleWithoutIssueNumber(found);
    const added: { headline?: string } = headline === undefined || headline === row.title ? {} : { headline };
    return { ...row, ...added };
  };
}
