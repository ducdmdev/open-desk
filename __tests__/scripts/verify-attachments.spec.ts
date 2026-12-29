import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { CreateBucketCommand, S3Client } from '@aws-sdk/client-s3';
import { ticketAttachments } from '@desk/database/schemas/ticket-attachments.ts';
import { addAttachment } from '@desk/domain/ticket-attachments.ts';
import { createAttachmentObjectStore } from '@desk/resources/attachment-store.ts';
import { PNG_1X1, sizedPng } from '@tests/fixtures/attachment-files.ts';
import { withAttachmentDesk } from '@tests/fixtures/attachment-harness.ts';
import { GenericContainer, type StartedTestContainer, Wait } from 'testcontainers';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';

const PACKAGE_DIR = fileURLToPath(new URL('../..', import.meta.url));
const ROOT_USER = 'desk-root';
const ROOT_PASSWORD = 'desk-root-secret';
const BUCKET = 'desk-verify';

let minio: StartedTestContainer | undefined;
let endpoint = '';

beforeAll(async () => {
  minio = await new GenericContainer('pgsty/minio:RELEASE.2026-08-04T00-00-00Z')
    .withCommand(['server', '/data'])
    .withEnvironment({ MINIO_ROOT_USER: ROOT_USER, MINIO_ROOT_PASSWORD: ROOT_PASSWORD })
    .withExposedPorts(9000)
    .withWaitStrategy(Wait.forHttp('/minio/health/live', 9000))
    .withStartupTimeout(120_000)
    .start();
  endpoint = `http://${minio.getHost()}:${minio.getMappedPort(9000)}`;
  const admin = new S3Client({
    endpoint,
    region: 'us-east-1',
    credentials: { accessKeyId: ROOT_USER, secretAccessKey: ROOT_PASSWORD },
    forcePathStyle: true,
  });
  try {
    await admin.send(new CreateBucketCommand({ Bucket: BUCKET }));
  } finally {
    admin.destroy();
  }
}, 180_000);

afterAll(async () => {
  await minio?.stop({ remove: true, timeout: 10_000 });
});

function verify(databaseUrl: string, store: Record<string, string>) {
  return spawnSync('bun', ['run', './scripts/verify-attachments.ts'], {
    cwd: PACKAGE_DIR,
    env: {
      PATH: process.env.PATH ?? '',
      HOME: process.env.HOME ?? '',
      DESK_DATABASE_URL: databaseUrl,
      DESK_PUBLIC_URL: 'http://localhost:3600',
      DESK_PORT: '3600',
      DESK_SESSION_SECRET: 'session-secret-for-tests',
      DESK_AUTH_PROVIDER: 'fake',
      DESK_GITHUB_ALLOW_MODE: 'list',
      DESK_GITHUB_ALLOWED_LOGINS: 'alice',
      GITHUB_OAUTH_BASE_URL: 'http://localhost:3599',
      GITHUB_API_BASE_URL: 'http://localhost:3599',
      ...store,
    },
    encoding: 'utf8',
    timeout: 60_000,
  });
}

const storeEnv = (overrides: Record<string, string> = {}): Record<string, string> => ({
  DESK_S3_ENDPOINT: endpoint,
  DESK_S3_BUCKET: BUCKET,
  DESK_S3_ACCESS_KEY: ROOT_USER,
  DESK_S3_SECRET_KEY: ROOT_PASSWORD,
  ...overrides,
});

describe('verify-attachments, run as a program against a live MinIO', () => {
  test.sequential(
    'exits 0 on a consistent set, 1 naming the gap, 2 when the store cannot be read, 1 with attachments off',
    async () => {
      await withAttachmentDesk(async (desk) => {
        const store = createAttachmentObjectStore({
          endpoint,
          bucket: BUCKET,
          accessKey: ROOT_USER,
          secretKey: ROOT_PASSWORD,
          region: 'us-east-1',
        });
        try {
          const ids: string[] = [];
          for (const bytes of [PNG_1X1, sizedPng(2_000)]) {
            const added = await addAttachment(
              { ...desk.deps, store },
              {
                key: desk.ticketKey,
                fileName: 'private-name.png',
                contentType: null,
                bytes,
                confirmNoPersonalData: true,
                actor: desk.actor,
              },
            );
            if (added.status !== 'created') throw new Error('seed failed');
            ids.push(added.attachment.id);
          }

          const consistent = verify(desk.databaseUrl, storeEnv());
          expect({ status: consistent.status, stderr: consistent.stderr }).toEqual({ status: 0, stderr: '' });
          expect(JSON.parse(consistent.stdout)).toEqual({
            ok: true,
            ready: 2,
            objects: 2,
            pending: 0,
            missing: [],
            sizeMismatch: [],
            unreferenced: [],
          });

          const rows = await desk.auth.db.select().from(ticketAttachments);
          await store.delete(rows.find((row) => row.id === ids[0])?.objectKey ?? '');
          await store.put('tickets/nobody/nothing', PNG_1X1, 'image/png');
          const gap = verify(desk.databaseUrl, storeEnv());
          expect(gap.status).toBe(1);
          expect(JSON.parse(gap.stdout)).toMatchObject({
            ok: false,
            missing: [ids[0]],
            unreferenced: ['tickets/nobody/nothing'],
          });
          expect(gap.stdout).not.toContain('private-name');
          await store.delete('tickets/nobody/nothing');

          const unreachable = verify(desk.databaseUrl, storeEnv({ DESK_S3_ENDPOINT: 'http://127.0.0.1:1' }));
          expect(unreachable.status).toBe(2);
          expect(unreachable.stderr).toContain('attachment verification could not run');
          expect(unreachable.stderr).not.toContain('127.0.0.1');
          expect(unreachable.stderr).not.toContain(ROOT_PASSWORD);

          const off = verify(desk.databaseUrl, {});
          expect(off.status).toBe(1);
          expect(off.stderr).toContain('attachments are not configured');
        } finally {
          store.close();
        }
      });
    },
    120_000,
  );
});
