import type { OverviewProject, Ticket } from '@web/api.ts';
import { headlineText, onlyOn } from '@web/today-model.ts';

type TextPart = { at: number; text: string };

const WORD_BREAKS = /(?<=[_.\-/])/;

export const PATH_BREAKS = /(?<=\/)/;

export function breakableParts(text: string, after: RegExp = WORD_BREAKS): TextPart[] {
  let at = 0;
  return text.split(after).map((part) => {
    const found = { at, text: part };
    at += part.length;
    return found;
  });
}

type CardFacts = { headline: string; project: string | null; only: string | null; today: number };

type CardTicket = Pick<Ticket, 'key' | 'project' | 'title' | 'headline' | 'environments' | 'occurrences' | 'errorsDay'>;

export function cardFacts(ticket: CardTicket, environments: OverviewProject['environments']): CardFacts {
  return {
    headline: headlineText(ticket),
    project: ticket.key.startsWith(`${ticket.project.key}-`) ? null : ticket.project.name,
    only: onlyOn(ticket, environments ?? []),
    today: ticket.errorsDay?.now ?? 0,
  };
}
