import { withAttachmentApp } from '@tests/fixtures/attachment-app.ts';
import { describe, expect, test } from 'vitest';
import { z } from 'zod';

const ATTACHMENT_TOOLS = ['add_attachment', 'list_attachments', 'get_attachment', 'remove_attachment'];

const ToolList = z.object({ tools: z.array(z.object({ name: z.string() })) });

describe('which surfaces carry attachments', () => {
  test.concurrent('REST and MCP both carry them, next to the ticket tools', async () => {
    await withAttachmentApp(async (app) => {
      const rest = await app.fetch(`/api/tickets/${app.ticketKey}/attachments`, {
        headers: { authorization: `Bearer ${app.memberToken}` },
      });
      expect(rest.status).toBe(200);

      const names = ToolList.parse(await app.rpc(app.memberToken, 'tools/list')).tools.map((tool) => tool.name);
      expect(names).toEqual(expect.arrayContaining([...ATTACHMENT_TOOLS, 'create_ticket', 'whoami']));
    });
  });
});
