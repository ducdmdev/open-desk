import { FREE_TEXT_HINTS, freeTextGate, strictFreeTextGate } from '@desk/utilities/free-text-gate.ts';
import { redactUtility } from '@desk/utilities/redact.ts';
import { createScope } from '@pumped-fn/lite';
import {
  GATE_ALLOWED_CORPUS,
  GATE_BYPASSES_F01,
  GATE_BYPASSES_R02,
  GATE_RESIDUAL_LIMITS,
  ZERO_WIDTH_SPACE,
} from '@tests/fixtures/free-text-gate-corpus.ts';
import { brokenVoice } from '@tests/fixtures/voice-rules.ts';
import { describe, expect, test } from 'vitest';

async function redactor() {
  const scope = createScope();
  try {
    return (await scope.resolve(redactUtility)).forProfile('healthcare-de');
  } finally {
    await scope.dispose();
  }
}

describe('what a refused text says', () => {
  test.concurrent('keeps the voice of the desk', () => {
    expect(Object.values(FREE_TEXT_HINTS).flatMap(brokenVoice)).toEqual([]);
  });
});

describe('free-text gate bypasses', () => {
  test.concurrent.each(GATE_BYPASSES_F01)('refuses %s as %s', async (_name, text, rule) => {
    const redact = await redactor();
    expect(freeTextGate(redact, text, [])).toEqual({ ok: false, rule });
    expect(strictFreeTextGate(redact, text, [])).toEqual({ ok: false, rule });
  });

  test.concurrent('a zero-width space inside a word does not hide a stored evidence phrase', async () => {
    const redact = await redactor();
    const evidence = ['Lock timeout'];
    expect(freeTextGate(redact, 'the worker hit lock timeout again', evidence)).toEqual({
      ok: false,
      rule: 'evidence_overlap',
    });
    expect(freeTextGate(redact, `the worker hit lo${ZERO_WIDTH_SPACE}ck timeout again`, evidence)).toEqual({
      ok: false,
      rule: 'evidence_overlap',
    });
    expect(freeTextGate(redact, `the worker hit lock timeout again`, [`Lo${ZERO_WIDTH_SPACE}ck timeout`])).toEqual({
      ok: false,
      rule: 'evidence_overlap',
    });
  });

  test.concurrent('text made only of invisible characters is empty', async () => {
    const redact = await redactor();
    expect(freeTextGate(redact, `${ZERO_WIDTH_SPACE}${ZERO_WIDTH_SPACE}`, [])).toEqual({ ok: false, rule: 'empty' });
  });

  test.concurrent.each(GATE_ALLOWED_CORPUS)('keeps passing %s', async (_name, text) => {
    const redact = await redactor();
    expect(freeTextGate(redact, text, [])).toEqual({ ok: true });
  });

  test.concurrent.each(GATE_RESIDUAL_LIMITS)('RESIDUAL LIMIT: %s still passes the gate', async (_name, text) => {
    const redact = await redactor();
    expect(freeTextGate(redact, text, [])).toEqual({ ok: true });
  });
});

describe('free-text gate line breaks, typographic quotes and more dates', () => {
  test.concurrent.each(GATE_BYPASSES_R02)('refuses %s as %s', async (_name, text, rule) => {
    const redact = await redactor();
    expect(freeTextGate(redact, text, [])).toEqual({ ok: false, rule });
    expect(strictFreeTextGate(redact, text, [])).toEqual({ ok: false, rule });
  });

  test.concurrent.each([
    ['an apostrophe written as a typographic quote', 'It’s the worker’s retry that fails.'],
    ['a one-word typographic quote', 'The “export” button fails after 3 retries.'],
    ['numbers on separate lines that stay short', 'Retried\n12\n34\nms later.'],
    ['a numbered list', '1. open the page\n2. press the button\n3. read the error'],
    ['a month name next to words', 'The deploy in mai stays green, as does mars and julio.'],
  ])('keeps passing %s', async (_name, text) => {
    const redact = await redactor();
    expect(freeTextGate(redact, text, [])).toEqual({ ok: true });
  });
});

