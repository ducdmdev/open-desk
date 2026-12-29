import { errorEventKindEnum } from '@desk/database/schemas/fingerprints.ts';
import { ingestSummary, isIngestSummary } from '@desk/domain/ingest-summary.ts';
import { foldText as foldOnServer, queryWords as wordsOnServer } from '@desk/domain/ticket-search.ts';
import { deskDatabaseUrl, deskDb } from '@desk/resources/drizzle.ts';
import { createScope, preset } from '@pumped-fn/lite';
import { DESK_SUMMARIES, WRITTEN_SUMMARIES } from '@tests/fixtures/ingest-summaries.ts';
import { createTestDatabase } from '@tests/foundation.ts';
import type { Ticket } from '@web/api.ts';
import { byRelevance, foldText, holdsWords, queryWords, rankOf } from '@web/text-match.ts';
import { sql } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';

const SAMPLES = [
  '',
  '   ',
  'checkout',
  '  Card   PAYMENT  ',
  'payment by card',
  'of the',
  'the',
  '"card payment"',
  '“payment by card” fails',
  '„zwei Wörter“ und mehr',
  '"card payment',
  'card" "payment',
  '""',
  'Crème brûlée CAFÉ Zoë Ångström İstanbul ß ø',
  'Sørensen ŁÓDŹ Đorđe Æble Œuvre Straße ẞ Þór Işık ØRSTED',
  '100% r_g #1742 SHOP-12',
  'word word WORD',
];

function ticket(fields: Partial<Ticket> = {}): Ticket {
  return {
    id: 't-1',
    key: 'SHOP-12',
    number: 12,
    title: 'GET /checkout: CartError',
    headline: 'The basket could not be read',
    status: { key: 'backlog', name: 'Backlog', category: 'open', color: '#64748b' },
    project: { key: 'SHOP', name: 'Online shop' },
    assignees: [{ id: 'u-bob', handle: 'bob', githubLogin: 'bstern' }],
    assignee: null,
    summary: 'Breaks for guests.',
    component: 'cart-service',
    environments: [],
    labels: ['vip'],
    githubLabels: ['hardware'],
    evidence: {
      excerpt: 'Cannot read the price of crème\n  at readPrice (src/price.ts:4)',
      errorCode: 'CART_FAILED',
      exceptionType: 'TypeError',
      traceIds: [],
    },
    author: { kind: 'github', userId: null, handle: null, githubLogin: 'octocat' },
    githubIssueNumber: 512,
    githubIssueUrl: null,
    githubRepo: 'acme/shop',
    pullRequest: {
      url: 'https://github.com/acme/shop/pull/1742',
      repo: 'acme/shop',
      number: 1742,
      state: 'open',
      headSha: 'abc',
      checks: { verdict: 'success', passed: 1, failed: 0, pending: 0 },
      reviews: { decision: 'none', approvals: 0, changesRequested: 0 },
      closingIssues: [],
    },
    source: 'error',
    createdAt: '2026-11-13T08:00:00.000Z',
    createdBy: 'system',
    ...fields,
  };
}

const holds = (text: string, fields: Partial<Ticket> = {}) => holdsWords(ticket(fields), queryWords(text));

describe('the words of a search, read as the desk reads them', () => {
  test.concurrent.each(SAMPLES)('"%s" gives the same words here and on the server', (sample) => {
    expect(queryWords(sample)).toEqual(wordsOnServer(sample));
    expect(foldText(sample)).toBe(foldOnServer(sample));
  });
});

describe('the letters that no accent explains', () => {
  test.concurrent.each([
    ['Sørensen ØRSTED', 'sorensen orsted'],
    ['Łódź', 'lodz'],
    ['Đorđe', 'dorde'],
    ['Æble Œuvre', 'aeble oeuvre'],
    ['Straße STRAẞE', 'strasse strasse'],
    ['Þór Işık', 'thor isik'],
  ])('fold "%s" to "%s", here and on the server', (typed, folded) => {
    expect(foldText(typed)).toBe(folded);
    expect(foldOnServer(typed)).toBe(folded);
  });
});

