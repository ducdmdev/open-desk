import type { TriageOutput } from '@desk/agent/output-schema.ts';
import { tickets } from '@desk/database/schemas/tickets.ts';
import { users } from '@desk/database/schemas/users.ts';
import { type PersonChange, personChangedLabels, personChanges } from '@desk/domain/person-changes.ts';
import type { DbExecutor } from '@desk/domain/ticket-context.ts';
import type { TicketFieldsPatch } from '@desk/domain/tickets.ts';
import type { ProfileRules } from '@desk/utilities/redact.ts';
import { eq, inArray } from 'drizzle-orm';

const FIELDS = [
  'title',
  'summary',
  'suspectedRootCause',
  'component',
  'severity',
  'reproduction',
  'expectedResult',
  'suggestedFix',
  'confidence',
] as const;

const TEXTS = [
  ['summary', 'Summary'],
  ['suspectedRootCause', 'Likely cause'],
  ['reproduction', 'Reproduction'],
  ['expectedResult', 'Expected result'],
] as const;

export type KeptComment = { severity: string | null; confidence: string | null; others: string[] };

export type Respected = { patch: TicketFieldsPatch; kept: KeptComment };

export type RespectInput = {
  ticketId: string;
  patch: TicketFieldsPatch;
  area: string | null;
  areaCandidates: readonly string[];
  output: TriageOutput;
  rules: ProfileRules;
};

function differs(current: string | null, suggested: string | null | undefined): boolean {
  return (current ?? '').trim() !== (suggested ?? '').trim();
}

type NameOf = (person: PersonChange) => string;

async function namesOf(tx: DbExecutor, changes: readonly PersonChange[]): Promise<NameOf> {
  const handles = [...new Set(changes.flatMap(({ by }) => by ?? []))];
  const rows =
    handles.length === 0
      ? []
      : await tx
          .select({ handle: users.handle, displayName: users.displayName })
          .from(users)
          .where(inArray(users.handle, handles));
  const names = new Map(rows.map((row) => [row.handle, row.displayName?.trim() || row.handle]));
  return ({ by }) => (by === null ? 'somebody' : (names.get(by) ?? by));
}

function stays(label: string, current: string | null, name: string): string {
  return current === null ? `${label} stays empty, cleared by ${name}` : `${label} stays ${current}, set by ${name}`;
}

function areaLine(current: readonly string[], name: string, area: string): string {
  const held =
    current.length === 0
      ? `No area label, as ${name} left it`
      : `Area label stays ${current.join(', ')}, set by ${name}`;
  return `${held}. The AI agent suggests ${area}.`;
}

export async function respectPeople(tx: DbExecutor, input: RespectInput): Promise<Respected> {
  const { output, rules } = input;
  const patch: TicketFieldsPatch = { ...input.patch };
  const kept: KeptComment = { severity: null, confidence: null, others: [] };
  const [row] = await tx.select().from(tickets).where(eq(tickets.id, input.ticketId)).limit(1);
  if (row === undefined) return { patch, kept };
  const people = await personChanges(tx, input.ticketId, FIELDS);
  const labelled = input.area === null ? null : await personChangedLabels(tx, input.ticketId, input.areaCandidates);
  const nameOf = await namesOf(tx, [...people.values(), ...(labelled === null ? [] : [labelled])]);
  const shown = (value: string | null): string | null => (value === null ? null : rules.redactText(value));

  const title = people.get('title');
  if (title !== undefined && differs(row.title, patch.title)) {
    kept.others.push(
      `${stays('Title', `"${rules.redactText(row.title)}"`, nameOf(title))}. The AI agent suggests "${patch.title}".`,
    );
  }
  const severity = people.get('severity');
  if (severity !== undefined && row.severity !== output.severity) {
    const reason = rules.redactText(output.severityReason);
    kept.severity = `${stays('Severity', row.severity, nameOf(severity))}. The AI agent suggests ${output.severity}: ${reason}`;
  }
  const confidence = people.get('confidence');
  if (confidence !== undefined && row.confidence !== output.confidence) {
    const reason = rules.redactText(output.confidenceReason);
    kept.confidence = `${stays('Confidence', row.confidence, nameOf(confidence))}. The AI agent suggests ${output.confidence}: ${reason}`;
  }
  for (const [field, label] of TEXTS) {
    const person = people.get(field);
    const suggested = patch[field];
    if (person === undefined || suggested == null || !differs(row[field], suggested)) continue;
    const name = nameOf(person);
    const held = row[field] === null ? stays(label, null, name) : `${label} stays as ${name} wrote it`;
    kept.others.push(`${held}. The AI agent suggests:`, suggested);
  }
  const component = people.get('component');
  if (component !== undefined && row.component !== null) {
    kept.others.push(`${stays('Component', shown(row.component), nameOf(component))}.`);
  }
  for (const field of people.keys()) patch[field] = undefined;
  if (people.has('suspectedRootCause')) patch.suggestedFix = undefined;

  const { area } = input;
  if (area === null) return { patch, kept };
  const areas = new Set(input.areaCandidates.map((candidate) => candidate.toLowerCase()));
  const current = row.labels.filter((label) => areas.has(label.toLowerCase()));
  if (labelled === null) {
    patch.labels = [...row.labels.filter((label) => !areas.has(label.toLowerCase())), area];
  } else if (current.join() !== area) {
    kept.others.push(areaLine(current, nameOf(labelled), area));
  }
  return { patch, kept };
}
