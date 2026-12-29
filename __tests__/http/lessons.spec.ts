import { upsertLesson } from '@desk/domain/lessons.ts';
import { everyProject, SYSTEM_ACCESS } from '@desk/domain/project-access.ts';
import { createTicketEvents, SYSTEM_JOB_ACTOR } from '@desk/domain/ticket-context.ts';
import { createTicket } from '@desk/domain/tickets.ts';
import { createApp } from '@desk/http/app.ts';
import { noSession } from '@desk/http/auth-middleware.ts';
import { deskDatabaseUrl } from '@desk/resources/drizzle.ts';
import { createScope, preset } from '@pumped-fn/lite';
import { UNUSED_LOGIN } from '@tests/fixtures/login.ts';
import { createTestDatabase, insertErrorSource, insertUser, mintTokenFor, resolveAuthDeps } from '@tests/foundation.ts';
import { describe, expect, test } from 'vitest';

describe('GET /api/lessons/stats', () => {
  test.concurrent(
    'an admin and a member get the monthly accuracy; a collector and an anonymous caller are refused',
    async () => {
      const database = await createTestDatabase('seeded');
      const scope = createScope({ presets: [preset(deskDatabaseUrl, database.url)] });
      try {
        const deps = await resolveAuthDeps(scope);
        const made = await createTicket(
          { ...deps, events: createTicketEvents({ onListenerError: () => undefined }), access: SYSTEM_ACCESS },
          { source: 'desk', fields: { title: 'Closed with a fix' }, actor: SYSTEM_JOB_ACTOR },
        );
        if (made.status !== 'created') throw new Error(`createTicket: ${made.status}`);
        await upsertLesson(
          { ...deps, access: SYSTEM_ACCESS },
          {
            ticketId: made.ticket.id,
            closedAt: deps.clock.nowDate(),
            triageRunId: null,
            prediction: {
              fingerprintRef: 'ed-aaaaaaaaaaaaaaaa',
              service: 'shop-backend',
              operation: 'flow.stock-get',
              errorCode: 'STOCK-GET_NOT_FOUND',
              exceptionType: null,
              component: null,
              framePaths: ['apps/backend/flows/stock-get.ts'],
              predictedArea: 'backend',
              predictedSeverity: 'S2',
              predictedConfidence: 'high',
            },
            fix: { prNumber: 8, prTitle: null, mergedSha: null, paths: ['apps/backend/flows/stock-get.ts'] },
          },
        );
        const app = createApp({
          login: UNUSED_LOGIN,
          ...deps,
          version: 'test',
          publicUrl: 'http://localhost:3600',
          bootstrapToken: null,
          resolveSession: noSession,
          projectAccess: everyProject,
        });
        const admin = await mintTokenFor(deps, await insertUser(deps, { login: 'alice', role: 'admin' }));
        const member = await mintTokenFor(deps, await insertUser(deps, { login: 'bob', role: 'member' }));
        const errorSourceId = await insertErrorSource(deps, 'staging');
        const collector = await mintTokenFor(deps, await insertUser(deps, { login: 'collector', role: 'collector' }), {
          errorSourceId,
        });
        const get = (bearer: string | null, query = '') =>
          app.request(`/api/lessons/stats${query}`, {
            headers: bearer === null ? {} : { authorization: `Bearer ${bearer}` },
          });
        const expected = {
          months: [{ total: 1, confirmed: 1, accuracy: 1 }],
          overall: { total: 1, confirmed: 1, accuracy: 1 },
        };

        const asMember = await get(member);
        expect(asMember.status).toBe(200);
        expect(await asMember.json()).toMatchObject(expected);
        expect((await get(member, '?months=0')).status).toBe(400);
        expect((await get(admin, '?months=0')).status).toBe(400);
        const asAdmin = await get(admin);
        expect(asAdmin.status).toBe(200);
        expect(await asAdmin.json()).toMatchObject(expected);
        const asCollector = await get(collector);
        expect(asCollector.status).toBe(403);
        expect(await asCollector.json()).toEqual({ error: 'forbidden' });
        expect((await get(null)).status).toBe(401);
      } finally {
        await scope.dispose();
        await database.dispose();
      }
    },
  );
});
