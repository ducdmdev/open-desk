import { tickets } from '@desk/database/schemas/tickets.ts';
import { everyProject, SYSTEM_ACCESS } from '@desk/domain/project-access.ts';
import { recordDeployment } from '@desk/domain/release-rollout.ts';
import { createApp } from '@desk/http/app.ts';
import { noSession } from '@desk/http/auth-middleware.ts';
import { UNUSED_LOGIN } from '@tests/fixtures/login.ts';
import { withRelease } from '@tests/fixtures/release-harness.ts';
import { insertUser, mintTokenFor } from '@tests/foundation.ts';
import { eq } from 'drizzle-orm';
import { expect, test } from 'vitest';
import { z } from 'zod';

const DetailBody = z.object({ ticket: z.object({ title: z.string() }).loose() });
const LifecycleBody = z.object({
  lifecycle: z.object({
    fixes: z.array(z.object({ prNumber: z.number() }).loose()),
    fixesHidden: z.boolean(),
    environments: z.array(
      z.object({
        key: z.string(),
        fixed: z.object({ version: z.string(), prNumber: z.number().nullable() }).loose().nullable(),
      }),
    ),
  }),
});

test.concurrent(
  'a reader outside the team, member or admin, gets the release of a ticket without pull request numbers or links; a team member gets them',
  async () => {
    await withRelease(async (h) => {
      await h.configure();
      const ticket = await h.ticket({ status: 'fix-merged', fixes: [{ prNumber: 601 }] });
      await recordDeployment(
        { db: h.db, clock: h.clock, ids: h.auth.ids, access: SYSTEM_ACCESS },
        {
          ticketId: ticket.id,
          environmentId: h.environmentIds.dev ?? '',
          version: '1.116.0',
          deployedAt: h.clock.nowDate(),
          fixIds: ticket.fixIds,
          mode: 'apply',
        },
      );
      await h.db.update(tickets).set({ title: 'GitHub issue #1491' }).where(eq(tickets.id, ticket.id));
      const auth = { ...h.auth, clock: h.clock };
      const app = createApp({
        login: UNUSED_LOGIN,
        ...auth,
        version: 'test',
        publicUrl: 'http://localhost:3600',
        bootstrapToken: null,
        resolveSession: noSession,
        projectAccess: everyProject,
      });
      const team = await mintTokenFor(
        auth,
        await insertUser(auth, { login: 'bob', role: 'member', internalTeam: true }),
      );
      const outsiders = [
        await mintTokenFor(auth, await insertUser(auth, { login: 'carol', role: 'member' })),
        await mintTokenFor(auth, await insertUser(auth, { login: 'ada', role: 'admin' })),
      ];
      const readAs = async (bearer: string) => {
        const read = async (path: string) =>
          (await app.request(path, { headers: { authorization: `Bearer ${bearer}` } })).json();
        return {
          detail: await read(`/api/tickets/${ticket.key}`),
          lifecycle: await read(`/api/tickets/${ticket.key}/lifecycle`),
          history: await read(`/api/tickets/${ticket.key}/history`),
        };
      };

      const shown = await readAs(team);
      expect(DetailBody.parse(shown.detail).ticket.title).toBe('GitHub issue #1491');
      expect(LifecycleBody.parse(shown.lifecycle).lifecycle).toMatchObject({
        fixes: [{ prNumber: 601 }],
        fixesHidden: false,
        environments: [{ key: 'dev', fixed: { version: '1.116.0', prNumber: 601 } }, {}, {}],
      });

      for (const bearer of outsiders) {
        const hidden = await readAs(bearer);
        expect(DetailBody.parse(hidden.detail).ticket.title).toBe('GitHub issue');
        expect(LifecycleBody.parse(hidden.lifecycle).lifecycle).toMatchObject({
          fixes: [],
          fixesHidden: true,
          environments: [{ key: 'dev', fixed: { version: '1.116.0', prNumber: null } }, {}, {}],
        });
        expect(JSON.stringify(hidden)).not.toMatch(/\/pull\/\d|\/issues\/\d|#\d/);
      }
    });
  },
);
