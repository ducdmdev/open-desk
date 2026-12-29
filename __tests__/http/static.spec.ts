import { diskWebSource, type WebSource, webRoutes } from '@desk/http/static.ts';
import { describe, expect, test } from 'vitest';

const INDEX = '<!doctype html><html><body><div id="root"></div></body></html>';

function memorySource(files: Record<string, string>): WebSource & { reads: string[] } {
  const reads: string[] = [];
  return {
    reads,
    async read(relativePath) {
      reads.push(relativePath);
      const body = files[relativePath];
      return body === undefined ? null : new TextEncoder().encode(body);
    },
  };
}

describe('static web UI and SPA fallback', () => {
  test.concurrent('serves index.html at / and for client routes such as /tickets/DESK-1', async () => {
    const source = memorySource({ 'index.html': INDEX });
    const app = webRoutes(source);
    for (const path of ['/', '/board', '/tickets/DESK-1', '/login?error=not-allowed']) {
      const response = await app.request(path);
      expect(response.status, path).toBe(200);
      expect(response.headers.get('content-type'), path).toBe('text/html; charset=utf-8');
      expect(response.headers.get('cache-control'), path).toBe('no-cache');
      expect(response.headers.get('x-frame-options'), path).toBe('DENY');
      expect(response.headers.get('content-security-policy'), path).toContain("frame-ancestors 'none'");
      expect(await response.text(), path).toBe(INDEX);
    }
  });

  test.concurrent('serves built assets with their type and an immutable cache', async () => {
    const source = memorySource({ 'index.html': INDEX, 'assets/index-abc123.js': 'console.log(1)' });
    const app = webRoutes(source);
    const response = await app.request('/assets/index-abc123.js');

    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('text/javascript; charset=utf-8');
    expect(response.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
    expect(await response.text()).toBe('console.log(1)');
  });

  test.concurrent('a missing asset is a 404, not the index page', async () => {
    const source = memorySource({ 'index.html': INDEX });
    const app = webRoutes(source);
    const response = await app.request('/assets/gone-123.js');

    expect(response.status).toBe(404);
    expect(await response.text()).not.toBe(INDEX);
  });

  test.concurrent(
    'answers /api/*, /mcp, /health, /oauth/*, /otlp/* and /.well-known/* with 404 JSON and never reads the source',
    async () => {
      const source = memorySource({ 'index.html': INDEX });
      const app = webRoutes(source);
      for (const path of [
        '/api/does-not-exist',
        '/api/me',
        '/mcp',
        '/mcp/anything',
        '/health',
        '/health/deep',
        '/oauth/authorize',
        '/oauth/token',
        '/otlp',
        '/otlp/v1/logs',
        '/.well-known/oauth-authorization-server',
        '/.well-known/oauth-protected-resource/mcp',
      ]) {
        const response = await app.request(path);

        expect([path, response.status, await response.json()]).toEqual([path, 404, { error: 'not_found' }]);
      }
      expect(source.reads).toEqual([]);
    },
  );

  test.concurrent(
    'answers 404 JSON for a reserved path however it is spelled, and never reads the source',
    async () => {
      const source = memorySource({ 'index.html': INDEX });
      const app = webRoutes(source);
      for (const path of [
        '/%61pi/me',
        '/api%2fme',
        '/api%2Fme',
        '/%6Dcp',
        '/%6dcp/anything',
        '/%68ealth',
        '/health%2fdeep',
      ]) {
        const response = await app.request(path);

        expect([path, response.status, await response.json()]).toEqual([path, 404, { error: 'not_found' }]);
      }
      expect(source.reads).toEqual([]);
    },
  );

  test.concurrent('a path that does not decode is a 404 JSON, never the index page', async () => {
    const source = memorySource({ 'index.html': INDEX });
    const app = webRoutes(source);
    for (const path of ['/%E0%A4%A', '/board/%E0%A4%A', '/assets/%E0%A4%A.js']) {
      const response = await app.request(path);

      expect([path, response.status, await response.json()]).toEqual([path, 404, { error: 'not_found' }]);
    }
    expect(source.reads).toEqual([]);
  });

  test.concurrent(
    'answers 404 JSON for a reserved prefix in any letter case, however it is spelled, and never reads the source',
    async () => {
      const source = memorySource({ 'index.html': INDEX });
      const app = webRoutes(source);
      for (const path of [
        '/API/me',
        '/Api/me',
        '/aPi',
        '/MCP',
        '/Mcp',
        '/mCp/anything',
        '/Health',
        '/HEALTH/deep',
        '/%41PI/me',
        '/%48ealth',
        '/%4dcp',
        '/API%2Fme',
        '/OAuth/token',
        '/.Well-Known/oauth-authorization-server',
        '/%2ewell-known/oauth-protected-resource',
      ]) {
        const response = await app.request(path);

        expect([path, response.status, await response.json()]).toEqual([path, 404, { error: 'not_found' }]);
      }
      expect(source.reads).toEqual([]);
    },
  );

  test.concurrent('a path that only starts with the letters of a reserved prefix is an SPA route', async () => {
    const source = memorySource({ 'index.html': INDEX });
    const app = webRoutes(source);
    for (const path of [
      '/apifoo',
      '/API-docs',
      '/Apifoo/me',
      '/mcpx',
      '/MCP-tools',
      '/healthy',
      '/Health-check',
      '/oauthx',
      '/connect/authorize',
    ]) {
      const response = await app.request(path);

      expect([path, response.status, await response.text()]).toEqual([path, 200, INDEX]);
    }
  });

  test.concurrent('refuses traversal and dot-files and never reads a dot segment', async () => {
    const source = memorySource({ 'index.html': INDEX, '.env': 'SECRET=1' });
    const app = webRoutes(source);
    for (const path of ['/%2e%2e/package.json', '/assets/%2e%2e/%2e%2e/.env', '/.env', '/assets/..%5c..%5csecret']) {
      const response = await app.request(path);
      expect(response.status, path).toBe(404);
      expect(await response.text(), path).not.toContain('SECRET');
    }
    expect(source.reads.filter((path) => path.split('/').some((segment) => segment.startsWith('.')))).toEqual([]);
  });

  test.concurrent('only GET and HEAD reach the UI', async () => {
    const source = memorySource({ 'index.html': INDEX });
    const app = webRoutes(source);
    const post = await app.request('/board', { method: 'POST' });
    const head = await app.request('/board', { method: 'HEAD' });

    expect(post.status).toBe(404);
    expect(head.status).toBe(200);
  });

  test.concurrent('without a built UI the fallback says so instead of a blank page', async () => {
    const app = webRoutes(memorySource({}));
    const response = await app.request('/board');

    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: 'web_not_built' });
  });

  test.concurrent('the disk source reads inside its directory only', async () => {
    const source = diskWebSource(new URL('.', import.meta.url).pathname);

    const inside = await source.read('static.spec.ts');
    const outside = await source.read('../package.json');
    const missing = await source.read('no-such-file.js');

    expect(inside?.byteLength).toBeGreaterThan(0);
    expect([outside, missing]).toEqual([null, null]);
  });
});
