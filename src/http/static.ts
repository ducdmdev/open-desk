import { readFile } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve } from 'node:path';
import type { PrincipalEnv } from '@desk/http/auth-middleware.ts';
import { type Context, Hono } from 'hono';

export type WebSource = { read(relativePath: string): Promise<Uint8Array<ArrayBuffer> | null> };

const INDEX_FILE = 'index.html';
const HTML_CONTENT_TYPE = 'text/html; charset=utf-8';
const RESERVED_PREFIXES = ['/api', '/mcp', '/health', '/oauth', '/otlp', '/.well-known'];
const SEGMENT_PATTERN = /^[A-Za-z0-9_][A-Za-z0-9_.@-]*$/;

const CONTENT_TYPES: Record<string, string> = {
  html: HTML_CONTENT_TYPE,
  js: 'text/javascript; charset=utf-8',
  mjs: 'text/javascript; charset=utf-8',
  css: 'text/css; charset=utf-8',
  json: 'application/json',
  map: 'application/json',
  svg: 'image/svg+xml',
  png: 'image/png',
  jpg: 'image/jpeg',
  ico: 'image/x-icon',
  webp: 'image/webp',
  woff: 'font/woff',
  woff2: 'font/woff2',
  txt: 'text/plain; charset=utf-8',
};

const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: https:",
  "connect-src 'self'",
  "font-src 'self' data:",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ');

export function isReservedPath(path: string): boolean {
  const folded = path.toLowerCase();
  return RESERVED_PREFIXES.some((prefix) => folded === prefix || folded.startsWith(`${prefix}/`));
}

function decodePath(rawPath: string): string | null {
  try {
    return decodeURIComponent(rawPath);
  } catch {
    return null;
  }
}

function assetPath(decoded: string): string | null {
  const segments = decoded.split('/').filter((segment) => segment !== '');
  if (segments.length === 0) return null;
  if (!segments.every((segment) => SEGMENT_PATTERN.test(segment))) return null;
  return segments.join('/');
}

function extensionOf(path: string): string | null {
  const name = path.slice(path.lastIndexOf('/') + 1);
  const dot = name.lastIndexOf('.');
  return dot <= 0 ? null : name.slice(dot + 1).toLowerCase();
}

function looksLikeFile(rawPath: string): boolean {
  const last = rawPath.slice(rawPath.lastIndexOf('/') + 1);
  return rawPath.startsWith('/assets/') || /\.[A-Za-z0-9]+$/.test(last) || last.startsWith('.');
}

function notFound(c: Context): Response {
  return c.json({ error: 'not_found' }, 404);
}

export function webRoutes(source: WebSource): Hono<PrincipalEnv> {
  const routes = new Hono<PrincipalEnv>();

  routes.on(['GET', 'HEAD'], '*', async (c) => {
    const rawPath = new URL(c.req.url).pathname;
    const decoded = decodePath(rawPath);
    if (decoded === null || isReservedPath(decoded)) return notFound(c);

    if (looksLikeFile(rawPath)) {
      const path = assetPath(decoded);
      const extension = path === null ? null : extensionOf(path);
      const contentType = extension === null ? undefined : CONTENT_TYPES[extension];
      if (path === null || contentType === undefined || path === INDEX_FILE) return notFound(c);
      const body = await source.read(path);
      if (body === null) return notFound(c);
      c.header('Content-Type', contentType);
      c.header('X-Content-Type-Options', 'nosniff');
      c.header('Cache-Control', path.startsWith('assets/') ? 'public, max-age=31536000, immutable' : 'no-cache');
      return c.body(body);
    }

    const index = await source.read(INDEX_FILE);
    if (index === null) return c.json({ error: 'web_not_built' }, 404);
    c.header('Content-Type', HTML_CONTENT_TYPE);
    c.header('Cache-Control', 'no-cache');
    c.header('X-Content-Type-Options', 'nosniff');
    c.header('X-Frame-Options', 'DENY');
    c.header('Referrer-Policy', 'same-origin');
    c.header('Content-Security-Policy', CONTENT_SECURITY_POLICY);
    return c.body(index);
  });

  routes.all('*', notFound);
  return routes;
}

export function diskWebSource(directory: string): WebSource {
  const root = resolve(directory);
  return {
    async read(relativePath) {
      const target = resolve(join(root, relativePath));
      const inside = relative(root, target);
      if (inside === '' || inside.startsWith('..') || isAbsolute(inside)) return null;
      try {
        return new Uint8Array(await readFile(target));
      } catch {
        return null;
      }
    },
  };
}
