import { createServer, type IncomingMessage } from 'node:http';
import { fingerprints } from '@desk/database/schemas/fingerprints.ts';
import { tickets } from '@desk/database/schemas/tickets.ts';
import { everyProject } from '@desk/domain/project-access.ts';
import type { TriageJob } from '@desk/domain/triage-queue.ts';
import { createApp } from '@desk/http/app.ts';
import { noSession } from '@desk/http/auth-middleware.ts';
import { createDeskMcpEndpoint } from '@desk/mcp/server.ts';
import { SOURCE_KINDS } from '@desk/scan/adapters/kinds.ts';
import { fingerprintUtility } from '@desk/utilities/fingerprint.ts';
import { createScope } from '@pumped-fn/lite';
import { type LoggedLine, recordingLog, silentLog } from '@tests/fixtures/log.ts';
import { UNUSED_LOGIN } from '@tests/fixtures/login.ts';
import { type ReleaseHarness, withRelease } from '@tests/fixtures/release-harness.ts';
import { insertUser, mintTokenFor } from '@tests/foundation.ts';
import { asc, eq } from 'drizzle-orm';
import { z } from 'zod';

export const OTLP_PUBLIC_URL = 'https://desk.example.test';
export const OTLP_SOURCES = '/api/projects/DESK/error-sources';
export const PROTOBUF_TYPE = 'application/x-protobuf';
export const JSON_TYPE = 'application/json';

const Issued = z.object({ token: z.string().nonempty(), otlpEnv: z.string().nonempty() });
const Created = z.object({ issued: Issued });

export type OtlpAnswer = { status: number; headers: Headers; text: string; bytes: Uint8Array };

export type OtlpTicket = {
  key: string;
  title: string;
  environments: string[];
  count: number;
  excerpt: string;
  exceptionType: string | null;
  canonical: string | null;
};

export type OtlpDesk = {
  h: ReleaseHarness;
  lines: LoggedLine[];
  jobs: TriageJob[];
  request(path: string, init?: RequestInit): Promise<Response>;
  admin(path: string, init?: { method?: string; body?: unknown }): Promise<OtlpAnswer>;
  create(key: string, settings?: Record<string, unknown>, kind?: string): Promise<z.output<typeof Issued>>;
  post(
    token: string | null,
    path: string,
    body: string | Uint8Array<ArrayBuffer>,
    headers?: Record<string, string>,
  ): Promise<OtlpAnswer>;
  json(token: string, signal: 'logs' | 'traces' | 'metrics', document: unknown): Promise<OtlpAnswer>;
  tickets(): Promise<OtlpTicket[]>;
  serve(): Promise<{ url: string; requests: string[]; close(): Promise<void> }>;
};

async function answerOf(response: Response): Promise<OtlpAnswer> {
  const bytes = new Uint8Array(await response.arrayBuffer());
  return { status: response.status, headers: response.headers, text: new TextDecoder().decode(bytes), bytes };
}

async function bodyOf(message: IncomingMessage): Promise<Uint8Array<ArrayBuffer>> {
  const chunks: Buffer[] = [];
  for await (const chunk of message) {
    const bytes: Buffer = chunk;
    chunks.push(bytes);
  }
  return new Uint8Array(Buffer.concat(chunks));
}

