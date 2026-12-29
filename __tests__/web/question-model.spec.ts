import { brokenVoice as broken } from '@tests/fixtures/voice-rules.ts';
import {
  type Aim,
  aimFrom,
  answeredNote,
  answerLabel,
  askedOf,
  askerOf,
  asksReader,
  firstWords,
  moreQuestions,
  orderedForReader,
  questionFor,
  storedAim,
  targetOf,
  withAnswer,
  yourAnswerCameLate,
} from '@web/question-model.ts';
import { describe, test } from 'vitest';
import { errorTicket, hoursAgo } from './story-world.ts';

const ALICE = { userId: 'u-alice', handle: 'alice', name: 'Alice Novak' };
const BOB = { userId: 'u-bob', handle: 'bob', name: 'Bob Miller' };
const DANA = { userId: 'u-dana', handle: 'dana', name: 'Dana Fischer' };

const asked = (id: string, hours: number, by = ALICE, to: typeof ALICE | null = by) => ({
  id,
  text: `What about ${id}?`,
  by,
  for: to,
  at: hoursAgo(hours),
});

const answer = (by = DANA, via: 'ui' | 'mcp' = 'ui') => ({ id: 'a1', text: 'Yes.', by, via, at: hoursAgo(1) });

const holds = (...ids: string[]) => ({ assignees: ids.map((id) => ({ id, handle: id.slice(2) })) });

describe('who a question is for', () => {
  test.concurrent('is the person asked, or whoever has the ticket when nobody is left to ask', ({ expect }) => {
    const toDana = asked('q1', 2, ALICE, DANA);
    const toNobody = asked('q2', 2, BOB, null);

    expect(asksReader(toDana, holds('u-alice'), 'u-dana')).toBe(true);
    expect(asksReader(toDana, holds('u-alice'), 'u-alice')).toBe(false);
    expect(asksReader(toNobody, holds('u-bob', 'u-alice'), 'u-alice')).toBe(true);
    expect(asksReader(toNobody, holds('u-bob'), 'u-alice')).toBe(false);
    expect(asksReader(toNobody, holds(), 'u-alice')).toBe(false);
  });

  test.concurrent('picks the question of a row only for its reader', ({ expect }) => {
    const question = { ...asked('q1', 2, BOB, ALICE), textCut: false };

    expect(questionFor({ question, ...holds() }, 'u-alice')).toBe(question);
    expect(questionFor({ question, ...holds() }, 'u-dana')).toBeNull();
    expect(questionFor({ question: null, ...holds('u-alice') }, 'u-alice')).toBeNull();
  });
});

describe('the words of a question', () => {
  test.concurrent('name the AI client that asked, and the person when it is not for its own', ({ expect }) => {
    expect([askerOf(asked('q', 1, ALICE), 'u-alice'), askerOf(asked('q', 1, BOB), 'u-alice')]).toEqual([
      'Your AI',
      "Bob's AI",
    ]);
    expect(
      [
        asked('q', 1, ALICE),
        asked('q', 1, BOB),
        asked('q', 1, BOB, ALICE),
        asked('q', 1, BOB, DANA),
        asked('q', 1, ALICE, DANA),
        asked('q', 1, BOB, null),
      ].map((question) => askedOf(question, 'u-alice')),
    ).toEqual([
      'Your AI asks',
      "Bob's AI asks",
      "Bob's AI asks",
      "Bob's AI asks Dana",
      'Your AI asks Dana',
      "Bob's AI asks",
    ]);
  });

  test.concurrent('say in the box whose AI client the answer is for', ({ expect }) => {
    expect([answerLabel(asked('q', 1, ALICE), 'u-alice'), answerLabel(asked('q', 1, BOB), 'u-alice')]).toEqual([
      'Answer your AI',
      "Answer Bob's AI",
    ]);
  });

  test.concurrent('count the other open questions of a ticket, and say nothing for 1', ({ expect }) => {
    expect([moreQuestions(0), moreQuestions(1), moreQuestions(2), moreQuestions(3)]).toEqual([
      null,
      null,
      '1 more question',
      '2 more questions',
    ]);
  });

  test.concurrent('quote the first words of a long question', ({ expect }) => {
    expect(firstWords('May the kiosk print\n  the receipt twice?')).toBe('May the kiosk print the receipt twice?');
    expect(firstWords('The mail server refuses addresses with a plus sign. Should the shop refuse them too?')).toBe(
      'The mail server refuses addresses with a plus…',
    );
    expect(firstWords('Should the shop refuse an address with a plus sign, or not?')).toBe(
      'Should the shop refuse an address with a…',
    );
    expect(firstWords('x'.repeat(90))).toBe(`${'x'.repeat(60)}…`);
    expect(firstWords('**Drop** the `voucher` column?')).toBe('Drop the voucher column?');
  });

  test.concurrent('say who was first, a person, their AI client or the reader', ({ expect }) => {
    const firsts = [answer(DANA), answer(DANA, 'mcp'), answer(ALICE, 'mcp'), answer(ALICE), undefined];
    const notes = firsts.map((first) => answeredNote(first, 'u-alice'));
    const late = firsts.map((first) => yourAnswerCameLate(first, 'u-alice'));

    expect(notes).toEqual([
      'Dana answered first.',
      "Dana's AI answered first.",
      'Your AI answered first.',
      'You answered first.',
      'Somebody answered first.',
    ]);
    expect(late).toEqual([
      'Dana answered first. Yours is there too.',
      "Dana's AI answered first. Yours is there too.",
      'Your AI answered first. Yours is there too.',
      'You answered first. Both are there.',
      'Somebody answered first. Yours is there too.',
    ]);
    expect([...notes, ...late].flatMap(broken)).toEqual([]);
  });
});

