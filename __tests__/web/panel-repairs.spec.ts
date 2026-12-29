import { brokenVoice } from '@tests/fixtures/voice-rules.ts';
import type { TicketDetail } from '@web/api.ts';
import { peopleChoices } from '@web/ticket-choices-model.ts';
import { detailsOf, factLines, togetherLists } from '@web/ticket-panel-model.ts';
import { describe, expect, test } from 'vitest';
import { environment, errorTicket, hoursAgo, lifecycle, NOW, PEOPLE, statusOf, WORKFLOW } from './story-world.ts';

const many = (count: number) =>
  Array.from({ length: count }, (_, index) => ({ id: `u-p${index}`, handle: `p${index}` }));

const everyone = many(12).map((person, index) => ({ ...person, name: `Person${index} Last` }));

const said = (assignees: TicketDetail['assignees']) =>
  factLines({
    ticket: errorTicket({ assignees }),
    meId: 'u-alice',
    people: [...everyone, ...Object.values(PEOPLE)],
    step: null,
    now: NOW,
  })[1]
    ?.map((segment) => segment.text)
    .join('');

describe('many people on a ticket', () => {
  const me = { id: 'u-alice', handle: 'alice' };
  const bob = { id: 'u-bob', handle: 'bob' };

  test('are named up to 3, then counted', () => {
    expect(said([me, bob, ...many(1)])).toBe('You, Bob and Person0 are on it.');
    expect(said([bob, me, ...many(8)])).toBe('You, Bob and 8 more are on it.');
    expect(said(many(4))).toBe('Person0, Person1 and 2 more are on it.');
    expect(brokenVoice('You, Bob and 8 more are on it.')).toEqual([]);
  });

  test('can not be more than 10', () => {
    const chosen = many(10).map((person) => person.id);
    const listed = (ids: readonly string[]) =>
      peopleChoices({
        people: everyone.map(({ id, handle, name }) => ({ id, handle, displayName: name })),
        assignees: [],
        chosen: ids,
        lockedOut: [],
        meId: 'u-alice',
      });

    expect(listed(chosen).filter((choice) => choice.off)).toHaveLength(2);
    expect(listed(chosen.slice(1)).filter((choice) => choice.off)).toHaveLength(0);
  });
});

const peer = (key: string, statusKey = 'ready') => ({ key, title: `title of ${key}`, status: statusOf(statusKey) });

describe('the lists below', () => {
  test('call a ticket by the headline of its own page', () => {
    const lists = togetherLists(
      errorTicket({
        grouped: [
          {
            key: 'SHOP-8',
            title: 'orders.addNote: ZodError',
            status: { key: 'ready', name: 'Ready', color: '#000' },
            muted: false,
          },
        ],
        relations: {
          parent: null,
          subTickets: [],
          openSubTicketCount: 0,
          blockedBy: [],
          blocks: [peer('SHOP-30')],
        },
        peerHeadlines: [
          { key: 'SHOP-8', headline: 'invalid_type at order.note' },
          { key: 'SHOP-30', headline: 'The note is lost' },
        ],
      }),
      WORKFLOW,
      NOW,
    );

    expect(lists.flatMap((list) => list.items.map((item) => item.title))).toEqual([
      'invalid_type at order.note',
      'The note is lost',
    ]);
  });

  test('keep what waited for a closed blocker', () => {
    const closed = errorTicket({
      status: statusOf('closed'),
      relations: {
        parent: null,
        subTickets: [],
        openSubTicketCount: 0,
        blockedBy: [],
        blocks: [peer('SHOP-30'), peer('SHOP-31', 'closed')],
      },
    });
    const [waited] = togetherLists(closed, WORKFLOW, NOW);

    expect(waited?.title).toBe('2 tickets waited for this one');
    expect(waited?.items.map((item) => `${item.key} ${item.note}`)).toEqual(['SHOP-30 Ready', 'SHOP-31 Closed']);
    expect(brokenVoice(waited?.title.replace('for this one', 'for it') ?? '')).toEqual([]);
  });
});

describe('the release row of the details', () => {
  const release = (over: Partial<TicketDetail>, cycle = lifecycle()) =>
    detailsOf({
      ticket: errorTicket(over),
      lifecycle: cycle,
      people: Object.values(PEOPLE),
      meId: 'u-alice',
      seesGithub: true,
      now: NOW,
    }).release;
  const chosen = (releaseTracked: boolean) => ({
    releaseTracked: { tracked: releaseTracked, by: 'override' as const, rulePosition: null, note: null },
    releaseTrackingBy: { handle: 'bob', at: '2026-12-03T10:00:00Z' },
  });
  const fixedThere = lifecycle({
    environments: [
      environment('production', {
        enabled: false,
        fixed: { version: '2.15.0', deployedAt: hoursAgo(9), prNumber: null },
      }),
    ],
  });

  test('is there whenever somebody chose', () => {
    expect(release({ status: statusOf('closed'), ...chosen(true) })).toBe(
      'Followed until it is live. Set by Bob, 3 Dec.',
    );
    expect(release(chosen(true), lifecycle({ environments: [] }))).toBe(
      'Followed until it is live. Set by Bob, 3 Dec.',
    );
  });

  test('is there for a closed ticket whose fix was released, also where tracking is off now', () => {
    const followed = { tracked: true, by: 'default' as const, rulePosition: null, note: null };

    expect(release({ status: statusOf('closed'), releaseTracked: followed }, fixedThere)).toBe(
      'Followed until it is live.',
    );
    expect(release({ releaseTracked: followed }, fixedThere)).toBeNull();
  });
});