describe('free-text gate hex ids', () => {
  test.concurrent.each([
    ['a trace id in lower case', 'Trace 6bf92f3577b34da6a3ce929d0e0e4738 fails.'],
    ['a span id', 'Span 10f067aa0ba902b8 shows the retry.'],
    ['a trace id in upper case', 'Trace 6BF92F3577B34DA6A3CE929D0E0E4738 fails.'],
    ['a long run of letters a to f ending in one digit', `Pasted ${'a'.repeat(30)}1 by mistake.`],
  ])('still refuses %s as hex_id', async (_name, text) => {
    const redact = await redactor();
    expect(freeTextGate(redact, text, [])).toEqual({ ok: false, rule: 'hex_id' });
  });

  test.concurrent.each([
    ['a run of one letter', `Pasted ${'a'.repeat(199)} by mistake.`],
    ['a long word made of the letters a to f', 'The token deadbeefdeadbeefdeadbeef is not an id.'],
  ])('lets %s pass', async (_name, text) => {
    const redact = await redactor();
    expect(freeTextGate(redact, text, [])).toEqual({ ok: true });
  });
});

describe('free-text gate list lines after punctuation', () => {
  const desk = { ignoreLeadingListMarker: true };

  test.concurrent.each([
    ['a colon then a dash bullet', 'Criteria:\n- Login works'],
    ['a full stop then a numbered parenthesis', 'The form is shown.\n2) Login works'],
    ['an exclamation mark then a dash bullet', 'Heads up!\n- Login works'],
    ['a question mark then a numbered parenthesis', 'Does it load?\n2) Login works'],
    ['a semicolon then a dash bullet', 'Criteria;\n- Login works'],
    ['a line break written as CRLF', 'Criteria:\r\n- Login works'],
    ['a blank line before the bullet', 'Criteria:\n\n- Login works'],
    ['an indented bullet', 'Criteria:\n  - Login works'],
    ['white space before the line break', 'Criteria: \n- Login works'],
    [
      'a bullet after a bullet that ends in a full stop',
      'The form shows:\n- Required fields are marked.\n- Errors are shown',
    ],
    ['a star bullet after a colon', 'Criteria:\n* Login works'],
    ['a numbered dot after a colon', 'Criteria:\n1. Login works'],
  ])('lets %s start a new sentence', async (_name, text) => {
    const redact = await redactor();
    expect(freeTextGate(redact, text, [], desk)).toEqual({ ok: true });
  });

  test.concurrent.each([
    [
      'a capitalised word at the end of the bullet, with its full stop',
      'Criteria:\n- Login works for Anna.',
      'proper_noun',
    ],
    ['a capitalised word at the end of the bullet', 'Criteria:\n- Login works for Anna', 'proper_noun'],
    ['a capitalised word in a later bullet', 'Criteria:\n- Login works\n- Reported by Anna', 'proper_noun'],
    ['a dash on the same line as the colon', 'Criteria: - Anna arrived', 'proper_noun'],
    ['inline code before a dash that is no marker', 'Criteria:\n`label` - Anna arrived', 'proper_noun'],
    ['a name after inline code at the start of a bullet', 'Criteria:\n- `label` Anna arrived', 'proper_noun'],
    ['a hyphenated name later in a bullet', 'Criteria:\n- Login was reported by Mary-Ann', 'proper_noun'],
    ['a mixed-case name later in a bullet', 'Criteria:\n- Login shows an error for McDonald', 'proper_noun'],
    [
      'a surname with both shapes later in a bullet',
      'Criteria:\n- Login shows an error for MacDonald-Smith',
      'proper_noun',
    ],
    ['a number long enough to be an identifier after a colon', 'Criteria:\n123456) item', 'digit_run'],
  ] as const)('still refuses %s', async (_name, text, rule) => {
    const redact = await redactor();
    expect(freeTextGate(redact, text, [], desk)).toEqual({ ok: false, rule });
  });

  test.concurrent.each([
    ['a dash bullet with a capitalised first word', 'Criteria:\n- Login works'],
    ['a dash bullet that starts with a name', 'Criteria:\n- Anna arrived'],
  ])('keeps refusing %s without the desk option', async (_name, text) => {
    const redact = await redactor();
    expect(freeTextGate(redact, text, [])).toEqual({ ok: false, rule: 'proper_noun' });
    expect(strictFreeTextGate(redact, text, [])).toEqual({ ok: false, rule: 'proper_noun' });
  });

  test.concurrent('a sentence that ends in a capitalised word and a full stop is refused in every mode', async () => {
    const redact = await redactor();
    const text = 'The export was reported by Anna.';
    expect(freeTextGate(redact, text, [])).toEqual({ ok: false, rule: 'proper_noun' });
    expect(freeTextGate(redact, text, [], desk)).toEqual({ ok: false, rule: 'proper_noun' });
  });
});

