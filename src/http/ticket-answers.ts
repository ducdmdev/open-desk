import type { Principal } from '@desk/domain/auth.ts';
import { githubDetailsVisible, presentTicket } from '@desk/domain/github-visibility.ts';
import { privacyOfTicket } from '@desk/domain/privacy.ts';
import { withPulls } from '@desk/domain/pull-changes.ts';
import { withPlaces } from '@desk/domain/sighting-places.ts';
import type { TicketDeps } from '@desk/domain/ticket-context.ts';
import { loadRowFacts } from '@desk/domain/ticket-rows.ts';
import { getTicketView, type HistoryView, type TicketView } from '@desk/domain/tickets.ts';

export async function historyAsShown(deps: TicketDeps, key: string, history: HistoryView[], visible: boolean) {
  const placed = await withPlaces(deps, key, history);
  if (!visible) return placed;
  const privacy = await privacyOfTicket(deps.db, deps.access, { key });
  return withPulls(deps, placed, () => privacy);
}

export async function answeredTicket(deps: TicketDeps, ticket: TicketView, visible: boolean, readerId: string) {
  const facts = await loadRowFacts(deps, [ticket], readerId);
  return presentTicket({ ...ticket, ...facts.get(ticket.id) }, visible);
}

export async function answeredTicketOf(deps: TicketDeps, principal: Principal, key: string) {
  const ticket = await getTicketView(deps, key);
  if (ticket === null) return null;
  return answeredTicket(deps, ticket, await githubDetailsVisible(deps, principal), principal.userId);
}
