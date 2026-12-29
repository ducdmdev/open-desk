import { freeTextGate, strictFreeTextGate } from '@desk/utilities/free-text-gate.ts';
import { redactUtility } from '@desk/utilities/redact.ts';
import { createScope } from '@pumped-fn/lite';
import { describe, expect, test } from 'vitest';

async function utilities() {
  const scope = createScope();
  try {
    return { redact: (await scope.resolve(redactUtility)).forProfile('healthcare-de') };
  } finally {
    await scope.dispose();
  }
}

describe('freeTextGate', () => {
  const evidence = [
    'lookup failed for <name> because the session store returned nothing for the tenant at all',
    'Lock timeout',
  ];

  test.concurrent.each([
    ['a plain technical sentence', 'The session check compares against the wrong clock.'],
    ['a one-word quote', 'The flow returns "expired" for this branch.'],
    ['a code path with a line', 'See apps/backend/flows/auth-login.ts:41 for the check.'],
    ['three overlapping words', 'The store gave back an empty value for this request.'],
    ['acronyms, tech terms and code spans', 'The NATS reply from Postgres times out while `ZodError` is mapped.'],
    ['the product name at the start of a sentence', 'The open-desk groups both failures into one ticket.'],
    ['the product name inside a sentence', 'The failure repeats in staging and the ticket stays in open-desk.'],
  ])('passes %s', async (_name, text) => {
    const { redact } = await utilities();
    expect(freeTextGate(redact, text, evidence)).toEqual({ ok: true });
  });

  test.concurrent.each([
    ['quoted', 'The log said "patient record locked by admin".'],
    ['quoted', "It printed 'lookup failed badly' twice."],
    ['quoted', 'The query `select from patients` failed.'],
    ['uuid', 'Tenant 0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b fails.'],
    ['digit_run', 'Record 1234567 fails.'],
    ['hex_id', 'Trace 6bf92f3577b34da6a3ce929d0e0e4738 fails.'],
    ['hex_id', 'Span 10f067aa0ba902b8 shows the retry.'],
    ['evidence_overlap', 'The worker hit lock timeout again.'],
    ['date', 'It started on 12.04.2026 in production.'],
    ['date', 'It started on 2026-11-13 in production.'],
    ['email', 'Ask erika@web.de about it.'],
    ['icd_code', 'The diagnosis code E11.9 breaks the parser.'],
    ['icd_code', 'Fails for I10 entries.'],
    ['evidence_overlap', 'It seems the session store returned nothing for the tenant at all times.'],
    ['url_query', 'Open https://example.test/search?q=x to reproduce.'],
    ['mention', 'Ping @ducdosilen about it.'],
    ['markdown_image', 'See ![shot](https://example.test/a.png).'],
    ['proper_noun', 'Herr Erika Mustermann cannot sign in.'],
    ['proper_noun', 'Erika Mustermann'],
    ['proper_noun', 'The component belongs to Erika and fails.'],
    ['evidence_overlap', 'Session store returned nothing for this tenant.'],
    ['empty', '   '],
  ])('fails with rule %s for %j', async (rule, text) => {
    const { redact } = await utilities();
    expect(freeTextGate(redact, text, evidence)).toEqual({ ok: false, rule });
  });
});

describe('freeTextGate and text that names code', () => {
  test.concurrent.each([
    ['a repository path with a file', 'The check in apps/backend/flows/auth-login.ts compares the wrong clock.'],
    ['a path:line', 'It fails at auth-login.ts:41 every time.'],
    ['a path:line in a code span', 'It fails at `apps/backend/flows/auth-login.ts:41`.'],
    ['a directory under a repository root', 'Something in apps/backend breaks sign-in.'],
    ['a docs path', 'See docs/ops for the runbook.'],
    ['a nested path with a dotted package name', 'The module packages/wire-core/src/index.ts rejects it.'],
    ['a link into the repository', 'See https://github.com/acme/shop/blob/main/apps/x/y.ts for it.'],
  ])('lets %s pass', async (_name, text) => {
    const { redact } = await utilities();
    expect(freeTextGate(redact, text, []).ok).toBe(true);
  });

  test.concurrent.each([
    ['plain words', 'The session check probably compares against the wrong clock.'],
    [
      'an operation and an error code in code spans',
      'The `flow.auth-login` span returns `AUTH-LOGIN_SESSION_EXPIRED`.',
    ],
    ['an http route', 'The `/auth/login` route answers with an error.'],
    ['alternatives written with a slash', 'The request and/or the reply is rejected by the read/write guard.'],
    ['a version and a ratio', 'It started with v1.2.3 and fails 3/4 of the time.'],
    ['numbered steps', '1. Sign in. 2. Wait for the session to expire. 3. Sign in again.'],
  ])('keeps %s', async (_name, text) => {
    const { redact } = await utilities();
    expect(freeTextGate(redact, text, [])).toEqual({ ok: true });
  });
});

describe('freeTextGate with ignoreLeadingListMarker', () => {
  test.concurrent.each([
    ['a dash bullet', '- Merged by the team'],
    ['a numbered parenthesis', '2) Merged by the team'],
  ])('lets %s start the first sentence', async (_name, text) => {
    const { redact } = await utilities();
    expect(freeTextGate(redact, text, [])).toEqual({ ok: false, rule: 'proper_noun' });
    expect(freeTextGate(redact, text, [], { ignoreLeadingListMarker: true })).toEqual({ ok: true });
  });

  test.concurrent.each([
    ['a capitalised word after the marker and the first word', '- Merged by Anna'],
    ['a number long enough to be an identifier that reads like a marker', '123456. Merged by the team'],
    ['the same number with a parenthesis', '1234567) Merged by the team'],
    ['an identifier after a bullet', '- 12345678 is the record'],
  ])('still refuses %s', async (_name, text) => {
    const { redact } = await utilities();
    const verdict = freeTextGate(redact, text, [], { ignoreLeadingListMarker: true });
    expect(verdict.ok).toBe(false);
  });

  test.concurrent('names the digit run, not the marker, for an identifier that reads like a marker', async () => {
    const { redact } = await utilities();
    expect(freeTextGate(redact, '123456. Merged by the team', [], { ignoreLeadingListMarker: true })).toEqual({
      ok: false,
      rule: 'digit_run',
    });
  });
});

describe('strictFreeTextGate', () => {
  test.concurrent.each([
    'fix(desk): create the bucket on start',
    'map PATIENT-GET_NOT_FOUND to an empty result in the flow',
    'retry the reply when Postgres times out',
  ])('passes %j', async (text) => {
    const { redact } = await utilities();
    expect(strictFreeTextGate(redact, text, [])).toEqual({ ok: true });
  });

  test.concurrent.each([
    'Mustermann: fix billing',
    'Erika fixed the flow',
    'fix billing for MUSTERMANN',
    'fix for Hans-Jürgen',
  ])('refuses a capitalised word anywhere, the first one included: %j', async (text) => {
    const { redact } = await utilities();
    expect(strictFreeTextGate(redact, text, [])).toEqual({ ok: false, rule: 'proper_noun' });
  });
});
