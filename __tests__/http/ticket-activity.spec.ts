import { environmentEpisodes } from '@desk/database/schemas/environment-episodes.ts';
import { tickets } from '@desk/database/schemas/tickets.ts';
import { triageRuns } from '@desk/database/schemas/triage-runs.ts';
import { SYSTEM_JOB_ACTOR } from '@desk/domain/ticket-context.ts';
import { createTicket } from '@desk/domain/tickets.ts';
import { type DeskPair, withDeskPair } from '@tests/fixtures/desk-pair.ts';
import { eq, sql } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { z } from 'zod';

const OCCURRENCES = [
  { at: '2026-11-05T10:00:00Z', version: '1.0.0', environment: 'staging' },
  { at: '2026-11-24T23:30:00Z', version: '1.1.0', environment: null },
  { at: '2026-11-25T07:00:00Z', version: '1.2.0', environment: 'production' },
  { at: '2026-11-25T07:30:00Z', version: '1.2.0', environment: 'production' },
] as const;

const VERSIONS = [
  { environment: 'production', serviceVersion: '1.2.0', count: 2, lastSeenAt: '2026-11-25T07:30:00Z' },
  { environment: 'production', serviceVersion: '1.1.0', count: 1, lastSeenAt: '2026-11-24T23:30:00Z' },
  { environment: 'staging', serviceVersion: '1.0.0', count: 1, lastSeenAt: '2026-11-05T10:00:00Z' },
];

async function errorTicket(desk: DeskPair): Promise<string> {
  await desk.h.addErrorSource('production');
  let key = '';
  for (const [index, occurrence] of OCCURRENCES.entries()) {
    key = await desk.h.occurrence('production', occurrence.at, `activity-${index}`, {
      serviceVersion: occurrence.version,
      environment: occurrence.environment,
    });
  }
  return key;
}

async function typedTicket(desk: DeskPair): Promise<string> {
  const created = await createTicket(desk.h.ticketDeps, {
    source: 'desk',
    fields: { title: 'Write the release notes' },
    actor: SYSTEM_JOB_ACTOR,
  });
  if (created.status !== 'created') throw new Error(created.status);
  return created.ticket.key;
}

async function analyse(desk: DeskPair, key: string, output: Record<string, string>): Promise<void> {
  const [ticket] = await desk.h.db.select().from(tickets).where(eq(tickets.key, key));
  if (ticket === undefined) throw new Error(`no ticket ${key}`);
  const at = desk.h.clock.nowDate();
  await desk.h.db.update(tickets).set({ triageModel: 'model-a' }).where(eq(tickets.id, ticket.id));
  await desk.h.db.insert(triageRuns).values({
    id: desk.h.auth.ids.generate(),
    ticketId: ticket.id,
    projectId: ticket.projectId,
    fingerprintId: ticket.fingerprintId,
    trigger: 'new',
    model: 'model-a',
    status: 'succeeded',
    output,
    startedAt: at,
    finishedAt: at,
    createdAt: at,
    createdBy: 'test',
  });
}

const Detail = z.looseObject({
  occurrences: z.unknown(),
  activity: z
    .looseObject({ days: z.array(z.object({ day: z.string(), count: z.number() })), versions: z.array(z.unknown()) })
    .nullable(),
  analysis: z.unknown(),
});
type Detail = z.infer<typeof Detail>;

const Rows = z.array(z.looseObject({ key: z.string(), occurrences: z.unknown() }));

async function detail(desk: DeskPair, key: string): Promise<Detail> {
  const answer = await desk.json(`/api/tickets/${key}`, { bearer: desk.memberToken });
  expect(answer.status).toBe(200);
  return Detail.parse(answer.body.ticket);
}

async function toolDetail(desk: DeskPair, key: string): Promise<Detail> {
  const answer = await desk.tool(desk.memberToken, 'get_ticket', { key });
  expect(answer.isError).toBe(false);
  return Detail.parse(answer.data.ticket);
}

function days(found: Detail): { day: string; count: number }[] {
  return found.activity?.days ?? [];
}

const VERSIONS_REPORTED = 66_000;

async function reportedVersions(desk: DeskPair): Promise<void> {
  await desk.h.db.execute(sql`
    insert into error_events (id, error_source_id, source, natural_key, occurred_at, service, service_version,
      environment, kind, message_redacted, fingerprint_id, counted, raw_digest, created_at, created_by)
    select 'bulk-' || n, e.error_source_id, e.source, 'bulk-' || n, e.occurred_at - n * interval '1 second', e.service,
      'build-' || n, 'production', e.kind, e.message_redacted, e.fingerprint_id, true, 'd' || n, e.created_at, 'test'
    from error_events e cross join generate_series(1, ${VERSIONS_REPORTED}) as n`);
}

async function newerVersions(desk: DeskPair, total: number): Promise<void> {
  await desk.h.db.execute(sql`
    insert into error_events (id, error_source_id, source, natural_key, occurred_at, service, service_version,
      environment, kind, message_redacted, fingerprint_id, counted, raw_digest, created_at, created_by)
    select 'newer-' || n, e.error_source_id, e.source, 'newer-' || n, e.occurred_at + n * interval '1 second', e.service,
      'build-' || n, 'production', e.kind, e.message_redacted, e.fingerprint_id, true, 'n' || n, e.created_at, 'test'
    from (select * from error_events order by occurred_at desc limit 1) e cross join generate_series(1, ${total}) as n`);
}

