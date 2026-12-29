import type { TicketSeverity, TicketType } from '@desk/database/schemas/tickets.ts';
import { sectionValue, templateFor } from '@desk/domain/ticket-templates.ts';
import type { TicketView } from '@desk/domain/tickets.ts';

export type RenderableTicket = Pick<
  TicketView,
  | 'key'
  | 'title'
  | 'summary'
  | 'environments'
  | 'evidence'
  | 'suspectedRootCause'
  | 'component'
  | 'severity'
  | 'reproduction'
  | 'suggestedFix'
  | 'expectedResult'
  | 'confidence'
  | 'triageModel'
> & { type?: TicketType | null | undefined; acceptanceCriteria?: string | null | undefined };

export type TicketOccurrence = {
  errorSource: string;
  environment: string;
  firstSeen: string;
  lastSeen: string;
  count: number;
};

export type RenderExtras = {
  occurrences?: readonly TicketOccurrence[];
  fingerprintHash?: string | null;
  tokens?: number | null;
  traceLink?: (traceId: string) => string;
  analysisGap?: string | null;
};

const SEVERITY_MEANING: Record<TicketSeverity, string> = {
  S1: 'data loss or outage',
  S2: 'feature broken for all users',
  S3: 'degraded or intermittent',
  S4: 'cosmetic or noise',
};

const NOT_SET = '_Not set._';

function textOr(value: string | null, fallback: string): string {
  return value === null || value.trim() === '' ? fallback : value.trim();
}

function cell(value: string): string {
  return value.replace(/\r?\n/g, ' ').replace(/\|/g, '\\|');
}

function fenceFor(content: string): string {
  const longest = Math.max(0, ...[...content.matchAll(/`+/g)].map((match) => match[0].length));
  return '`'.repeat(Math.max(3, longest + 1));
}

function code(value: string): string {
  return `\`${value.replace(/`/g, "'")}\``;
}

function occurrenceSection(ticket: RenderableTicket, occurrences: readonly TicketOccurrence[]): string {
  if (occurrences.length > 0) {
    const rows = occurrences.map(
      (row) =>
        `| ${cell(row.errorSource)} | ${cell(row.environment)} | ${cell(row.firstSeen)} | ${cell(row.lastSeen)} | ${row.count} |`,
    );
    return [
      '| ErrorSource | Environment | First seen | Last seen | Count |',
      '| --- | --- | --- | --- | --- |',
      ...rows,
    ].join('\n');
  }
  const environments = ticket.environments.length === 0 ? 'none recorded' : ticket.environments.join(', ');
  return `Environments: ${environments}\n\n_No occurrence data._`;
}

function evidenceSection(ticket: RenderableTicket, traceLink: ((traceId: string) => string) | null): string {
  const { evidence } = ticket;
  if (evidence === null) return '_No evidence recorded._';
  const parts: string[] = [];
  const facts = [
    evidence.errorCode === null ? null : `- Error code: ${code(evidence.errorCode)}`,
    evidence.exceptionType === null ? null : `- Exception type: ${code(evidence.exceptionType)}`,
  ].filter((line) => line !== null);
  if (facts.length > 0) parts.push(facts.join('\n'));
  if (evidence.excerpt.trim() !== '') {
    const fence = fenceFor(evidence.excerpt);
    parts.push(`${fence}text\n${evidence.excerpt}\n${fence}`);
  }
  if (evidence.traceIds.length > 0) {
    const lines = evidence.traceIds.map((traceId) =>
      traceLink === null ? `- ${code(traceId)}` : `- [${traceId}](${traceLink(traceId)})`,
    );
    parts.push(`Trace ids:\n\n${lines.join('\n')}`);
  }
  return parts.length === 0 ? '_No evidence recorded._' : parts.join('\n\n');
}

function footer(ticket: RenderableTicket, extras: RenderExtras): string {
  const fingerprint = extras.fingerprintHash == null ? 'n/a' : code(extras.fingerprintHash);
  const model = ticket.triageModel ?? 'n/a';
  const tokens = extras.tokens == null ? 'n/a' : String(extras.tokens);
  return [`fingerprint: ${fingerprint}`, `model: ${model}`, `tokens: ${tokens}`, ticket.key].join(' · ');
}

function componentSection(ticket: RenderableTicket): [string, string][] {
  const component = ticket.component?.trim() ?? '';
  return component === '' ? [] : [['Affected component', component]];
}

function typedMarkdown(ticket: RenderableTicket, type: TicketType): string {
  const template = templateFor(type);
  const sections = template.sections.map((section): [string, string] => {
    const value = sectionValue(ticket, section.field);
    const text = value === null || typeof value === 'string' ? textOr(value, NOT_SET) : value.join(', ');
    return [section.label, text];
  });
  const body = sections.map(([heading, content]) => `## ${heading}\n\n${content}`).join('\n\n');
  const title = ticket.title.replace(/\r?\n/g, ' ');
  return `# [${ticket.key}] ${title}\n\nType: ${template.label}\n\n${body}\n\n---\n\n${ticket.key}\n`;
}

export function renderTicketMarkdown(ticket: RenderableTicket, extras: RenderExtras): string {
  if (ticket.type != null) return typedMarkdown(ticket, ticket.type);
  const severity = ticket.severity === null ? NOT_SET : `${ticket.severity}: ${SEVERITY_MEANING[ticket.severity]}.`;
  const missing = extras.analysisGap == null ? NOT_SET : `_No analysis: ${extras.analysisGap}_`;
  const sections: [string, string][] = [
    ['Summary', textOr(ticket.summary, missing)],
    ['Environments & occurrence', occurrenceSection(ticket, extras.occurrences ?? [])],
    ['Evidence', evidenceSection(ticket, extras.traceLink ?? null)],
    ['Suspected root cause', textOr(ticket.suspectedRootCause, missing)],
    ...componentSection(ticket),
    ['Severity', severity],
    ['Reproduction hypothesis', textOr(ticket.reproduction, 'not derivable from evidence')],
    ['Expected result', textOr(ticket.expectedResult, missing)],
    ...(ticket.suggestedFix === null ? [] : [['Suggested fix', ticket.suggestedFix] satisfies [string, string]]),
    ['Confidence', ticket.confidence ?? NOT_SET],
  ];
  const body = sections.map(([heading, content]) => `## ${heading}\n\n${content}`).join('\n\n');
  return `# [${ticket.key}] ${ticket.title.replace(/\r?\n/g, ' ')}\n\n${body}\n\n---\n\n${footer(ticket, extras)}\n`;
}
