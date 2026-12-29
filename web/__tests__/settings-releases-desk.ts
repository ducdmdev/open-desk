import type { MovePreview, MoveRow, ProjectView, TrackedEnvironment } from '@web/api.ts';
import { z } from 'zod';
import { AT, environmentOf, SAVED_BY, type SettingsState } from './settings-desk.tsx';

export type FakeMove = { rows: MoveRow[]; stricter?: boolean; digest?: string };

type Sent = { method: string; url: URL; body: unknown; parts: string[] };

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

export function moveRow(key: string, fields: Partial<MoveRow> = {}): MoveRow {
  const [from = 'SHOP', number = '1'] = key.split('-');
  return {
    key,
    title: `Issue ${number}`,
    from,
    status: { key: 'backlog', name: 'Backlog' },
    assignees: [],
    outcome: 'moves',
    to: null,
    cleaned: false,
    chosenBy: null,
    ...fields,
  };
}

export function moveRows(total: number, fields: Partial<MoveRow> = {}, from = 'SHOP', first = 1): MoveRow[] {
  return Array.from({ length: total }, (_, index) => moveRow(`${from}-${first + index}`, fields));
}

const listed = <T>(items: readonly T[]) => ({ count: items.length, tickets: items.slice(0, 10) });

function movePreviewOf(
  target: ProjectView,
  projects: readonly ProjectView[],
  move: FakeMove,
  includeFinished: boolean,
  page: { offset: number; limit: number },
): MovePreview {
  const going = move.rows.filter((row) => row.outcome === 'moves' || row.outcome === 'closes');
  const finished = move.rows.filter((row) => row.outcome === 'finished');
  const chosen = move.rows.filter((row) => row.outcome === 'chosen');
  const moving = includeFinished
    ? [...going, ...finished.map((row): MoveRow => ({ ...row, outcome: 'moves' }))]
    : going;
  const all = [...moving, ...(includeFinished ? [] : finished), ...chosen];
  const sources = [...new Set(moving.map((row) => row.from))].sort();
  const keys = (rows: readonly MoveRow[]) => rows.map((row) => row.key);
  const closing = moving.filter((row) => row.outcome === 'closes');
  return {
    project: { key: target.key, name: target.name },
    includeFinished,
    count: moving.length,
    from: sources.map((key) => ({
      key,
      name: projects.find((project) => project.key === key)?.name ?? key,
      count: moving.filter((row) => row.from === key).length,
    })),
    tickets: moving.slice(0, 10).map(({ key, title, from }) => ({ key, title, from })),
    statusChanges: listed(
      moving.flatMap((row) => (row.to === null ? [] : [{ key: row.key, from: row.status.name, to: row.to.name }])),
    ),
    closes: listed(keys(closing)),
    finished: listed(keys(finished)),
    skipped: listed(
      chosen.map((row) => ({
        key: row.key,
        title: row.title,
        by: row.chosenBy?.by ?? null,
        via: row.chosenBy?.via ?? 'ui',
      })),
    ),
    rows: { ...page, total: all.length, tickets: all.slice(page.offset, page.offset + page.limit) },
    stricter: move.stricter ?? false,
    digest: `${move.digest ?? 'digest-one'}:${includeFinished}`,
  };
}

const MoveOrder = z.strictObject({ digest: z.string(), includeFinished: z.boolean(), closeTickets: z.boolean() });

export function moveAnswer(state: SettingsState, request: Sent, project: ProjectView): Response {
  const move = state.matching ?? { rows: [] };
  const preview = (includeFinished: boolean, page = { offset: 0, limit: 10 }) =>
    movePreviewOf(project, state.projects, move, includeFinished, page);
  if (request.method === 'GET') {
    const asked = request.url.searchParams;
    const page = { offset: Number(asked.get('offset') ?? 0), limit: Number(asked.get('limit') ?? 10) };
    return json({ preview: preview(asked.get('includeFinished') === 'true', page) });
  }
  const order = MoveOrder.parse(request.body);
  const shown = preview(order.includeFinished);
  if (order.digest !== shown.digest) return json({ error: 'preview_changed', preview: shown }, 409);
  if (shown.closes.count > 0 && !order.closeTickets) return json({ error: 'closes_tickets', ...shown.closes }, 409);
  const moved = (row: MoveRow) =>
    row.outcome === 'moves' || row.outcome === 'closes' || (order.includeFinished && row.outcome === 'finished');
  state.matching = { ...move, rows: move.rows.filter((row) => !moved(row)), digest: 'digest-after' };
  return json({
    moved: {
      moved: shown.count,
      statusChanged: shown.statusChanges.count,
      closed: shown.closes.count,
      left: { count: 0, tickets: [] },
    },
  });
}

const Saved = z.object({
  revision: z.number(),
  environments: z.array(z.record(z.string(), z.unknown())),
  closeTickets: z.boolean().nullish(),
});

function healthOf({ lastPolledAt, lastPollError, lastVersion, lastGoodAt }: TrackedEnvironment) {
  return { lastPolledAt, lastPollError, lastVersion, lastGoodAt };
}

export function releaseEnvironmentAnswer(state: SettingsState, request: Sent, project: ProjectView): Response {
  const current = state.environments[project.key] ?? { revision: project.revision, environments: [] };
  const [, , , , , key, action] = request.parts;
  if (action === 'read-now') {
    const found = current.environments.find((entry) => entry.key === key);
    if (found === undefined) return json({ error: 'environment_not_found' }, 404);
    const reading = state.readings[found.key] ?? { lastVersion: '1.4.0', lastPollError: null, lastGoodAt: AT };
    const read = { ...found, lastPolledAt: AT, ...reading };
    const environments = current.environments.map((entry) => (entry.key === key ? read : entry));
    state.environments[project.key] = { ...current, environments };
    return json({ environment: read });
  }
  if (request.method === 'GET') return json(current);
  const input = Saved.parse(request.body);
  if (input.revision !== current.revision) {
    return json({ error: 'project_changed', project, changedBy: SAVED_BY, changedAt: AT }, 409);
  }
  const kept = new Set(input.environments.map((entry) => entry.key));
  const held = current.environments.filter(
    (entry) => !kept.has(entry.key) && (state.heldFixes[entry.key]?.length ?? 0) > 0,
  );
  if (held.length > 0) {
    const tickets = held.flatMap((entry) => state.heldFixes[entry.key] ?? []);
    const keys = held.map((entry) => entry.key);
    const count = tickets.length;
    return json({ error: 'environment_in_use', keys, count, tickets: tickets.slice(0, 10) }, 409);
  }
  const environments = input.environments.map((entry, position) => {
    const before = current.environments.find((known) => known.key === entry.key);
    const elsewhere =
      before !== undefined && (before.versionUrl !== entry.versionUrl || before.versionField !== entry.versionField);
    const health = before === undefined || elsewhere ? {} : healthOf(before);
    return environmentOf(project.key, String(entry.key), position, { ...health, ...entry });
  });
  const next = { revision: current.revision + 1, environments };
  state.environments[project.key] = next;
  return json(next);
}
