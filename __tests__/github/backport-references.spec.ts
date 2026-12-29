import { backportSearchQuery, bodyCarriesAnyBackport, bodyCarriesBackport } from '@desk/github/backport-references.ts';
import { describe, expect, test } from 'vitest';

const REPO = { owner: 'acme', name: 'shop' };

describe('backport search', () => {
  test.concurrent('the query names the repository and only the number of the pull request', () => {
    expect(backportSearchQuery(REPO, 1234)).toBe('repo:acme/shop is:pr is:merged in:body "Backport of #1234"');
  });

  test.concurrent('a body carries a backport only when a line starts with the exact pull request number', () => {
    const body = (line: string) => `${line}\n\nOriginal title: x`;

    expect(
      bodyCarriesBackport(body('Backport of #12 (https://x, merged into main as abc1234) to `release/1.1.x`.'), 12),
    ).toBe(true);
    expect(bodyCarriesBackport(`Opened by hand.\n${body('Backport of #12 (u)')}`, 12)).toBe(true);
    expect(bodyCarriesBackport(body('Backport of #123 (u)'), 12)).toBe(false);
    expect(bodyCarriesBackport(body('Backport of commit abc123 to `release/1.1.x`.'), 12)).toBe(false);
    expect(bodyCarriesBackport('See Backport of #12 for the original.', 12)).toBe(false);
    expect(bodyCarriesBackport(null, 12)).toBe(false);
  });
});

describe('any backport', () => {
  test.concurrent('a body is a backport when a line starts with Backport of and a pull request number', () => {
    expect(bodyCarriesAnyBackport('Backport of #12 (u) to `release/1.1.x`.\n\nOriginal title: x')).toBe(true);
    expect(bodyCarriesAnyBackport('Opened by hand.\nBackport of #7')).toBe(true);
    expect(bodyCarriesAnyBackport('Backport of commit abc123')).toBe(false);
    expect(bodyCarriesAnyBackport('See Backport of #12 for the original.')).toBe(false);
    expect(bodyCarriesAnyBackport(null)).toBe(false);
  });
});
