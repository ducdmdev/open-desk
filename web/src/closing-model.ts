import type { ClosingTickets } from '@web/api.ts';
import { namedTickets } from '@web/move-matching-model.ts';
import { count } from '@web/say.ts';

export const NAMED_IN_A_SENTENCE = 4;

export function closingQuestion(closing: ClosingTickets): string {
  const named = closing.count > NAMED_IN_A_SENTENCE ? count(closing.count, 'ticket') : namedTickets(closing);
  const them = closing.count === 1 ? 'it' : 'them';
  return `Saving closes ${named}. Nothing reopens ${them} by itself.`;
}
