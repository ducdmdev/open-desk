import { type RenderableTicket, renderTicketMarkdown } from '@desk/domain/ticket-render.ts';
import { describe, expect, test } from 'vitest';

const TRIAGED: RenderableTicket = {
  key: 'DESK-7',
  title: 'auth.login: session cookie rejected after SSO callback',
  summary: 'Users who sign in through SSO land back on the login page. The session cookie is set but rejected.',
  environments: ['dev', 'staging'],
  evidence: {
    excerpt: 'level=error msg="session invalid" code=AUTH_SESSION_INVALID\n```nested fence```',
    errorCode: 'AUTH_SESSION_INVALID',
    exceptionType: 'ZodError',
    traceIds: ['4bf92f3577b34da6', '00f067aa0ba902b7'],
  },
  suspectedRootCause: 'The callback writes the cookie with SameSite=Strict, so the redirect drops it.',
  component: 'c3-201 http-server',
  severity: 'S2',
  reproduction: '1. Sign in with SSO.\n2. Observe the redirect to /login.',
  expectedResult: 'After the SSO callback the user stays signed in.',
  suggestedFix: 'Write the cookie with SameSite=Lax and add a spec for the callback redirect.',
  confidence: 'medium',
  triageModel: 'claude-opus-5-5',
};

const TRIAGED_MARKDOWN = `# [DESK-7] auth.login: session cookie rejected after SSO callback

## Summary

Users who sign in through SSO land back on the login page. The session cookie is set but rejected.

## Environments & occurrence

| ErrorSource | Environment | First seen | Last seen | Count |
| --- | --- | --- | --- | --- |
| dev | dev | 2026-11-01T10:00:00Z | 2026-11-12T09:30:00Z | 14 |
| staging \\| eu | staging | 2026-11-10T08:00:00Z | 2026-11-12T09:00:00Z | 3 |

## Evidence

- Error code: \`AUTH_SESSION_INVALID\`
- Exception type: \`ZodError\`

\`\`\`\`text
level=error msg="session invalid" code=AUTH_SESSION_INVALID
\`\`\`nested fence\`\`\`
\`\`\`\`

Trace ids:

- [4bf92f3577b34da6](https://jaeger.example/trace/4bf92f3577b34da6)
- [00f067aa0ba902b7](https://jaeger.example/trace/00f067aa0ba902b7)

## Suspected root cause

The callback writes the cookie with SameSite=Strict, so the redirect drops it.

## Affected component

c3-201 http-server

## Severity

S2: feature broken for all users.

## Reproduction hypothesis

1. Sign in with SSO.
2. Observe the redirect to /login.

## Expected result

After the SSO callback the user stays signed in.

## Suggested fix

Write the cookie with SameSite=Lax and add a spec for the callback redirect.

## Confidence

medium

---

fingerprint: \`9f2c\` · model: claude-opus-5-5 · tokens: 18234 · DESK-7
`;

const UNTRIAGED = {
  key: 'DESK-8',
  title: 'Something broke',
  summary: null,
  environments: ['dev'],
  evidence: null,
  suspectedRootCause: null,
  component: null,
  severity: null,
  reproduction: null,
  suggestedFix: null,
  expectedResult: null,
  confidence: null,
  triageModel: null,
};

const UNTRIAGED_MARKDOWN = `# [DESK-8] Something broke

## Summary

_Not set._

## Environments & occurrence

Environments: dev

_No occurrence data._

## Evidence

_No evidence recorded._

## Suspected root cause

_Not set._

## Severity

_Not set._

## Reproduction hypothesis

not derivable from evidence

## Expected result

_Not set._

## Confidence

_Not set._

---

fingerprint: n/a · model: n/a · tokens: n/a · DESK-8
`;

