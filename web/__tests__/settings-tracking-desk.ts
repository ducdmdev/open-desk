import { TICKET_SOURCES, TICKET_TYPES, type TicketSource, type TicketType, type TrackingRule } from '@web/api.ts';
import { z } from 'zod';

export type Waiting = {
  key: string;
  labels?: string[];
  source?: TicketSource;
  type?: TicketType | null;
  repo?: string;
};

export type TrackingState = {
  rules: TrackingRule[];
  revision: number;
  waiting: Waiting[];
  stuck: string[];
  savedBy: string;
  held: Promise<void> | null;
};

export function trackingRule(position: number, fields: Partial<TrackingRule> = {}): TrackingRule {
  return {
    position,
    outcome: 'untracked',
    labels: [],
    sources: [],
    types: [],
    repos: [],
    note: null,
    summary: 'a rule',
    ...fields,
  };
}

export function trackingState(fields: Partial<TrackingState> = {}): TrackingState {
  return { rules: [], revision: 1, waiting: [], stuck: [], savedBy: 'Farah Haddad', held: null, ...fields };
}

const Sent = z.strictObject({
  revision: z.string(),
  rules: z.array(
    z.strictObject({
      outcome: z.enum(['tracked', 'untracked']),
      labels: z.array(z.string()),
      sources: z.array(z.enum(TICKET_SOURCES)),
      types: z.array(z.enum(TICKET_TYPES)),
      repos: z.array(z.string()),
      note: z.string().nullable(),
    }),
  ),
  closeTickets: z.boolean().nullish(),
  preview: z.boolean().nullish(),
});

type SentRule = z.infer<typeof Sent>['rules'][number];

function fits(rule: SentRule, ticket: Waiting): boolean {
  const { labels = [], source = 'desk', type = null, repo = '' } = ticket;
  return (
    (rule.labels.length === 0 || rule.labels.some((label) => labels.includes(label))) &&
    (rule.sources.length === 0 || rule.sources.includes(source)) &&
    (rule.types.length === 0 || (type !== null && rule.types.includes(type))) &&
    (rule.repos.length === 0 || rule.repos.includes(repo))
  );
}

function closing(rules: readonly SentRule[], waiting: readonly Waiting[]): string[] {
  return waiting
    .filter((ticket) => rules.find((rule) => fits(rule, ticket))?.outcome === 'untracked')
    .map((ticket) => ticket.key)
    .sort((left, right) => left.localeCompare(right, 'en', { numeric: true }));
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

function answer(state: TrackingState) {
  return { rules: state.rules, revision: `rules-${state.revision}` };
}

export async function trackingAnswer(state: TrackingState, method: string, body: unknown): Promise<Response> {
  if (method === 'GET') return json(answer(state));
  await state.held;
  const { revision, rules, closeTickets, preview } = Sent.parse(body);
  if (revision !== `rules-${state.revision}`) {
    const saved = { changedBy: state.savedBy, changedAt: '2026-11-25T08:00:00.000Z' };
    return json({ error: 'rules_changed', ...answer(state), ...saved }, 409);
  }
  const keys = closing(rules, state.waiting);
  const found = { count: keys.length, tickets: keys.slice(0, 10) };
  if (preview === true) return json(found);
  if (closeTickets !== true && keys.length > 0) return json({ error: 'closes_tickets', ...found }, 409);
  const next = rules.map((rule, index) => trackingRule(index + 1, rule));
  if (JSON.stringify(next) !== JSON.stringify(state.rules)) state.revision += 1;
  state.rules = next;
  const closed = closeTickets === true ? keys.filter((key) => !state.stuck.includes(key)) : [];
  const failed = closeTickets === true ? keys.filter((key) => state.stuck.includes(key)) : [];
  state.waiting = state.waiting.filter((ticket) => !closed.includes(ticket.key));
  return json({ ...answer(state), closed: closed.map((key) => ({ key, from: 'fix-merged' })).reverse(), failed });
}