describe('several open questions', () => {
  test.concurrent('stand with the oldest one for the reader first', ({ expect }) => {
    const newestFirst = [asked('q4', 1, BOB, ALICE), asked('q3', 2, ALICE, DANA), asked('q2', 3, BOB, ALICE)];
    const all = [...newestFirst, asked('q1', 4, DANA, DANA)];

    expect(orderedForReader(all, holds(), 'u-alice').map((question) => question.id)).toEqual(['q2', 'q4', 'q1', 'q3']);
  });
});

describe('what the box answers', () => {
  const open = [asked('mine', 3, BOB, ALICE), asked('other', 5, BOB, DANA)];
  const answered = [{ ...asked('done', 9, BOB, ALICE), answers: [answer()] }];
  const of = (aim: Aim, picked: string | null = null) =>
    targetOf({ aim, picked, open, answered, ticket: holds(), meId: 'u-alice' })?.id ?? null;

  test.concurrent("is the reader's oldest question, or the one they chose", ({ expect }) => {
    expect(of(undefined)).toBe('mine');
    expect(of(undefined, 'other')).toBe('other');
    expect(of(undefined, 'gone')).toBe('mine');
  });

  test.concurrent('stays what it was while a text stands in the box', ({ expect }) => {
    expect(of(null)).toBeNull();
    expect(of('other')).toBe('other');
    expect(of('done', 'other')).toBe('done');
    expect(of('gone')).toBeNull();
  });

  test.concurrent('is nothing without a question for the reader', ({ expect }) => {
    const theirs = [asked('other', 5, BOB, DANA)];

    expect(
      targetOf({ aim: undefined, picked: null, open: theirs, answered: [], ticket: holds(), meId: 'u-alice' }),
    ).toBe(null);
  });

  test.concurrent('is kept with the draft, a comment as its own word', ({ expect }) => {
    expect([undefined, null, 'q1'].map((aim) => storedAim(aim))).toEqual(['', 'comment', 'q1']);
    expect(['', 'comment', 'q1'].map(aimFrom)).toEqual([undefined, null, 'q1']);
  });
});

describe('an answer that is just sent', () => {
  test.concurrent('closes its question before the desk is read again', ({ expect }) => {
    const ticket = errorTicket({
      questions: { open: [asked('q2', 1, BOB, ALICE), asked('q1', 2, ALICE)], answered: [] },
      question: { ...asked('q1', 2, ALICE), textCut: false },
      openQuestions: 2,
    });

    const after = withAnswer(ticket, 'q1', answer(ALICE), 'u-alice');

    expect(after.questions?.open.map((question) => question.id)).toEqual(['q2']);
    expect(after.questions?.answered.map((question) => [question.id, question.answers.length])).toEqual([['q1', 1]]);
    expect([after.question?.id, after.openQuestions]).toEqual(['q2', 1]);
    expect(withAnswer(ticket, 'gone', answer(), 'u-alice')).toBe(ticket);
  });
});
