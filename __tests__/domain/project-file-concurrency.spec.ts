import { errorEvents } from '@desk/database/schemas/error-events.ts';
import { tickets } from '@desk/database/schemas/tickets.ts';
import { INGEST_CONNECTIONS, ingestEvents } from '@desk/domain/ingest.ts';
import { getProject, updateProject } from '@desk/domain/projects.ts';
import { TRANSACTION_RUN_AGAIN } from '@desk/domain/retried-transaction.ts';
import { createSlots } from '@desk/utilities/slots.ts';
import { backendLogEvent } from '@tests/fixtures/error-events.ts';
import { type FileDesk, lines, withFileDesk } from '@tests/fixtures/project-file.ts';
import { count, isNull, sql } from 'drizzle-orm';
import { describe, test } from 'vitest';

const SOURCES = ['shop-web', 'shop-api', 'shop-jobs'];

type Shape = { round: number; extra: boolean };

function file({ round, extra }: Shape): string {
  const odd = round % 2 === 1;
  const sources = [...SOURCES, ...(extra ? [`shop-extra-${round}`] : [])];
  return `
version: 1
project:
  key: SHOP
  name: Shop ${round}
  repositories: [acme/shop${odd ? ', acme/payments' : ''}]
  areaLabels: [cart${odd ? ', search' : ''}]
environments:
  - key: staging
    name: Staging ${round}
    version: { url: https://staging.shop.example.com/version }
    repository: acme/shop
    enabled: true
  - key: production
    name: Production
    version: { url: https://shop.example.com/version, graceMinutes: ${odd ? 5 : 10} }
    closing: true
    enabled: true
sources:
${sources
  .map(
    (key) => `  - key: ${key}
    name: ${key} ${round}
    kind: http
    environment: ${odd ? 'staging' : 'production'}
`,
  )
  .join('')}ignore:
  - message: "*ignored-on-purpose*"
    reason: Round ${round}
    enabled: ${!odd}
`;
}

function errors(desk: FileDesk, warnings: string[]) {
  const slots = createSlots(INGEST_CONNECTIONS);
  const log = {
    info: () => undefined,
    warn: (msg: string) => warnings.push(msg),
    error: (msg: string) => warnings.push(msg),
  };
  let sent = 0;
  return () => {
    sent += 1;
    const report = Math.floor(sent / 2);
    const code = `FAILURE_${report % 15}`;
    const kind = sent % 2 === 0 ? 'log' : 'span';
    const event = backendLogEvent({
      source: kind === 'log' ? 'logs' : 'traces',
      kind,
      naturalKey: `${kind}|${sent}`,
      rawDigest: 'b'.repeat(64),
      message: code,
      errorCode: code,
      traceId: String(report).padStart(32, '0'),
      spanId: String(report).padStart(16, '0'),
    });
    return ingestEvents(
      {
        ...desk.deps,
        sourceKinds: desk.auth.sourceKinds,
        redact: desk.redact,
        fingerprint: desk.fingerprint,
        slots,
        log,
      },
      { errorSourceKey: SOURCES[Math.floor(sent / 2) % SOURCES.length] ?? 'shop-web', events: [event] },
    );
  };
}

