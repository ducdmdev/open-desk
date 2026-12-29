import type { TriageFactEvent, TriageFacts, TriageProject } from '@desk/agent/prompt.ts';
import type { DeskDb } from '@desk/database/schema.ts';
import { errorEvents } from '@desk/database/schemas/error-events.ts';
import { fingerprints } from '@desk/database/schemas/fingerprints.ts';
import { tickets } from '@desk/database/schemas/tickets.ts';
import { knownServices } from '@desk/domain/error-sources.ts';
import { relevantLessons } from '@desk/domain/lessons.ts';
import { privacyOfTicket } from '@desk/domain/privacy.ts';
import { productArea } from '@desk/domain/product-area.ts';
import { SYSTEM_ACCESS } from '@desk/domain/project-access.ts';
import { loadProjectRecords } from '@desk/domain/projects.ts';
import { type AllowlistField, allowErrorCode, allowValue, allowValues } from '@desk/utilities/allowlist-formats.ts';
import type { DateUtility } from '@desk/utilities/date.ts';
import type { ProfileRules, RedactUtility } from '@desk/utilities/redact.ts';
import { maskModelSecrets } from '@desk/utilities/secret-mask.ts';
import { storableText } from '@desk/utilities/storable-text.ts';
import { and, desc, eq, isNull } from 'drizzle-orm';

const RECENT_EVENTS = 5;
const MAX_FRAMES = 5;

function allowedFrames(
  frames: readonly { file: string; line: number | null; foreign?: true }[],
): TriageFactEvent['frames'] {
  const kept: TriageFactEvent['frames'] = [];
  for (const frame of frames) {
    const path = frame.foreign === true ? null : allowValue('repoPath', frame.file);
    if (path === null) continue;
    const line = frame.line !== null && Number.isInteger(frame.line) && frame.line > 0 ? frame.line : null;
    kept.push({ path, line });
    if (kept.length >= MAX_FRAMES) break;
  }
  return kept;
}

function messageFact(rules: ProfileRules, message: string): Pick<TriageFactEvent, 'message'> {
  const sent = rules.modelMessage(message);
  return sent === null || sent === '' ? {} : { message: sent };
}

function noteFact(rules: ProfileRules, note: string | null): string | null {
  return note === null ? null : rules.modelNote(note);
}

function namesOf(rules: ProfileRules) {
  const stored = (value: string | null | undefined): string | null =>
    value === null || value === undefined || value === '' ? null : maskModelSecrets(rules.redactText(value));
  const one = (field: AllowlistField, value: string | null | undefined): string | null =>
    rules.namesAsStored ? stored(value) : allowValue(field, value);
  return {
    one,
    errorCode: (service: string | null, value: string | null | undefined): string | null =>
      rules.namesAsStored ? stored(value) : allowErrorCode(service, value),
    all: (field: AllowlistField, values: readonly string[]): string[] =>
      rules.namesAsStored ? values.flatMap((value) => stored(value) ?? []) : allowValues(field, values),
  };
}

function projectText(rules: ProfileRules, value: string): string {
  return maskModelSecrets(rules.redactText(storableText(value, rules.isClean)));
}

export async function loadTriageProject(
  deps: { db: DeskDb; redact: RedactUtility },
  ticket: { id: string; projectId: string },
): Promise<TriageProject> {
  const rules = deps.redact.forProfile(await privacyOfTicket(deps.db, SYSTEM_ACCESS, { id: ticket.id }));
  const project = (await loadProjectRecords(deps.db, SYSTEM_ACCESS)).find((record) => record.id === ticket.projectId);
  if (project === undefined) throw new Error(`no live project ${ticket.projectId}`);
  return {
    name: projectText(rules, project.name),
    description: project.description === null ? null : projectText(rules, project.description),
    areaLabels: allowValues('label', project.areaLabels),
    rules: rules.modelRules,
  };
}

