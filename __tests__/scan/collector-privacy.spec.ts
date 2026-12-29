import { projects } from '@desk/database/schemas/projects.ts';
import { INTERVAL_MS, withCollector } from '@tests/fixtures/collector-harness.ts';
import { describe, expect, test } from 'vitest';

const EMAIL = 'erika.mustermann@web.de';

describe('collector privacy profile', () => {
  test.concurrent('a new profile of the project applies to what is sent after the next heartbeat', async () => {
    await withCollector(async (h) => {
      const run = h.build();
      const sent = (label: string): string => {
        const request = h.eventsRequests().find((entry) => entry.raw.includes(`${label} checkout failed`));
        if (request === undefined) throw new Error(`the ${label} failure was never sent`);
        return request.raw;
      };
      const fail = (label: string, at: string) =>
        h.addLog({ _time: at, _msg: `${label} checkout failed for ${EMAIL} with password=hunter2` });

      fail('first', '2026-11-13T08:09:00Z');
      await run.collector.tick();
      expect(sent('first')).toContain('first checkout failed for <email> with password=<secret>');

      await h.desk.db.update(projects).set({ privacy: 'off' });
      fail('second', '2026-11-13T08:10:30Z');
      await run.tickAfter(INTERVAL_MS);
      expect(sent('second')).toContain('second checkout failed for <email>');
      expect(h.heartbeatRequests().at(-1)?.answer).toEqual({ ok: true, privacy: 'off' });

      fail('third', '2026-11-13T08:11:30Z');
      await run.tickAfter(INTERVAL_MS);
      expect(sent('third')).toContain(`third checkout failed for ${EMAIL} with password=<secret>`);
      expect(h.eventsRequests().filter((request) => request.raw.includes('hunter2'))).toEqual([]);
      expect((await h.rows()).events.filter((event) => event.messageRedacted.includes(EMAIL)).length).toBeGreaterThan(
        0,
      );
      expect(run.lines).toContainEqual({
        level: 'info',
        msg: 'desk collector follows a new privacy profile',
        attributes: { from: 'standard', to: 'off' },
      });
    });
  });

  test.concurrent('a collector reads nothing before a heartbeat was accepted', async () => {
    await withCollector(async (h) => {
      h.intercept(async () => Response.json({ ok: true }));
      const run = h.build();

      await run.collector.tick();

      expect(h.fake.requests).toEqual([]);
      expect(h.eventsRequests()).toEqual([]);
    });
  });
});
