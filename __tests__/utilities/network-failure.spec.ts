import { tellingNames } from '@desk/resources/named-fetch.ts';
import { networkFailureOf } from '@desk/utilities/network-failure.ts';
import { describe, expect, test } from 'vitest';

function failure(code: string, name = 'TypeError'): Error {
  const error = new Error('fetch failed', { cause: Object.assign(new Error('cause'), { code }) });
  error.name = name;
  return error;
}

describe('why a connection failed', () => {
  test.each([
    ['ECONNREFUSED', 'connection_refused'],
    ['ENOTFOUND', 'name_not_found'],
    ['ETIMEDOUT', 'timeout'],
    ['DEPTH_ZERO_SELF_SIGNED_CERT', 'certificate_invalid'],
    ['CERT_HAS_EXPIRED', 'certificate_invalid'],
    ['ECONNRESET', 'network_error'],
  ])('%s is told as %s', (code, expected) => {
    expect(networkFailureOf(failure(code))).toBe(expected);
  });

  test('a time limit is not a refused connection', () => {
    expect(networkFailureOf(failure('x', 'TimeoutError'))).toBe('timeout');
  });

  test('a refusal that is really an unknown name is told as such, without the address', async () => {
    const refused = async () => {
      throw failure('ConnectionRefused');
    };
    const unknown = tellingNames(refused, async () => {
      throw failure('ENOTFOUND');
    });
    const known = tellingNames(refused, async () => undefined);

    const told = await unknown('http://logs.internal.test:9428/x', {}).catch(networkFailureOf);
    const kept = await known('http://logs.internal.test:9428/x', {}).catch(networkFailureOf);

    expect([told, kept]).toEqual(['name_not_found', 'connection_refused']);
  });
});
