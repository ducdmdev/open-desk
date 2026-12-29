import { withDeskPair } from '@tests/fixtures/desk-pair.ts';
import { describe, expect, test } from 'vitest';
import { z } from 'zod';

const Created = z.object({ ticket: z.object({ key: z.string() }) });
const Detail = z.object({
  personFields: z.array(z.object({ field: z.string(), by: z.string().nullable(), via: z.string() })).nullish(),
});

describe('what an AI client wrote on a ticket', () => {
  test.concurrent('is named with its way in, apart from what a person typed', async () => {
    await withDeskPair(async (desk) => {
      const created = await desk.json('/api/tickets', {
        method: 'POST',
        bearer: desk.memberToken,
        body: { title: 'Whose words', type: 'task', summary: 'A piece of work', acceptanceCriteria: 'It is done' },
      });
      const { key } = Created.parse(created.body).ticket;
      await desk.json(`/api/tickets/${key}`, {
        method: 'PATCH',
        bearer: desk.memberToken,
        body: { suspectedRootCause: 'A guess that was typed.' },
      });
      await desk.tool(desk.adminToken, 'update_ticket_fields', { key, patch: { summary: 'Written by the client.' } });

      const read = await desk.json(`/api/tickets/${key}`, { bearer: desk.memberToken });

      expect(Detail.parse(read.body).personFields).toEqual([
        { field: 'summary', by: 'alice', via: 'mcp' },
        { field: 'suspectedRootCause', by: 'bob', via: 'api' },
      ]);
    });
  });
});
