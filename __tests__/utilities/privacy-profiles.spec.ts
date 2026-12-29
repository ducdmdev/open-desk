import { PRIVACY_PROFILES, type RedactUtility, redactUtility } from '@desk/utilities/redact.ts';
import { createScope } from '@pumped-fn/lite';
import { HIDDEN_MESSAGES, ORDINARY_MESSAGES } from '@tests/fixtures/privacy-corpus.ts';
import { describe, expect, test } from 'vitest';

async function withRedact(run: (redact: RedactUtility) => void): Promise<void> {
  const scope = createScope({});
  try {
    run(await scope.resolve(redactUtility));
  } finally {
    void scope.dispose();
  }
}

const LONG_RUN = /[0-9a-f]{32,}|sha(?:256|512)[-:]/i;

describe('the standard profile', () => {
  test.concurrent('is tried against at least 60 ordinary messages and 40 with something to hide', () => {
    expect(new Set(ORDINARY_MESSAGES).size).toBeGreaterThanOrEqual(60);
    expect(new Set(HIDDEN_MESSAGES.map((fixture) => fixture.input)).size).toBeGreaterThanOrEqual(40);
    for (const named of [
      "Unexpected token: '}'",
      'token: expired',
      'password: required',
      'Invalid token = null',
      'connect ECONNREFUSED 10.0.0.12:5432',
      'order 1734856123456 not found',
    ]) {
      expect(ORDINARY_MESSAGES).toContain(named);
    }
  });

  test.concurrent.each(ORDINARY_MESSAGES)('leaves %s as it is', async (message) => {
    await withRedact((redact) => {
      const rules = redact.forProfile('standard');

      expect(rules.redactText(message)).toBe(message);
      expect(rules.isClean(message)).toBe(true);
      expect(rules.gate(message)).toEqual({ ok: true });
    });
  });

  test.concurrent.each(HIDDEN_MESSAGES)('hides what has to be hidden in $input', async ({ input, expected }) => {
    await withRedact((redact) => {
      const rules = redact.forProfile('standard');

      expect(rules.redactText(input)).toBe(expected);
      expect(rules.redactText(expected)).toBe(expected);
      expect(rules.isClean(input)).toBe(false);
    });
  });

  test.concurrent('sends the model an ordinary message unchanged unless it holds a long random run', async () => {
    await withRedact((redact) => {
      const rules = redact.forProfile('standard');

      const changed = ORDINARY_MESSAGES.filter((message) => rules.modelMessage(message) !== message);

      expect(changed.every((message) => LONG_RUN.test(message))).toBe(true);
    });
  });

  test.concurrent.each([
    ['a password', 'login with password=hunter2', 'secret'],
    ['an IBAN', 'pay to DE89370400440532013000', 'iban'],
    ['a card number', 'paid with 4111 1111 1111 1111', 'card'],
  ] as const)('refuses a typed text with %s', async (_name, text, rule) => {
    await withRedact((redact) => {
      expect(redact.forProfile('standard').gate(text)).toEqual({ ok: false, rule });
    });
  });

  test.concurrent.each([
    ['a name and an e-mail address', 'Anna Schmidt (anna@example.com) cannot sign in'],
    ['a phone number and a date of birth', 'Call +49 176 12345678 about 12.04.1980'],
    ['an IBAN whose check digits are wrong', 'pay to DE88370400440532013000'],
    ['a number that fails the Luhn sum', 'order 4111111111111112'],
    ['a valid Luhn sum with no issuer prefix', 'order 1111111111111117'],
  ] as const)('accepts a typed text with %s', async (_name, text) => {
    await withRedact((redact) => {
      expect(redact.forProfile('standard').gate(text)).toEqual({ ok: true });
    });
  });
});