async function arrived(desk: DeskPair, version: string, hoursAgo: number): Promise<string> {
  const at = desk.h.clock.now().subtract({ hours: hoursAgo });
  const releaseEnvironmentId = desk.h.environmentIds.production;
  if (releaseEnvironmentId === undefined) throw new Error('no production environment');
  await desk.h.db.insert(environmentEpisodes).values({
    id: desk.h.auth.ids.generate(),
    releaseEnvironmentId,
    version,
    firstSeenAt: desk.h.clock.toDate(at),
    lastSeenAt: desk.h.clock.toDate(at),
    endedAt: desk.h.clock.toDate(at),
    createdAt: desk.h.clock.toDate(at),
    createdBy: 'test',
  });
  return at.toString();
}

const Releases = z.looseObject({
  activity: z.looseObject({
    releases: z.array(z.object({ environment: z.string(), version: z.string(), at: z.string() })),
    versions: z.array(z.looseObject({ serviceVersion: z.string().nullable() })),
  }),
});

describe.concurrent('how often a ticket happened', () => {
  test('an error ticket gives 14 days, and environments and versions with their counts, to REST and MCP', async () => {
    await withDeskPair(async (desk) => {
      const key = await errorTicket(desk);

      const rest = await detail(desk, key);
      expect(rest.occurrences).toEqual({
        count: 4,
        firstSeenAt: '2026-11-05T10:00:00Z',
        lastSeenAt: '2026-11-25T07:30:00Z',
      });
      expect(days(rest)).toHaveLength(14);
      expect(days(rest)[0]).toEqual({ day: '2026-11-12', count: 0 });
      expect(days(rest).slice(-2)).toEqual([
        { day: '2026-11-24', count: 1 },
        { day: '2026-11-25', count: 2 },
      ]);
      expect(days(rest).reduce((sum, day) => sum + day.count, 0)).toBe(3);
      expect(rest.activity?.versions).toEqual(VERSIONS);
      expect(rest.activity?.environmentTotals).toEqual([
        { environment: 'production', count: 3 },
        { environment: 'staging', count: 1 },
      ]);

      const tool = await toolDetail(desk, key);
      expect(tool.activity).toEqual({ days: rest.activity?.days, versions: rest.activity?.versions });
      expect(tool.occurrences).toEqual(rest.occurrences);

      const list = await desk.json('/api/tickets', { bearer: desk.memberToken });
      const row = Rows.parse(list.body.tickets).find((entry) => entry.key === key);
      expect(row?.occurrences).toEqual(rest.occurrences);
      const found = await desk.tool(desk.memberToken, 'search_tickets', {});
      const listed = Rows.parse(found.data.tickets).find((entry) => entry.key === key);
      expect(listed?.occurrences).toEqual(rest.occurrences);
    });
  });

  test('a ticket without errors has no count and no activity, not a zero', async () => {
    await withDeskPair(async (desk) => {
      const key = await typedTicket(desk);
      expect(await detail(desk, key)).toMatchObject({ occurrences: null, activity: null, analysis: null });
      expect(await toolDetail(desk, key)).toMatchObject({ occurrences: null, activity: null, analysis: null });
    });
  });

  test(
    'an error reported under very many versions still has a ticket page, and names the releases of the newest 1,000',
    { timeout: 120_000 },
    async () => {
      await withDeskPair(async (desk) => {
        await desk.h.configure();
        await desk.h.addErrorSource('production');
        const key = await desk.h.occurrence('production', desk.h.clock.nowIso(), 'first', {
          environment: 'production',
          serviceVersion: 'build-0',
        });
        await reportedVersions(desk);
        const newer = await arrived(desk, 'build-999', 1);
        await arrived(desk, 'build-1000', 2);

        const started = performance.now();
        const answer = await desk.json(`/api/tickets/${key}`, { bearer: desk.memberToken });
        process.stdout.write(`ticket page of 66,000 versions: ${Math.round(performance.now() - started)} ms\n`);
        const client = await desk.tool(desk.memberToken, 'get_ticket', { key });

        expect({ page: answer.status, client: client.isError ? client.text : 'ok' }).toEqual({
          page: 200,
          client: 'ok',
        });
        const { activity } = Releases.parse(answer.body.ticket);
        expect(activity.releases).toEqual([{ environment: 'production', version: 'build-999', at: newer }]);
        expect(activity.versions.map((entry) => entry.serviceVersion).slice(0, 3)).toEqual([
          'build-0',
          'build-1',
          'build-2',
        ]);
      });
    },
  );

  test('the analysis says which model wrote it, when, and why it is that sure', async () => {
    await withDeskPair(async (desk) => {
      const key = await errorTicket(desk);
      expect((await detail(desk, key)).analysis).toBeNull();

      await analyse(desk, key, { summary: 'The read fails', confidenceReason: 'the same frame in every event' });

      const rest = await detail(desk, key);
      expect(rest.analysis).toEqual({
        model: 'model-a',
        finishedAt: desk.h.clock.now().toString(),
        confidenceReason: 'the same frame in every event',
      });
      expect((await toolDetail(desk, key)).analysis).toEqual(rest.analysis);
    });
  });
});
test.concurrent('every environment is counted, also one whose versions fell off the list', async () => {
  await withDeskPair(async (desk) => {
    const key = await errorTicket(desk);
    await newerVersions(desk, 30);

    const { activity } = await detail(desk, key);

    expect(activity?.versions).toHaveLength(20);
    expect(JSON.stringify(activity?.versions)).not.toContain('staging');
    expect(activity?.environmentTotals).toContainEqual({ environment: 'staging', count: 1 });
  });
});
