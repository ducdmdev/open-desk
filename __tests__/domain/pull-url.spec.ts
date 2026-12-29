import { parseGithubPullUrl } from '@desk/domain/pull-url.ts';
import { describe, expect, test } from 'vitest';

describe('parseGithubPullUrl', () => {
  test.concurrent.each([
    ['https://github.com/acme/shop/pull/9001', 'acme', 'shop', 9001],
    ['https://github.com/acme/shop/pull/9001/', 'acme', 'shop', 9001],
    ['https://github.com/acme/shop/pull/9001/files', 'acme', 'shop', 9001],
    ['https://github.com/acme/shop/pull/9001/commits/abc123', 'acme', 'shop', 9001],
    ['https://github.com/acme/shop/pull/9001?w=1#diff-1', 'acme', 'shop', 9001],
    ['https://GitHub.com/Acme/Shop/pull/9001', 'Acme', 'Shop', 9001],
    ['https://github.com/org.name/re_po-1/pull/1', 'org.name', 're_po-1', 1],
    ['https://github.com/acme/shop/pull/999999999', 'acme', 'shop', 999_999_999],
  ])('%s is a pull request of %s/%s, number %d', (url, owner, repo, number) => {
    expect(parseGithubPullUrl(url)).toEqual({
      owner,
      repo,
      number,
      url: `https://github.com/${owner}/${repo}/pull/${number}`,
    });
  });

  test.concurrent.each([
    'https://github.com/acme/shop/issues/12',
    'https://github.com/acme/shop/pull/0',
    'https://github.com/acme/shop/pull/012',
    'https://github.com/acme/shop/pull/1234567890',
    'https://github.com/acme/shop/pull/',
    'https://github.com/acme/shop/pull/12abc',
    'https://github.com/acme/shop/pull',
    'https://github.com/acme/pull/12',
    'https://github.com/../shop/pull/12',
    'https://github.com/acme/shop/Pull/12',
    'http://github.com/acme/shop/pull/12',
    'https://example.com/acme/shop/pull/12',
    'https://www.github.com/acme/shop/pull/12',
    'https://user@github.com/acme/shop/pull/12',
    'https://github.com:8443/acme/shop/pull/12',
    'ftp://github.com/acme/shop/pull/12',
    'github.com/acme/shop/pull/12',
    '',
  ])('%j is no pull request URL', (url) => {
    expect(parseGithubPullUrl(url)).toBeNull();
  });
});