describe('free-text gate names in the desk reading', () => {
  const desk = { ignoreLeadingListMarker: true };

  test.concurrent.each([
    ['a hyphenated name followed by a full stop', 'The visit was reported by Jean-Luc.'],
    ['an unquoted PascalCase identifier', 'The page renders NewTicketDialog twice'],
    ['a name touching the end of inline code', 'The visit shows `label`Anna'],
    ['a name touching the start of inline code', 'The visit shows Anna`label`'],
    ['a backtick run that never closes with a run of the same length', 'The page renders ``NewTicketDialog` twice'],
  ])('refuses %s with the desk option', async (_name, text) => {
    const redact = await redactor();
    expect(freeTextGate(redact, text, [], desk)).toEqual({ ok: false, rule: 'proper_noun' });
  });

  test.concurrent.each([
    ['an error code with a hyphen and an underscore', 'The flow answers ORDERS-UPDATE_ERROR after a retry'],
    ['known technical names', 'The flow is typed in TypeScript and JavaScript, runs on GitHub, and reads PostgreSQL'],
    [
      'technical names that only the desk check knows',
      'The page uses WebSocket updates and OpenTelemetry spans in DevTools',
    ],
    ['http header names', 'The reply has no Content-Type header and the request sends If-None-Match and X-Request-Id'],
    [
      'http headers the desk itself sends',
      'The reply carries Content-Security-Policy, Referrer-Policy, X-Frame-Options, X-Content-Type-Options, Strict-Transport-Security and Permissions-Policy',
    ],
    [
      'http headers the desk itself reads',
      'The request sends Authorization, Origin and MCP-Protocol-Version, and the reply has Location, Link and X-RateLimit-Remaining',
    ],
    ['a hyphenated compound of a technical name', 'The build is GitHub-hosted and TypeScript-only'],
    ['a camel-case identifier', 'The page calls useState twice'],
    ['an identifier in backticks', 'The page renders `NewTicketDialog` twice'],
    ['an identifier in double backticks', 'The page renders ``NewTicketDialog`` twice'],
    ['a hyphenated word in lower case', 'The reply is read-only and well-formed'],
  ])('keeps accepting %s', async (_name, text) => {
    const redact = await redactor();
    expect(freeTextGate(redact, text, [], desk)).toEqual({ ok: true });
    expect(freeTextGate(redact, `Criteria:\n- ${text}`, [], desk)).toEqual({ ok: true });
  });

  test.concurrent('a technical name that only the desk check knows does not open the strict gate', async () => {
    const redact = await redactor();
    expect(strictFreeTextGate(redact, 'the WebSocket message showed the name max mustermann', [])).toEqual({
      ok: false,
      rule: 'proper_noun',
    });
  });
});

describe('free-text gate: a bullet is never looser than the same line alone', () => {
  const desk = { ignoreLeadingListMarker: true };
  const SAMPLE_LINES = [
    'Login works for Anna',
    'Login works for Anna.',
    'Login works for Anna Kowalski',
    'Reported by Anna, then Login fails',
    'First do this. Then Anna calls',
    'Retry: Login works for Anna',
    'Login works\nFor Anna',
    '`label` - Anna arrived',
    'The visit shows `label`Anna',
    'The visit shows Anna`label`',
    'The form shows Required fields',
    'ORDERS-UPDATE_ERROR hits Anna',
    'The visit was reported by Mary-Ann',
    'The visit was reported by McDonald',
    'The visit was reported by MacDonald-Smith',
    'The page renders NewTicketDialog twice',
    'The page renders ``NewTicketDialog` twice',
    'The record 12.04.1980 fails',
    'The record 123456789 fails',
    'Mail anna.test@example.org about it',
    'See "Anna Kowalski" in the list',
    'The OAuth error omits the Content-Security-Policy header',
    'The page renders ``NewTicketDialog`` twice',
    'Displayed value is `Anna` `Kowalski`',
    'Selected recipient: Anna',
    'Export shows display_Anna',
  ];

  test.concurrent(
    'every sample line the default gate refuses is refused on its own line, after a dash and after a numbered marker',
    async () => {
      const redact = await redactor();
      const refusedAlone = SAMPLE_LINES.filter((line) => !freeTextGate(redact, line, []).ok);
      expect(refusedAlone.length).toBeGreaterThanOrEqual(15);
      for (const line of refusedAlone) {
        for (const marker of ['', '- ', '1) ']) {
          const text = `Criteria:\n${marker}${line}`;
          expect(freeTextGate(redact, text, [], desk).ok, JSON.stringify(text)).toBe(false);
        }
      }
    },
  );
});
