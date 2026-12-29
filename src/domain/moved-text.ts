import { lessons } from '@desk/database/schemas/lessons.ts';
import { type JsonValue, ticketHistory } from '@desk/database/schemas/ticket-history.ts';
import { tickets } from '@desk/database/schemas/tickets.ts';
import { sameList, sanitizedGithubLabels } from '@desk/domain/github-labels.ts';
import { privaciesOfTickets } from '@desk/domain/privacy.ts';
import { SYSTEM_ACCESS } from '@desk/domain/project-access.ts';
import { cleanPullsOfTickets } from '@desk/domain/pull-text.ts';
import type { DbExecutor, DeskTx } from '@desk/domain/ticket-context.ts';
import { type ExternalProseDeps, sanitizeExternalProse } from '@desk/utilities/external-prose.ts';
import type { LogUtility } from '@desk/utilities/log.ts';
import { hidesLess, type PrivacyProfile, redactRules } from '@desk/utilities/redact.ts';
import { and, desc, eq, inArray, isNotNull } from 'drizzle-orm';

const TITLE_FIELDS = ['created', 'title'];

const QUIET_LOG: LogUtility = { info: () => undefined, warn: () => undefined, error: () => undefined };

export function isStricter(privacy: PrivacyProfile, than: PrivacyProfile): boolean {
  return hidesLess(than, privacy);
}

type Ticket = {
  id: string;
  source: typeof tickets.$inferSelect.source;
  title: string;
  githubLabels: string[];
  githubIssueNumber: number | null;
};

function cleanedTitle(prose: ExternalProseDeps, ticket: Ticket): string {
  const cleaned = sanitizeExternalProse(prose, 'issue_title', ticket.title);
  if (cleaned.status === 'ok') return cleaned.text;
  if (cleaned.code === 'sanitize_failed') throw new Error('a title could not be cleaned');
  return `Issue #${ticket.githubIssueNumber}`;
}

async function titledByPerson(tx: DeskTx, ticketIds: readonly string[]): Promise<Set<string>> {
  const latest = await tx
    .selectDistinctOn([ticketHistory.ticketId], { ticketId: ticketHistory.ticketId, kind: ticketHistory.actorKind })
    .from(ticketHistory)
    .where(and(inArray(ticketHistory.ticketId, [...ticketIds]), eq(ticketHistory.field, 'title')))
    .orderBy(ticketHistory.ticketId, desc(ticketHistory.createdAt), desc(ticketHistory.id));
  return new Set(latest.filter((row) => row.kind === 'user').map((row) => row.ticketId));
}

function isRecord(value: JsonValue): value is { [key: string]: JsonValue } {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function titleIn(value: JsonValue): string | null {
  if (typeof value === 'string') return value;
  return isRecord(value) && typeof value.title === 'string' ? value.title : null;
}

type TitleEntry = { field: string; from: JsonValue; to: JsonValue };

async function takenFromGithub(db: DbExecutor, ticketIds: readonly string[]): Promise<Map<string, Set<string>>> {
  const written = await db
    .select({ ticketId: ticketHistory.ticketId, to: ticketHistory.toValue })
    .from(ticketHistory)
    .where(
      and(
        inArray(ticketHistory.ticketId, [...ticketIds]),
        inArray(ticketHistory.field, TITLE_FIELDS),
        eq(ticketHistory.actorKind, 'github'),
      ),
    );
  const taken = new Map<string, Set<string>>();
  for (const row of written) {
    const title = titleIn(row.to ?? null);
    if (title !== null) taken.set(row.ticketId, (taken.get(row.ticketId) ?? new Set()).add(title));
  }
  return taken;
}

async function titlesUnderProfile<E extends TitleEntry>(
  db: DbExecutor,
  entries: E[],
  ticketOf: (entry: E) => string,
): Promise<E[]> {
  const titled = entries.filter((entry) => TITLE_FIELDS.includes(entry.field));
  if (titled.length === 0) return entries;
  const taken = await takenFromGithub(db, [...new Set(titled.map(ticketOf))]);
  if (taken.size === 0) return entries;
  const profiles = await privaciesOfTickets(db, SYSTEM_ACCESS, [...taken.keys()]);
  const shown = (ticketId: string, value: JsonValue): JsonValue => {
    const title = titleIn(value);
    if (title === null || taken.get(ticketId)?.has(title) !== true) return value;
    const rules = redactRules.forProfile(profiles.get(ticketId) ?? null);
    const masked = rules.redactText(rules.redactText(title));
    return isRecord(value) ? { ...value, title: masked } : masked;
  };
  return entries.map((entry) => {
    if (!TITLE_FIELDS.includes(entry.field)) return entry;
    const ticketId = ticketOf(entry);
    return { ...entry, from: shown(ticketId, entry.from), to: shown(ticketId, entry.to) };
  });
}

export function githubTitlesUnderProfile<E extends TitleEntry>(
  db: DbExecutor,
  ticketId: string,
  entries: E[],
): Promise<E[]> {
  return titlesUnderProfile(db, entries, () => ticketId);
}

export function githubTitlesOfTickets<E extends TitleEntry & { ticketId: string }>(
  db: DbExecutor,
  entries: E[],
): Promise<E[]> {
  return titlesUnderProfile(db, entries, (entry) => entry.ticketId);
}

async function cleanLessons(tx: DeskTx, ticketIds: readonly string[], privacy: PrivacyProfile): Promise<void> {
  const rules = redactRules.forProfile(privacy);
  const rows = await tx
    .select({ id: lessons.id, title: lessons.fixPrTitle })
    .from(lessons)
    .where(and(inArray(lessons.ticketId, [...ticketIds]), isNotNull(lessons.fixPrTitle)));
  for (const row of rows) {
    const title = row.title === null ? null : rules.keptTitle(row.title);
    if (title === row.title) continue;
    await tx.update(lessons).set({ fixPrTitle: title }).where(eq(lessons.id, row.id));
  }
}

export async function cleanGithubTextInTx(
  tx: DeskTx,
  input: { ticketIds: readonly string[]; privacy: PrivacyProfile },
): Promise<void> {
  if (input.ticketIds.length === 0) return;
  const prose = { redact: redactRules.forProfile(input.privacy), log: QUIET_LOG };
  const held = await tx
    .select({
      id: tickets.id,
      source: tickets.source,
      title: tickets.title,
      githubLabels: tickets.githubLabels,
      githubIssueNumber: tickets.githubIssueNumber,
    })
    .from(tickets)
    .where(inArray(tickets.id, [...input.ticketIds]));
  const people = await titledByPerson(tx, input.ticketIds);
  for (const ticket of held) {
    const mirrored = ticket.source === 'github' && !people.has(ticket.id);
    const title = mirrored ? cleanedTitle(prose, ticket) : ticket.title;
    const githubLabels = sanitizedGithubLabels(prose, ticket.githubLabels);
    if (title === ticket.title && sameList(githubLabels, ticket.githubLabels)) continue;
    await tx.update(tickets).set({ title, githubLabels }).where(eq(tickets.id, ticket.id));
  }
  await cleanLessons(tx, input.ticketIds, input.privacy);
  await cleanPullsOfTickets(tx, input.ticketIds, prose.redact);
}