export async function loadTriageFacts(
  deps: { db: DeskDb; clock: DateUtility; redact: RedactUtility },
  input: { ticketId: string; trigger: TriageFacts['trigger'] },
): Promise<TriageFacts | null> {
  const { db, clock } = deps;
  const iso = (value: Date): string => clock.fromDate(value).toString();
  const [ticket] = await db
    .select({
      key: tickets.key,
      projectId: tickets.projectId,
      fingerprintId: tickets.fingerprintId,
      evidence: tickets.evidence,
    })
    .from(tickets)
    .where(and(eq(tickets.id, input.ticketId), isNull(tickets.deletedAt)))
    .limit(1);
  if (ticket === undefined) return null;
  const rules = deps.redact.forProfile(await privacyOfTicket(db, SYSTEM_ACCESS, { id: input.ticketId }));
  const names = namesOf(rules);
  const services = await knownServices(db, SYSTEM_ACCESS);
  const service = (value: string | null): string | null => {
    const allowed = names.one('service', value);
    return allowed === null || rules.namesAsStored || services.has(allowed) ? allowed : null;
  };
  const fingerprintId = ticket.fingerprintId;
  const [fingerprint] =
    fingerprintId === null
      ? []
      : await db.select().from(fingerprints).where(eq(fingerprints.id, fingerprintId)).limit(1);
  const events =
    fingerprintId === null
      ? []
      : await db
          .select()
          .from(errorEvents)
          .where(and(eq(errorEvents.fingerprintId, fingerprintId), isNull(errorEvents.deletedAt)))
          .orderBy(desc(errorEvents.occurredAt))
          .limit(RECENT_EVENTS);
  const factEvents: TriageFactEvent[] = [];
  for (const event of events) {
    factEvents.push({
      occurredAt: iso(event.occurredAt),
      service: service(event.service),
      serviceVersion: names.one('serviceVersion', event.serviceVersion),
      environment: names.one('environment', event.environment),
      level: names.one('level', event.level),
      kind: event.kind,
      operation: names.one('operation', event.operation),
      errorCode: names.errorCode(event.service, event.errorCode),
      exceptionType: names.one('exceptionType', event.exceptionType),
      frames: allowedFrames(event.frames),
      ...messageFact(rules, event.messageRedacted),
    });
  }
  const fingerprintCode = {
    errorCode: names.errorCode(
      fingerprint?.keyParts.service ?? null,
      ticket.evidence?.errorCode ?? fingerprint?.errorCode,
    ),
    exceptionType: names.one('exceptionType', ticket.evidence?.exceptionType ?? fingerprint?.exceptionType),
  };
  const fingerprintOperation = names.one('operation', fingerprint?.keyParts.operation);
  const lessonOperation =
    fingerprintOperation ?? factEvents.find((event) => event.operation !== null)?.operation ?? null;
  const lessons = await relevantLessons(db, SYSTEM_ACCESS, {
    projectId: ticket.projectId,
    errorCode: fingerprintCode.errorCode ?? factEvents.find((event) => event.errorCode !== null)?.errorCode ?? null,
    operation: lessonOperation,
    productArea: productArea(
      service(fingerprint?.keyParts.service ?? null) ??
        factEvents.find((event) => event.service !== null)?.service ??
        null,
      lessonOperation,
    ),
    paths: factEvents.flatMap((event) => event.frames.map((frame) => frame.path)),
  });
  return {
    ticketKey: ticket.key,
    trigger: input.trigger,
    fingerprint:
      fingerprint === undefined
        ? null
        : {
            service: service(fingerprint.keyParts.service),
            kind: fingerprint.keyParts.kind,
            ...fingerprintCode,
            operation: fingerprintOperation,
            occurrences: fingerprint.count,
            firstSeenAt: iso(fingerprint.firstSeenAt),
            lastSeenAt: iso(fingerprint.lastSeenAt),
            environments: names.all('environment', fingerprint.environments),
          },
    events: factEvents,
    ...(lessons.length === 0
      ? {}
      : {
          lessons: lessons.map((lesson) => ({
            ...lesson,
            fixPrTitle: noteFact(rules, lesson.fixPrTitle),
            note: noteFact(rules, lesson.note),
          })),
        }),
  };
}
