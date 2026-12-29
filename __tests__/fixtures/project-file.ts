import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { SYSTEM_ACCESS } from '@desk/domain/project-access.ts';
import { type ApplyReport, applyProjectFile } from '@desk/domain/project-file-apply.ts';
import { exportProjectFile } from '@desk/domain/project-file-export.ts';
import type { ApplyDeps, ApplyOptions } from '@desk/domain/project-file-plan.ts';
import { createTicketEvents } from '@desk/domain/ticket-context.ts';
import { deskDatabaseUrl } from '@desk/resources/drizzle.ts';
import { fingerprintUtility } from '@desk/utilities/fingerprint.ts';
import { redactUtility } from '@desk/utilities/redact.ts';
import { createScope, preset } from '@pumped-fn/lite';
import { createTestDatabase, insertUser, resolveAuthDeps } from '@tests/foundation.ts';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';

export type FileDesk = Awaited<ReturnType<typeof openFileDesk>>;

export function exampleFile(name: string): string {
  return readFileSync(join(import.meta.dirname, '../../examples', name), 'utf8');
}

export async function openFileDesk() {
  const database = await createTestDatabase('seeded');
  const scope = createScope({ presets: [preset(deskDatabaseUrl, database.url)] });
  const auth = await resolveAuthDeps(scope);
  const redact = await scope.resolve(redactUtility);
  const fingerprint = await scope.resolve(fingerprintUtility);
  const admin = await insertUser(auth, { login: 'alice', role: 'admin' });
  const events = createTicketEvents({ onListenerError: () => undefined });
  const logged: { msg: string; attributes: unknown }[] = [];
  const deps = {
    db: auth.db,
    clock: auth.clock,
    ids: auth.ids,
    events,
    redact,
    sourceKinds: auth.sourceKinds,
    access: SYSTEM_ACCESS,
    log: {
      info: (msg, attributes) => logged.push({ msg, attributes }),
      warn: (msg, attributes) => logged.push({ msg, attributes }),
      error: (msg, attributes) => logged.push({ msg, attributes }),
    },
  } satisfies ApplyDeps;
  const actor = { kind: 'user', userId: admin, via: 'api', canForce: true } as const;
  const raw = postgres(database.url, { max: 2, onnotice: () => undefined });
  const apply = (text: string, options: Partial<ApplyOptions> = {}): Promise<ApplyReport> =>
    applyProjectFile(deps, text, { actor, dryRun: false, prune: false, weakenPrivacy: false, ...options });

  return {
    database,
    scope,
    auth,
    deps,
    admin,
    actor,
    logged,
    redact,
    fingerprint,
    events,
    db: drizzle(raw),
    apply,
    exported: async (key: string): Promise<string> => {
      const result = await exportProjectFile(deps, key);
      if (result.status !== 'ok') throw new Error(`no project ${key}`);
      return result.text;
    },
    snapshot: async (): Promise<string> => {
      const tables = await raw<{ name: string }[]>`
        select tablename as name from pg_tables where schemaname = 'public' order by tablename`;
      const rows: string[] = [];
      for (const { name } of tables) {
        const found = await raw.unsafe(`select xmin::text as written, t::text as row from "${name}" t order by 2`);
        rows.push(...found.map((row) => `${name} ${String(row.written)} ${String(row.row)}`));
      }
      return rows.join('\n');
    },
    close: async () => {
      await raw.end();
      await scope.dispose();
      await database.dispose();
    },
  };
}

export async function withFileDesk(run: (desk: FileDesk) => Promise<void>): Promise<void> {
  const desk = await openFileDesk();
  try {
    await run(desk);
  } finally {
    await desk.close();
  }
}

export function lines(report: ApplyReport): string[] {
  if (report.status === 'refused') {
    return report.problems.map((problem) => `${problem.path}:${problem.line ?? '-'} ${problem.message}`);
  }
  return report.changes.map((change) => `${change.sign} ${change.text}`);
}
