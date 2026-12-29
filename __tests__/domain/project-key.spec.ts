import { askedAddress } from '@desk/domain/oauth-endpoints.ts';
import { freeProjectKey } from '@desk/domain/project-key.ts';
import { describe, expect, test } from 'vitest';

describe('the key suggested for a project', () => {
  test('is made of the words of the name, at most ten long, with umlauts spelled out', () => {
    expect(freeProjectKey('Mein Laden & Söhne', new Set())).toBe('MEINLADEN');
    expect(freeProjectKey('Online shop', new Set())).toBe('ONLINESHOP');
    expect(freeProjectKey('Überweisungsdienstleister', new Set())).toBe('UEBERWEISU');
  });

  test('is one that is free', () => {
    expect(freeProjectKey('Shop', new Set(['SHOP', 'SHOP2']))).toBe('SHOP3');
  });

  test('is none for a name without two letters', () => {
    expect(freeProjectKey('42 !', new Set())).toBeNull();
  });
});

describe('the address a client asks for', () => {
  test('says the project and whether it only reads', () => {
    expect(askedAddress('https://desk.example.test/mcp?project=shop')).toEqual({ project: 'SHOP', readOnly: false });
    expect(askedAddress('https://desk.example.test/mcp?read_only=true')).toEqual({ project: null, readOnly: true });
    expect(askedAddress('https://desk.example.test/mcp')).toEqual({ project: null, readOnly: false });
    expect(askedAddress('not an address')).toEqual({ project: null, readOnly: false });
  });
});
