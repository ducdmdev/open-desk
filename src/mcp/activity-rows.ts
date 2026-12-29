import type { JsonValue } from '@desk/database/schemas/ticket-history.ts';
import type { ActivityChange, ActivityPage, ActivityTicket } from '@desk/domain/activity-feed.ts';
import { QUESTION_HISTORY_FIELD } from '@desk/domain/questions.ts';

const VALUE_LENGTH = 80;

function cut(text: string): string {
  const characters = [...text];
  return characters.length > VALUE_LENGTH ? `${characters.slice(0, VALUE_LENGTH).join('')}…` : text;
}

function compactValue(value: JsonValue): JsonValue {
  if (typeof value === 'string') return cut(value);
  const written = JSON.stringify(value);
  return written.length > VALUE_LENGTH ? cut(written) : value;
}

function idIn(value: JsonValue, name: string): string | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  const held = value[name];
  return typeof held === 'string' ? held : null;
}

function questionIds({ field, to }: ActivityChange) {
  const asked = field === QUESTION_HISTORY_FIELD ? idIn(to, 'commentId') : null;
  const answers = idIn(to, 'answers');
  return { ...(asked === null ? {} : { questionId: asked }), ...(answers === null ? {} : { answers }) };
}

function changeRow(change: ActivityChange) {
  const { at, actor, via, field, from, to, forced, text, textCut, fileName, pull } = change;
  const told = text !== undefined || fileName !== undefined;
  return {
    at,
    by: actor.name ?? actor.kind,
    via,
    field,
    ...(told || from === null ? {} : { from: compactValue(from) }),
    ...(told || to === null ? {} : { to: compactValue(to) }),
    ...(forced ? { forced } : {}),
    ...(text === undefined ? {} : { text }),
    ...(textCut === true ? { textCut } : {}),
    ...(fileName == null ? {} : { file: fileName }),
    ...questionIds(change),
    ...(pull === undefined ? {} : { pull: { number: pull.number, author: pull.author } }),
  };
}

function ticketRow(ticket: ActivityTicket) {
  const { key, title, headline, project, status, severity, source, type, muted, lastAt, changes, omitted } = ticket;
  return {
    key,
    title,
    ...(headline === title ? {} : { headline }),
    project: project.key,
    status: status.key,
    ...(severity === null ? {} : { severity }),
    source,
    ...(type === null ? {} : { type }),
    ...(muted ? { muted } : {}),
    lastAt,
    changes: changes.map(changeRow),
    ...(omitted > 0 ? { omitted } : {}),
  };
}

export function activityRows({ since, until, totals, tickets, nextCursor }: ActivityPage) {
  return {
    since,
    until,
    totals,
    tickets: tickets.map(ticketRow),
    ...(nextCursor === null ? {} : { nextCursor }),
  };
}