describe('apply beside a running desk', () => {
  test.concurrent(
    'while errors arrive: every apply is done, no error is lost, and nothing runs into a conflict',
    { timeout: 120_000 },
    async ({ expect }) => {
      await withFileDesk(async (desk) => {
        const warnings: string[] = [];
        expect((await desk.apply(file({ round: 0, extra: false }))).status).toBe('applied');
        const send = errors(desk, warnings);
        let applying = true;
        const outcomes = new Map<string, number>();
        const stored: string[] = [];
        const sender = async (): Promise<void> => {
          while (applying) {
            const result = await send();
            const status = result.status === 'ok' ? (result.results[0]?.status ?? 'none') : result.status;
            outcomes.set(status, (outcomes.get(status) ?? 0) + 1);
            if (status === 'accepted') stored.push(status);
          }
        };
        const senders = Array.from({ length: 12 }, sender);
        const statuses: string[] = [];
        let round = 0;
        try {
          while (round < 300 && (round < 30 || stored.length < 200)) {
            round += 1;
            const report = await desk.apply(file({ round, extra: round % 3 === 0 }), { prune: true });
            statuses.push(report.status === 'refused' ? JSON.stringify(lines(report)) : report.status);
          }
        } finally {
          applying = false;
          await Promise.all(senders);
        }
        expect(statuses).toEqual(Array.from({ length: round }, () => 'applied'));
        expect([...outcomes.keys()]).toEqual(['accepted']);
        expect(stored.length).toBeGreaterThanOrEqual(200);
        const [events] = await desk.db.select({ n: count() }).from(errorEvents);
        expect(events?.n).toBe(stored.length);
        const [open] = await desk.db.select({ n: count() }).from(tickets).where(isNull(tickets.deletedAt));
        expect(open?.n).toBeGreaterThanOrEqual(15);
        expect(open?.n).toBeLessThanOrEqual(30);
        expect(warnings.filter((msg) => msg === TRANSACTION_RUN_AGAIN)).toEqual([]);
        expect(desk.logged.filter((line) => line.msg === TRANSACTION_RUN_AGAIN)).toEqual([]);
        const [deadlocks] = await desk.db.execute<{ deadlocks: number }>(
          sql`select deadlocks::int as deadlocks from pg_stat_database where datname = current_database()`,
        );
        expect(deadlocks?.deadlocks).toBe(0);
        expect((await desk.apply(file({ round, extra: round % 3 === 0 }))).status).toBe('unchanged');
      });
    },
  );

  test.concurrent(
    'while somebody saves the same project in Settings, one of both is told',
    { timeout: 120_000 },
    async ({ expect }) => {
      await withFileDesk(async (desk) => {
        const base = 'version: 1\nproject:\n  key: SHOP\n  name: Start\n';
        expect((await desk.apply(base)).status).toBe('applied');
        const seen = { settingsFirst: 0, fileFirst: 0 };
        for (let round = 0; round < 40; round += 1) {
          const current = await getProject(desk.deps, 'SHOP');
          const typed = `Typed ${round}`;
          const fromFile = `File ${round}`;
          const save = () =>
            updateProject(
              { ...desk.deps, log: undefined },
              { key: 'SHOP', revision: current?.revision ?? 0, name: typed, description: typed },
              desk.actor,
            );
          const apply = () => desk.apply(`version: 1\nproject:\n  key: SHOP\n  name: ${fromFile}\n`);
          const delay = () => new Promise((resolve) => setTimeout(resolve, round % 8));
          const [saved, report] = await Promise.all(
            round % 2 === 0 ? [save(), delay().then(apply)] : [delay().then(save), apply()],
          );
          const after = await getProject(desk.deps, 'SHOP');
          expect(report.status).toBe('applied');
          expect(after?.name).toBe(fromFile);
          if (saved.status === 'updated') {
            seen.settingsFirst += 1;
            expect(lines(report)).toEqual([`~ project name: "${typed}" → "${fromFile}"`]);
            expect(after?.description).toBe(typed);
          } else {
            seen.fileFirst += 1;
            expect(saved.status).toBe('project_changed');
            expect(lines(report)).toEqual([`~ project name: "${current?.name}" → "${fromFile}"`]);
            expect(after?.description).toBe(current?.description);
          }
        }
        expect(seen.settingsFirst).toBeGreaterThan(0);
        expect(seen.fileFirst).toBeGreaterThan(0);
      });
    },
  );

  test.concurrent('twice at the same time: one does it, the other finds nothing to do', async ({ expect }) => {
    await withFileDesk(async (desk) => {
      const text = file({ round: 0, extra: true });
      const both = await Promise.all([desk.apply(text), desk.apply(text)]);
      expect(both.map((report) => report.status).sort()).toEqual(['applied', 'unchanged']);
      const written = await desk.snapshot();
      expect((await desk.apply(text, { prune: true })).status).toBe('unchanged');
      expect(await desk.snapshot()).toBe(written);
    });
  });

  test.concurrent('two different files at once leave one of them whole', async ({ expect }) => {
    await withFileDesk(async (desk) => {
      await desk.apply(file({ round: 0, extra: false }));
      for (let round = 1; round <= 10; round += 2) {
        const first = file({ round, extra: false });
        const second = file({ round: round + 1, extra: false });
        const both = await Promise.all([desk.apply(first, { prune: true }), desk.apply(second, { prune: true })]);
        expect(both.map((report) => report.status)).toEqual(['applied', 'applied']);
        const left = [
          (await desk.apply(first, { prune: true, dryRun: true })).status,
          (await desk.apply(second, { prune: true, dryRun: true })).status,
        ];
        expect(left.sort()).toEqual(['planned', 'unchanged']);
      }
    });
  });
});