describe('the words in a ticket the browser has', () => {
  test.concurrent('are found in what a card, a row and the ticket carry', () => {
    for (const text of [
      'shop-12',
      'cartError',
      'basket',
      'guests',
      'cart-service',
      'vip',
      'hardware',
      'creme',
      'CART_FAILED',
      'typeerror',
      'bob',
      'bstern',
      'octocat',
      '#512',
      '1742',
      'guests basket',
    ]) {
      expect(holds(text), text).toBe(true);
    }
  });

  test.concurrent('are found in the environments of an error, whose sentence of the desk is not searched', () => {
    const error = {
      environments: ['production', 'Staging-2'],
      summary: 'Created by ingest from a log error in shop-backend on production.',
    };

    for (const text of ['production', 'staging-2', 'basket production']) expect(holds(text, error), text).toBe(true);
    expect([holds('ingest', error), holds('dev', error)]).toEqual([false, false]);
  });

  test.concurrent('are all needed, and a number is exact', () => {
    expect(holds('basket invoice')).toBe(false);
    expect(holds('#174')).toBe(false);
    expect(holds('readPrice')).toBe(false);
    expect(holds('price.ts')).toBe(false);
  });

  test.concurrent('rank the key, then keys that begin so, then title and message', () => {
    expect(rankOf(ticket(), 'shop-12')).toBe(0);
    expect(rankOf(ticket(), 'guests shop-12')).toBe(0);
    expect(rankOf(ticket(), 'shop-1')).toBe(1);
    expect(rankOf(ticket(), 'basket price')).toBe(2);
    expect(rankOf(ticket(), 'guests')).toBe(3);
  });

  test.concurrent('order by rank, then by the newest change', () => {
    const list = [
      ticket({ key: 'SHOP-1', summary: 'basket', headline: null, title: 'a', updatedAt: '2026-11-14T08:00:00.000Z' }),
      ticket({ key: 'SHOP-2', title: 'basket', headline: null, updatedAt: '2026-11-12T08:00:00.000Z' }),
      ticket({ key: 'SHOP-3', title: 'basket', headline: null, updatedAt: '2026-11-13T08:00:00.000Z' }),
    ];

    expect(byRelevance(list, 'basket').map((entry) => entry.key)).toEqual(['SHOP-3', 'SHOP-2', 'SHOP-1']);
  });
});

describe("the desk's own sentence, here and on the server", () => {
  const sentences = errorEventKindEnum.enumValues.flatMap((kind) =>
    [false, true].map((pushed) => ingestSummary({ kind, service: 'shop-backend', environment: 'dev', pushed })),
  );
  const desk = [...DESK_SUMMARIES, ...sentences];

  test.concurrent('is the same sentence on both sides, and the one ingest writes', async ({ expect }) => {
    expect([
      ingestSummary({ kind: 'log', service: 'shop-backend', environment: 'production', pushed: false }),
      ingestSummary({ kind: 'span', service: 'shop-backend', environment: 'dev', pushed: false }),
      ingestSummary({ kind: 'log', service: 'shop-api', environment: 'production', pushed: true }),
    ]).toEqual(DESK_SUMMARIES.slice(0, 3));
    const database = await createTestDatabase('empty');
    const scope = createScope({ presets: [preset(deskDatabaseUrl, database.url)] });
    try {
      const db = await scope.resolve(deskDb);
      const read = [];
      for (const summary of [...desk, ...WRITTEN_SUMMARIES]) {
        const [row] = await db.execute<{ known: boolean }>(
          sql`select ${isIngestSummary(sql`${summary}::text`)} as known`,
        );
        read.push({ summary, searched: holds('ingest', { summary }), known: row?.known });
      }
      expect(read).toEqual([
        ...desk.map((summary) => ({ summary, searched: false, known: true })),
        ...WRITTEN_SUMMARIES.map((summary) => ({ summary, searched: true, known: false })),
      ]);
    } finally {
      await scope.dispose();
      await database.dispose();
    }
  });
});