describe('the three profiles', () => {
  test.concurrent.each(HIDDEN_MESSAGES)('healthcare-de hides all that standard hides in $input', async ({ input }) => {
    await withRedact((redact) => {
      const strict = redact.forProfile('healthcare-de').redactText(input);

      expect(strict).not.toBe(input);
      expect(redact.forProfile('standard').redactText(strict)).toBe(strict);
    });
  });

  test.concurrent.each(HIDDEN_MESSAGES)('healthcare-de refuses $input typed when standard does', async ({ input }) => {
    await withRedact((redact) => {
      if (redact.forProfile('standard').gate(input).ok) return;

      expect(redact.forProfile('healthcare-de').gate(input).ok).toBe(false);
    });
  });

  test.concurrent.each(['{"password":"geheim"}', 'password="geheim" was rejected'])(
    'healthcare-de refuses the quoted secret in %s and sends it nowhere',
    async (text) => {
      await withRedact((redact) => {
        const rules = redact.forProfile('healthcare-de');

        expect(rules.gate(text).ok).toBe(false);
        expect(rules.modelNote(text)).toBeNull();
        expect(rules.keptTitle(text)).toBeNull();
      });
    },
  );

  test.concurrent.each(HIDDEN_MESSAGES)('off hides the secrets of $input and nothing else', async (fixture) => {
    await withRedact((redact) => {
      const rules = redact.forProfile('off');
      const secret = fixture.expected.includes('<secret>');

      expect(rules.redactText(fixture.input)).toBe(secret ? fixture.expected : fixture.input);
      expect(rules.isClean(fixture.input)).toBe(!secret);
      expect(rules.gate(fixture.input)).toEqual(secret ? { ok: false, rule: 'secret' } : { ok: true });
    });
  });

  test.concurrent.each([
    'pay to DE89370400440532013000',
    'paid with 4111 1111 1111 1111',
    'Call +49 176 12345678 or mail anna@example.com',
  ])('off takes the typed text %s', async (text) => {
    await withRedact((redact) => {
      const rules = redact.forProfile('off');

      expect(rules.gate(text)).toEqual({ ok: true });
      expect(rules.redactText(text)).toBe(text);
      expect(rules.keptTitle(text)).toBe(text);
    });
  });

  test.concurrent('off keeps no secret in a title', async () => {
    await withRedact((redact) => {
      expect(redact.forProfile('off').keptTitle('login with password=hunter2 for anna@example.com')).toBe(
        'login with password=<secret> for anna@example.com',
      );
    });
  });

  test.concurrent.each(HIDDEN_MESSAGES.filter((fixture) => fixture.expected.includes('<secret>')))(
    'no profile sends the secret of $input to the model',
    async ({ input }) => {
      await withRedact((redact) => {
        for (const profile of PRIVACY_PROFILES) {
          const rules = redact.forProfile(profile);
          for (const sent of [rules.modelMessage(input), rules.modelNote(input)]) {
            if (sent === null) continue;
            expect(sent, profile).not.toBe(input);
            expect(sent, profile).toContain('<secret>');
          }
        }
      });
    },
  );

  test.concurrent('only healthcare-de asks to confirm that a file holds no personal data', async () => {
    await withRedact((redact) => {
      expect(PRIVACY_PROFILES.map((profile) => redact.forProfile(profile).confirmsPersonalData)).toEqual([
        false,
        false,
        true,
      ]);
    });
  });

  test.concurrent('the strictest of several profiles counts, and no known profile means healthcare-de', async () => {
    await withRedact((redact) => {
      expect(redact.strictestOf(['off', 'standard'])).toBe(redact.forProfile('standard'));
      expect(redact.strictestOf(['standard', 'healthcare-de', 'off'])).toBe(redact.forProfile('healthcare-de'));
      expect(redact.strictestOf(['off'])).toBe(redact.forProfile('off'));
      expect(redact.strictestOf([])).toBe(redact.forProfile('healthcare-de'));
      expect(redact.forProfile(null)).toBe(redact.forProfile('healthcare-de'));
      expect(redact.strictest).toBe(redact.forProfile('healthcare-de'));
    });
  });
});
