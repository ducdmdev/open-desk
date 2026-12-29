import {
  judgeReleaseVersionDocument,
  looksLikeHtml,
  normalizeVersion,
  reportedVersions,
} from '@desk/resources/release-version-document.ts';
import { describe, expect, test } from 'vitest';

const body = (frontend: unknown, backend: unknown) => ({ frontend: { version: frontend }, backend });
const ok = (version: unknown) => ({ version, status: 'ok' });

describe('normalizeVersion', () => {
  test.concurrent('keeps only x.y.z with numbers that have no leading zero', () => {
    expect(normalizeVersion(' v1.116.0 ')).toBe('1.116.0');
    expect(normalizeVersion('0.0.0')).toBe('0.0.0');
    expect(normalizeVersion('1.116.00')).toBeNull();
  });
});

describe('judgeReleaseVersionDocument', () => {
  test.concurrent('the frontend and the backend on one version, in either spelling, are confirmed', () => {
    expect(judgeReleaseVersionDocument(body('1.130.0', ok('1.130.0')))).toEqual({
      kind: 'confirmed',
      version: '1.130.0',
    });
    expect(judgeReleaseVersionDocument(body('v1.130.0', ok(' 1.130.0 ')))).toEqual({
      kind: 'confirmed',
      version: '1.130.0',
    });
  });

  test.concurrent.each([
    [{ version: '1.129.0', status: 'ok' }, 'backend_differs'],
    [{ version: '1.131.0', status: 'ok' }, 'backend_differs'],
    [{ version: 'local', status: 'ok' }, 'backend_not_a_version'],
    [{ version: null, status: 'ok' }, 'backend_not_a_version'],
    [{ version: 1.13, status: 'ok' }, 'backend_not_a_version'],
    [{ version: null, status: 'unreachable' }, 'backend_unreachable'],
    [{ version: '1.130.0', status: 'unreachable' }, 'backend_unreachable'],
    [{ version: null, status: 'unconfigured' }, 'backend_unconfigured'],
  ])('a backend of %j is not confirmed: %s', (backend, code) => {
    expect(judgeReleaseVersionDocument(body('1.130.0', backend))).toEqual({ kind: 'not_confirmed', code });
  });

  test.concurrent.each(['local', '', null, 42, '1.130'])('a frontend version of %j is not a version', (frontend) => {
    expect(judgeReleaseVersionDocument(body(frontend, ok('1.130.0')))).toEqual({ kind: 'frontend_not_a_version' });
  });

  test.concurrent.each([
    ['null', null],
    ['a list', []],
    ['a string', '1.130.0'],
    ['no backend half', { frontend: { version: '1.130.0' } }],
    ['no frontend half', { backend: ok('1.130.0') }],
    ['halves that are strings', { frontend: '1.130.0', backend: '1.130.0' }],
    ['a status it does not report', body('1.130.0', { version: '1.130.0', status: 'degraded' })],
    ['no status', body('1.130.0', { version: '1.130.0' })],
    ['an old config', { appVersion: '1.130.0' }],
  ])('%s is not a release version document', (_label, value) => {
    expect(judgeReleaseVersionDocument(value)).toEqual({ kind: 'not_a_document' });
  });
});

describe('reportedVersions', () => {
  test.concurrent('names what each half reports, whatever the verdict is', () => {
    expect(reportedVersions(body('1.130.0', ok('1.130.0')))).toEqual({ frontend: '1.130.0', backend: '1.130.0' });
    expect(reportedVersions(body('v1.130.0', ok('1.129.0')))).toEqual({ frontend: '1.130.0', backend: '1.129.0' });
    expect(reportedVersions(body('1.130.0', { version: null, status: 'unreachable' }))).toEqual({
      frontend: '1.130.0',
      backend: null,
    });
    expect(reportedVersions(body('1.130.0', { version: '1.130.0', status: 'unreachable' }))).toEqual({
      frontend: '1.130.0',
      backend: null,
    });
    expect(reportedVersions(body('local', ok('1.130.0')))).toEqual({ frontend: null, backend: '1.130.0' });
  });

  test.concurrent('a body that is not a document reports nothing', () => {
    for (const value of [null, [], '1.130.0', { appVersion: '1.130.0' }]) {
      expect(reportedVersions(value)).toEqual({ frontend: null, backend: null });
    }
  });
});

describe('looksLikeHtml', () => {
  test.concurrent('by content type or by the first character of the text', () => {
    expect(looksLikeHtml(new Response('', { headers: { 'content-type': 'Text/HTML; charset=utf-8' } }), '')).toBe(true);
    expect(looksLikeHtml(new Response(''), '  <html>')).toBe(true);
    expect(looksLikeHtml(new Response('', { headers: { 'content-type': 'text/plain' } }), 'maintenance')).toBe(false);
  });
});
