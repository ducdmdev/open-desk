import type { WebSource } from '@desk/http/static.ts';
import { createWebApp } from '@desk/http/web-app.ts';
import { describe, expect, test } from 'vitest';

const INDEX = '<!doctype html><html><body><div id="root"></div></body></html>';

function memorySource(files: Record<string, string>): WebSource {
  return {
    async read(relativePath) {
      const body = files[relativePath];
      return body === undefined ? null : new TextEncoder().encode(body);
    },
  };
}

describe('the web server app', () => {
  test.concurrent('answers its own /health with its name and version while the UI is built', async () => {
    const app = createWebApp({ version: '1.2.3', source: memorySource({ 'index.html': INDEX }) });

    const response = await app.request('/health');

    expect([response.status, await response.json()]).toEqual([200, { ok: true, name: 'desk-web', version: '1.2.3' }]);
  });

  test.concurrent('answers its version at /health/version, also while /health is 503', async ({ expect }) => {
    const app = createWebApp({ version: '1.2.3', source: memorySource({}) });

    const version = await app.request('/health/version');

    expect((await app.request('/health')).status).toBe(503);
    expect([version.status, await version.json()]).toEqual([200, { version: '1.2.3' }]);
  });

  test.concurrent('/health is 503 and the UI says it is not built when index.html is missing', async () => {
    const app = createWebApp({ version: '1.2.3', source: memorySource({}) });

    const health = await app.request('/health');
    const page = await app.request('/board');

    expect([health.status, await health.json()]).toEqual([503, { ok: false, name: 'desk-web', version: '1.2.3' }]);
    expect([page.status, await page.json()]).toEqual([404, { error: 'web_not_built' }]);
  });

  test.concurrent('serves the SPA with its CSP and leaves /api/* and /mcp to the backend as 404 JSON', async () => {
    const app = createWebApp({ version: '1.2.3', source: memorySource({ 'index.html': INDEX }) });

    const page = await app.request('/tickets/DESK-1');
    const api = await app.request('/api/x');
    const mcp = await app.request('/mcp', { method: 'POST' });

    expect([page.status, await page.text()]).toEqual([200, INDEX]);
    expect(page.headers.get('content-security-policy')).toContain("default-src 'self'");
    expect([api.status, await api.json()]).toEqual([404, { error: 'not_found' }]);
    expect([mcp.status, await mcp.json()]).toEqual([404, { error: 'not_found' }]);
  });

  test.concurrent(
    'an encoded spelling of /api or /mcp is a 404 JSON too, so a mis-routed API call never gets the index page',
    async () => {
      const app = createWebApp({ version: '1.2.3', source: memorySource({ 'index.html': INDEX }) });

      for (const path of ['/%61pi/me', '/api%2fme', '/%6Dcp']) {
        const response = await app.request(path);

        expect([path, response.status, await response.json()]).toEqual([path, 404, { error: 'not_found' }]);
      }
    },
  );

  test.concurrent(
    'a reserved prefix is a 404 JSON in any letter case, including /Health, and /apifoo is the SPA',
    async () => {
      const app = createWebApp({ version: '1.2.3', source: memorySource({ 'index.html': INDEX }) });

      for (const path of ['/API/me', '/Api/me', '/MCP', '/Health', '/%41PI/me']) {
        const response = await app.request(path);

        expect([path, response.status, await response.json()]).toEqual([path, 404, { error: 'not_found' }]);
      }
      for (const path of ['/apifoo', '/API-docs']) {
        const response = await app.request(path);

        expect([path, response.status, await response.text()]).toEqual([path, 200, INDEX]);
      }
    },
  );
});
