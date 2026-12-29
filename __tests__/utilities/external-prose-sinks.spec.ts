import { ticketHistory } from '@desk/database/schemas/ticket-history.ts';
import { tickets } from '@desk/database/schemas/tickets.ts';
import { SYSTEM_ACCESS } from '@desk/domain/project-access.ts';
import { createTicketEvents, SYSTEM_JOB_ACTOR, type TicketDeps } from '@desk/domain/ticket-context.ts';
import { createTicket, updateFields } from '@desk/domain/tickets.ts';
import { anthropicTransport } from '@desk/resources/anthropic-transport.ts';
import { deskDatabaseUrl } from '@desk/resources/drizzle.ts';
import {
  type ExternalProseDeps,
  type ExternalProseKind,
  sanitizeExternalProse,
} from '@desk/utilities/external-prose.ts';
import { redactUtility } from '@desk/utilities/redact.ts';
import { createScope, preset } from '@pumped-fn/lite';
import { createFakeMessagesApi, text } from '@tests/agent/fake-messages-api.ts';
import { CORPUS_TEXTS, corpusPullRequest, RECOGNISED_CORPUS } from '@tests/fixtures/external-prose.ts';
import { recordingLog, silentLog } from '@tests/fixtures/log.ts';
import { corpusHits } from '@tests/fixtures/phi-corpus.ts';
import { createTestDatabase, resolveAuthDeps } from '@tests/foundation.ts';
import { describe, expect, test } from 'vitest';

function sanitizedText(deps: ExternalProseDeps, kind: ExternalProseKind, value: string): string {
  const result = sanitizeExternalProse(deps, kind, value);
  if (result.status !== 'ok') throw new Error(`expected a sanitised text, got dropped: ${result.code}`);
  return result.text;
}

describe('external prose reaches the desk only through sanitizeExternalProse', () => {
  test.concurrent(
    'a mirrored title and its labels reach tickets and ticket_history without a corpus entry, and nothing is logged',
    async () => {
      const database = await createTestDatabase('seeded');
      const scope = createScope({ presets: [preset(deskDatabaseUrl, database.url)] });
      try {
        const auth = await resolveAuthDeps(scope);
        const redact = (await scope.resolve(redactUtility)).forProfile('healthcare-de');
        const { log, lines } = recordingLog();
        const prose: ExternalProseDeps = { redact, log };
        const deps: TicketDeps = {
          db: auth.db,
          clock: auth.clock,
          ids: auth.ids,
          events: createTicketEvents({ onListenerError: () => undefined }),
          access: SYSTEM_ACCESS,
        };

        for (const [index, raw] of CORPUS_TEXTS.entries()) {
          const next = CORPUS_TEXTS[(index + 1) % CORPUS_TEXTS.length] ?? raw;
          const created = await createTicket(deps, {
            source: 'github',
            fields: {
              title: sanitizedText(prose, 'issue_title', raw),
              labels: [sanitizedText(prose, 'label', raw), 'hotfix'],
            },
            actor: SYSTEM_JOB_ACTOR,
          });
          if (created.status !== 'created') throw new Error(`createTicket: ${created.status}`);
          await updateFields(deps, {
            key: created.ticket.key,
            patch: { title: sanitizedText(prose, 'issue_title', next), labels: [sanitizedText(prose, 'label', next)] },
            actor: SYSTEM_JOB_ACTOR,
          });
        }

        const rows = await auth.db.select().from(tickets);
        const history = await auth.db.select().from(ticketHistory);
        expect(corpusHits(JSON.stringify(CORPUS_TEXTS))).not.toEqual([]);
        expect(rows).toHaveLength(CORPUS_TEXTS.length);
        expect(new Set(history.map((row) => row.field))).toEqual(new Set(['created', 'title', 'labels']));
        expect(corpusHits(JSON.stringify([rows, history]))).toEqual([]);
        expect(lines).toEqual([]);
      } finally {
        await scope.dispose();
        await database.dispose();
      }
    },
  );

  test.concurrent(
    'when sanitising fails the desk log names only the kind and a code, never the text or the error',
    async () => {
      const { log, lines } = recordingLog();
      const thrown: string[] = [];
      const failing = {
        redactText: (value: string): string => {
          thrown.push(value);
          throw new Error(value);
        },
      };

      const results = CORPUS_TEXTS.map((raw) => sanitizeExternalProse({ redact: failing, log }, 'issue_title', raw));

      expect(corpusHits(thrown.join('\n'))).not.toEqual([]);
      expect(results).toEqual(CORPUS_TEXTS.map(() => ({ status: 'dropped', code: 'sanitize_failed' })));
      expect(lines).toEqual(
        CORPUS_TEXTS.map(() => ({
          level: 'warn',
          msg: 'desk external prose dropped because sanitising failed',
          attributes: { kind: 'issue_title', code: 'sanitize_failed' },
        })),
      );
      expect(corpusHits(JSON.stringify(lines))).toEqual([]);
    },
  );

  test.concurrent('a model request built from sanitised issue text carries no corpus entry', async () => {
    const api = createFakeMessagesApi([
      { kind: 'message', content: [text('ok')], stopReason: 'end_turn', usage: { input: 10, output: 1 } },
    ]);
    const scope = createScope({ presets: [preset(anthropicTransport, api.client)] });
    try {
      const redact = (await scope.resolve(redactUtility)).forProfile('healthcare-de');
      const transport = await scope.resolve(anthropicTransport);
      if (transport === null) throw new Error('preset transport missing');
      const prose: ExternalProseDeps = { redact, log: silentLog };
      const pull = corpusPullRequest(RECOGNISED_CORPUS);
      const quoted = JSON.stringify({
        title: sanitizedText(prose, 'issue_title', pull.title),
        labels: RECOGNISED_CORPUS.map((entry) => sanitizedText(prose, 'label', entry)),
      });

      await transport.messages
        .stream({ model: 'claude-opus-5-5', max_tokens: 16, messages: [{ role: 'user', content: quoted }] })
        .finalMessage();

      const sent = JSON.stringify(api.requests);
      expect(api.requests).toHaveLength(1);
      expect(corpusHits(JSON.stringify(pull))).not.toEqual([]);
      expect(corpusHits(sent)).toEqual([]);
      expect(sent).toContain('<kvnr>');
    } finally {
      await scope.dispose();
    }
  });
});