async function serveFetch(fetch: (request: Request) => Response | Promise<Response>) {
  const requests: string[] = [];
  const server = createServer((message, reply) => {
    const handle = async () => {
      const headers = new Headers();
      for (const [name, value] of Object.entries(message.headers)) {
        if (typeof value === 'string') headers.set(name, value);
      }
      const body = await bodyOf(message);
      const method = message.method ?? 'GET';
      const url = `http://127.0.0.1${message.url ?? '/'}`;
      const sent = method === 'GET' ? { method, headers } : { method, headers, body };
      const response = await fetch(new Request(url, sent));
      requests.push(
        `${method} ${message.url} ${headers.get('content-type')} ${headers.get('content-encoding')} ${response.status}`,
      );
      reply.writeHead(response.status, Object.fromEntries(response.headers));
      reply.end(Buffer.from(await response.arrayBuffer()));
    };
    handle().catch(() => {
      reply.writeHead(500);
      reply.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('the server has no port');
  return {
    url: `http://127.0.0.1:${address.port}`,
    requests,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

export async function withOtlpDesk(
  run: (desk: OtlpDesk) => Promise<void>,
  options: { newTicketsPerHour?: number } = {},
): Promise<void> {
  await withRelease(async (h) => {
    const scope = createScope();
    try {
      const auth = { ...h.auth, clock: h.clock };
      const recorded = recordingLog();
      const jobs: TriageJob[] = [];
      const app = createApp({
        login: UNUSED_LOGIN,
        ...auth,
        version: 'test',
        publicUrl: OTLP_PUBLIC_URL,
        bootstrapToken: null,
        resolveSession: noSession,
        ticketEvents: h.ticketDeps.events,
        deskTickets: { redact: h.redact },
        ingest: {
          redact: h.redact,
          fingerprint: await scope.resolve(fingerprintUtility),
          log: recorded.log,
          warnedEnvironments: new Set(),
          limitNotices: new Map(),
          ...options,
        },
        triage: {
          enabled: true,
          enqueue: (queued) => {
            jobs.push(...queued);
            return queued.length;
          },
          holds: () => false,
          drain: async () => undefined,
        },
        mcp: (ticketDeps) =>
          createDeskMcpEndpoint({
            auth,
            tickets: ticketDeps,
            version: 'test',
            sourceKinds: SOURCE_KINDS,
            redact: h.redact,
            log: silentLog,
            github: null,
            projectAccess: everyProject,
          }),
        authRateLimit: { limit: 100_000, windowSeconds: 60 },
        oauthRateLimit: { limit: 100_000, windowSeconds: 60 },
        projectAccess: everyProject,
      });
      const adminId = await insertUser(auth, { login: 'alice', role: 'admin' });
      const adminToken = await mintTokenFor(auth, adminId);
      const admin: OtlpDesk['admin'] = async (path, init = {}) =>
        answerOf(
          await app.request(path, {
            method: init.method ?? (init.body === undefined ? 'GET' : 'POST'),
            headers: { authorization: `Bearer ${adminToken}`, 'content-type': JSON_TYPE },
            ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
          }),
        );
      const post: OtlpDesk['post'] = async (token, path, body, headers = {}) =>
        answerOf(
          await app.request(path, {
            method: 'POST',
            headers: {
              'content-type': JSON_TYPE,
              ...(token === null ? {} : { authorization: `Bearer ${token}` }),
              ...headers,
            },
            body,
          }),
        );

      await run({
        h,
        lines: recorded.lines,
        jobs,
        request: async (path, init) => app.request(path, init),
        admin,
        create: async (key, settings = {}, kind = 'otlp') => {
          const created = await admin(OTLP_SOURCES, {
            body: { key, displayName: key, kind, environment: 'production', settings },
          });
          if (created.status !== 201) throw new Error(`create: ${created.status} ${created.text}`);
          if (kind !== 'otlp') {
            const { token } = z
              .object({ issued: z.object({ token: z.string() }) })
              .parse(JSON.parse(created.text)).issued;
            return { token, otlpEnv: '-' };
          }
          return Created.parse(JSON.parse(created.text)).issued;
        },
        post,
        json: (token, signal, document) => post(token, `/otlp/v1/${signal}`, JSON.stringify(document)),
        tickets: async () => {
          const rows = await h.db
            .select({
              key: tickets.key,
              title: tickets.title,
              environments: tickets.environments,
              evidence: tickets.evidence,
              canonical: tickets.canonicalTicketId,
              count: fingerprints.count,
            })
            .from(tickets)
            .innerJoin(fingerprints, eq(fingerprints.id, tickets.fingerprintId))
            .orderBy(asc(tickets.createdAt), asc(tickets.id));
          return rows.map(({ evidence, ...row }) => ({
            ...row,
            excerpt: evidence?.excerpt ?? '',
            exceptionType: evidence?.exceptionType ?? null,
          }));
        },
        serve: () => serveFetch((request) => app.fetch(request)),
      });
    } finally {
      await scope.dispose();
    }
  });
}
