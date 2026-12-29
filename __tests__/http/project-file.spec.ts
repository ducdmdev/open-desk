import { tickets } from '@desk/database/schemas/tickets.ts';
import { everyProject } from '@desk/domain/project-access.ts';
import { issueSourceToken } from '@desk/domain/source-tokens.ts';
import { createApp } from '@desk/http/app.ts';
import { noSession } from '@desk/http/auth-middleware.ts';
import { silentLog } from '@tests/fixtures/log.ts';
import { UNUSED_LOGIN } from '@tests/fixtures/login.ts';
import { exampleFile, withFileDesk } from '@tests/fixtures/project-file.ts';
import { describe, test } from 'vitest';

describe('a desk set up from a file', () => {
  test.concurrent('turns the first error sent over HTTP into a ticket of the project', async ({ expect }) => {
    await withFileDesk(async (desk) => {
      expect((await desk.apply(exampleFile('minimal.yaml'))).status).toBe('applied');
      const issued = await issueSourceToken(
        { ...desk.deps, sourceKinds: desk.auth.sourceKinds, random: desk.auth.random },
        { project: 'SHOP', key: 'shop-web', expiresAt: null, actor: desk.admin },
      );
      const token = issued.status === 'issued' ? issued.issued.token : '';
      const app = createApp({
        login: UNUSED_LOGIN,
        ...desk.auth,
        version: 'test',
        publicUrl: 'https://desk.example.test',
        bootstrapToken: null,
        resolveSession: noSession,
        ingest: { redact: desk.redact, fingerprint: desk.fingerprint, log: silentLog },
        projectAccess: everyProject,
      });
      const response = await app.request('/api/ingest/errors', {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ message: 'Checkout failed: cart is gone', type: 'CartError' }),
      });
      expect(response.status).toBe(202);
      const found = await desk.db.select({ key: tickets.key, title: tickets.title }).from(tickets);
      expect(found.map((ticket) => ticket.key)).toEqual(['SHOP-1']);
      expect(found[0]?.title).toContain('CartError');
    });
  });
});