describe('renderTicketMarkdown evidence of a structured ticket', () => {
  test.concurrent('an empty excerpt leaves facts and trace ids without an empty fence or a stray blank line', () => {
    const evidence = {
      excerpt: '',
      errorCode: 'AUTH_SESSION_INVALID',
      exceptionType: 'ZodError',
      traceIds: ['4bf92f3577b34da6', '00f067aa0ba902b7'],
    };

    const markdown = renderTicketMarkdown(
      { ...TRIAGED, evidence },
      { traceLink: (traceId) => `https://jaeger.example/trace/${traceId}` },
    );

    expect(markdown).toContain(
      '## Evidence\n\n- Error code: `AUTH_SESSION_INVALID`\n- Exception type: `ZodError`\n\nTrace ids:\n\n',
    );
    expect(markdown).not.toMatch(/```/);
  });
});

describe('renderTicketMarkdown of a typed ticket', () => {
  const TYPED: RenderableTicket = {
    key: 'DESK-9',
    title: 'Export the list',
    type: 'feature',
    summary: 'Shop staff need the list in a spreadsheet.',
    expectedResult: 'The list can be exported.',
    acceptanceCriteria: '- The export has every row',
    component: null,
    environments: [],
    evidence: null,
    suspectedRootCause: null,
    severity: null,
    reproduction: null,
    suggestedFix: null,
    confidence: null,
    triageModel: null,
  };

  test.concurrent('renders the sections of its template in template order, with a placeholder for an empty one', () => {
    const markdown = renderTicketMarkdown(TYPED, {});

    expect(markdown).toBe(
      [
        '# [DESK-9] Export the list',
        '',
        'Type: Feature',
        '',
        '## Problem or need',
        '',
        'Shop staff need the list in a spreadsheet.',
        '',
        '## Desired outcome',
        '',
        'The list can be exported.',
        '',
        '## Acceptance criteria',
        '',
        '- The export has every row',
        '',
        '## Component',
        '',
        '_Not set._',
        '',
        '---',
        '',
        'DESK-9',
        '',
      ].join('\n'),
    );
  });

  test.concurrent('a ticket with no type keeps the error layout', () => {
    const markdown = renderTicketMarkdown({ ...TYPED, type: null }, {});

    expect(markdown).toContain('## Summary');
    expect(markdown).not.toContain('Type: ');
  });
});

describe('renderTicketMarkdown', () => {
  test.concurrent('renders a triaged ticket in section order', () => {
    const markdown = renderTicketMarkdown(TRIAGED, {
      occurrences: [
        {
          errorSource: 'dev',
          environment: 'dev',
          firstSeen: '2026-11-01T10:00:00Z',
          lastSeen: '2026-11-12T09:30:00Z',
          count: 14,
        },
        {
          errorSource: 'staging | eu',
          environment: 'staging',
          firstSeen: '2026-11-10T08:00:00Z',
          lastSeen: '2026-11-12T09:00:00Z',
          count: 3,
        },
      ],
      fingerprintHash: '9f2c',
      tokens: 18234,
      traceLink: (traceId) => `https://jaeger.example/trace/${traceId}`,
    });

    expect(markdown).toBe(TRIAGED_MARKDOWN);
  });

  test.concurrent('a ticket without a component or a suggested fix has no section for either', () => {
    const markdown = renderTicketMarkdown(
      { ...TRIAGED, suggestedFix: null, component: null },
      { fingerprintHash: '9f2c', tokens: 18234 },
    );

    expect(markdown).toContain('## Suspected root cause\n\nThe callback writes the cookie with SameSite=Strict');
    expect(markdown).not.toContain('Affected component');
    expect(markdown).not.toContain('Suggested fix');
    expect(markdown).toContain('fingerprint: `9f2c` · model: claude-opus-5-5 · tokens: 18234 · DESK-7');
  });

  test.concurrent('fills every section of an untriaged ticket with an explicit placeholder', () => {
    const markdown = renderTicketMarkdown(UNTRIAGED, {});

    expect(markdown).toBe(UNTRIAGED_MARKDOWN);
  });

  test.concurrent('says why there is no analysis where the agent would have written one', () => {
    const markdown = renderTicketMarkdown(UNTRIAGED, { analysisGap: 'the AI agent is off for this project.' });

    const why = '_No analysis: the AI agent is off for this project._';
    for (const section of ['Summary', 'Suspected root cause', 'Expected result']) {
      expect(markdown).toContain(`## ${section}\n\n${why}\n`);
    }
    expect(markdown).toContain('## Severity\n\n_Not set._');
  });
});
