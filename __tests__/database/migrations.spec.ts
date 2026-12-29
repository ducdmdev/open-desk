import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DESK_MIGRATIONS_DIR, migrateDeskDatabase } from '@desk/database/migrate.ts';
import { seedDefaultProject, seedWorkflow } from '@desk/database/seed.ts';
import { deskDatabaseUrl, deskDb } from '@desk/resources/drizzle.ts';
import { dateUtility } from '@desk/utilities/date.ts';
import { idUtility } from '@desk/utilities/id.ts';
import { createScope, preset } from '@pumped-fn/lite';
import { createTestDatabase } from '@tests/foundation.ts';
import { drizzle } from 'drizzle-orm/postgres-js';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import postgres from 'postgres';
import { describe, expect, test } from 'vitest';
import { z } from 'zod';

const EXPECTED_TABLES = [
  'api_tokens',
  'collector_states',
  'environment_episodes',
  'environment_versions',
  'error_events',
  'error_sources',
  'fingerprint_aliases',
  'fingerprints',
  'github_mirror_cursors',
  'github_sync_state',
  'ignore_rules',
  'issue_publications',
  'lessons',
  'notifications',
  'oauth_authorizations',
  'oauth_clients',
  'oauth_grants',
  'oauth_refresh_tokens',
  'oauth_states',
  'projects',
  'pull_evidence',
  'release_containment_cache',
  'release_environments',
  'release_tracking_rules',
  'saved_board_views',
  'sessions',
  'settings',
  'source_cursors',
  'source_tokens',
  'ticket_assignees',
  'ticket_attachments',
  'ticket_comments',
  'ticket_environment_states',
  'ticket_fix_coverage',
  'ticket_fixes',
  'ticket_history',
  'ticket_links',
  'ticket_relations',
  'tickets',
  'triage_runs',
  'users',
  'workflow_statuses',
  'workflow_transitions',
];

const AUDIT = { created_at: '2026-11-13T08:00:00Z', created_by: 'system' };

const TAGS = [
  '0000_init',
  '0001_shared_repositories',
  '0002_what_happened',
  '0003_error_source_revision',
  '0004_facts_of_a_ticket',
  '0005_asked_address',
  '0006_questions',
  '0007_environment_missing_field',
];

const JournalSchema = z.object({
  version: z.string(),
  dialect: z.string(),
  entries: z.array(z.looseObject({ tag: z.string() })),
});

function journal(): z.infer<typeof JournalSchema> {
  return JournalSchema.parse(JSON.parse(readFileSync(join(DESK_MIGRATIONS_DIR, 'meta/_journal.json'), 'utf8')));
}

async function inspect(url: string): Promise<{ tables: string[]; applied: number }> {
  const client = postgres(url, { max: 1, onnotice: () => undefined });
  try {
    const tables = await client<{ table_name: string }[]>`
      SELECT table_name FROM information_schema.tables
      WHERE table_schema = 'public' AND table_type = 'BASE TABLE'
      ORDER BY table_name`;
    const applied = await client<{ count: number }[]>`SELECT count(*)::int AS count FROM drizzle.__drizzle_migrations`;
    return { tables: tables.map((row) => row.table_name), applied: applied[0]?.count ?? 0 };
  } finally {
    await client.end();
  }
}

async function contents(url: string): Promise<Record<string, unknown[]>> {
  const client = postgres(url, { max: 1, onnotice: () => undefined });
  try {
    const rows: Record<string, unknown[]> = {};
    for (const table of EXPECTED_TABLES) {
      rows[table] = [...(await client`SELECT * FROM ${client(table)} ORDER BY 1`)];
    }
    return rows;
  } finally {
    await client.end();
  }
}

async function start(url: string): Promise<void> {
  await migrateDeskDatabase(url);
  const scope = createScope({ presets: [preset(deskDatabaseUrl, url)] });
  try {
    const db = await scope.resolve(deskDb);
    const clock = await scope.resolve(dateUtility);
    const ids = await scope.resolve(idUtility);
    const deps = { ids, now: clock.nowDate(), actor: 'system' };
    await seedWorkflow(db, deps);
    await seedDefaultProject(db, deps);
  } finally {
    await scope.dispose();
  }
}

async function withEmpty(run: (url: string) => Promise<void>): Promise<void> {
  const database = await createTestDatabase('empty');
  try {
    await run(database.url);
  } finally {
    await database.dispose();
  }
}

async function withSchema(run: (client: postgres.Sql) => Promise<void>): Promise<void> {
  const database = await createTestDatabase('migrated');
  const client = postgres(database.url, { max: 1, onnotice: () => undefined });
  try {
    await client`INSERT INTO workflow_statuses ${client({
      id: 'status-backlog',
      key: 'backlog',
      name: 'Backlog',
      position: 0,
      category: 'open',
      color: '#64748b',
      is_initial: true,
      ...AUDIT,
    })}`;
    await client`INSERT INTO projects ${client({ id: 'project-desk', key: 'DESK', name: 'Default', is_default: true, ...AUDIT })}`;
    for (const [index, id] of ['ticket-a', 'ticket-b', 'ticket-c'].entries()) {
      await client`INSERT INTO tickets ${client({
        id,
        number: index + 1,
        key: `DESK-${index + 1}`,
        title: id,
        status_id: 'status-backlog',
        source: 'desk',
        project_id: 'project-desk',
        status_since: AUDIT.created_at,
        ...AUDIT,
      })}`;
    }
    await client`INSERT INTO users ${client({ id: 'user-1', handle: 'alice', role: 'member', ...AUDIT })}`;
    await run(client);
  } finally {
    await client.end();
    await database.dispose();
  }
}

async function enumValues(client: postgres.Sql, name: string): Promise<string[]> {
  const rows = await client<{ label: string }[]>`
    SELECT e.enumlabel AS label FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid
    WHERE t.typname = ${name} ORDER BY e.enumsortorder`;
  return rows.map((row) => row.label);
}

function environment(client: postgres.Sql, key: string, position: number) {
  return client`INSERT INTO release_environments ${client({
    id: `environment-${key}`,
    project_id: 'project-desk',
    key,
    name: key,
    position,
    version_field: 'appVersion',
    repo: 'acme/shop',
    grace_ms: 0,
    poll_interval_ms: 60_000,
    ...AUDIT,
  })}`;
}

async function applyMigrations(url: string, count: number): Promise<void> {
  const folder = mkdtempSync(join(tmpdir(), 'desk-earlier-migrations-'));
  const client = postgres(url, { max: 1, onnotice: () => undefined });
  try {
    mkdirSync(join(folder, 'meta'));
    for (const tag of TAGS.slice(0, count)) {
      copyFileSync(join(DESK_MIGRATIONS_DIR, `${tag}.sql`), join(folder, `${tag}.sql`));
    }
    const full = journal();
    writeFileSync(
      join(folder, 'meta/_journal.json'),
      JSON.stringify({ ...full, entries: full.entries.slice(0, count) }),
    );
    await migrate(drizzle(client), { migrationsFolder: folder });
  } finally {
    await client.end();
    rmSync(folder, { recursive: true, force: true });
  }
}

async function heldRows(client: postgres.Sql): Promise<unknown[]> {
  return [
    [...(await client`SELECT key, repos, area_labels, revision, next_number FROM projects ORDER BY key`)],
    [...(await client`SELECT * FROM tickets ORDER BY id`)],
    [...(await client`SELECT * FROM github_mirror_cursors ORDER BY id`)],
  ];
}

function withTheNewColumns(held: unknown[]): unknown[] {
  const [projects, tickets, cursors] = held;
  const rows = z.array(z.record(z.string(), z.unknown())).parse(tickets);
  return [projects, rows.map((row) => ({ ...row, status_since: row.created_at, github_created_at: null })), cursors];
}

describe('migrateDeskDatabase', () => {
  test.concurrent(
    'a database made by the first migration keeps its projects, tickets and cursors, and takes all issues as before',
    async () => {
      await withEmpty(async (url) => {
        await applyMigrations(url, 1);
        const client = postgres(url, { max: 1, onnotice: () => undefined });
        try {
          await client`INSERT INTO workflow_statuses ${client({
            id: 'status-backlog',
            key: 'backlog',
            name: 'Backlog',
            position: 0,
            category: 'open',
            color: '#64748b',
            is_initial: true,
            ...AUDIT,
          })}`;
          await client`INSERT INTO projects (id, key, name, is_default, repos, next_number, created_at, created_by)
            VALUES ('project-shop', 'SHOP', 'shop', true, ARRAY['acme/shop', 'acme/pay'], 2, ${AUDIT.created_at}, 'system')`;
          await client`INSERT INTO tickets ${client({
            id: 'ticket-a',
            number: 1,
            key: 'SHOP-1',
            title: 'from an issue',
            status_id: 'status-backlog',
            source: 'github',
            project_id: 'project-shop',
            github_repo: 'acme/shop',
            github_issue_number: 7,
            ...AUDIT,
          })}`;
          await client`INSERT INTO github_mirror_cursors ${client({
            id: 'cursor-a',
            repo: 'acme/shop',
            resource: 'issues',
            bootstrap_state: 'done',
            since: '2026-11-13T07:00:00Z',
            ...AUDIT,
          })}`;
          const before = await heldRows(client);

          await migrateDeskDatabase(url);

          expect(await heldRows(client)).toEqual(withTheNewColumns(before));
          expect([...(await client`SELECT repo_issues, issue_labels FROM projects`)]).toEqual([
            { repo_issues: {}, issue_labels: [] },
          ]);
          expect((await inspect(url)).applied).toBe(TAGS.length);
        } finally {
          await client.end();
        }
      });
    },
  );

  test.concurrent('error sources from before start at revision 1', async () => {
    await withEmpty(async (url) => {
      await applyMigrations(url, 3);
      const client = postgres(url, { max: 1, onnotice: () => undefined });
      try {
        await client`INSERT INTO projects (id, key, name, is_default, next_number, created_at, created_by)
          VALUES ('project-shop', 'SHOP', 'shop', true, 1, ${AUDIT.created_at}, 'system')`;
        await client`INSERT INTO error_sources ${client({
          id: 'source-a',
          project_id: 'project-shop',
          key: 'shop-dev',
          display_name: 'Shop dev',
          kind: 'http',
          settings: {},
          environment: 'dev',
          ...AUDIT,
        })}`;

        await migrateDeskDatabase(url);

        expect([...(await client`SELECT key, revision FROM error_sources`)]).toEqual([
          { key: 'shop-dev', revision: 1 },
        ]);
      } finally {
        await client.end();
      }
    });
  });

  test.concurrent(
    'tickets from before take statusSince from their newest status row, else from their creation',
    async () => {
      await withEmpty(async (url) => {
        await applyMigrations(url, 2);
        const client = postgres(url, { max: 1, onnotice: () => undefined });
        try {
          await client`INSERT INTO workflow_statuses ${client({
            id: 'status-backlog',
            key: 'backlog',
            name: 'Backlog',
            position: 0,
            category: 'open',
            color: '#64748b',
            is_initial: true,
            ...AUDIT,
          })}`;
          await client`INSERT INTO projects ${client({ id: 'project-desk', key: 'DESK', name: 'Default', is_default: true, ...AUDIT })}`;
          await client`INSERT INTO users ${client({ id: 'user-1', handle: 'alice', role: 'member', ...AUDIT })}`;
          for (const [index, id] of ['moved', 'filed', 'bare'].entries()) {
            await client`INSERT INTO tickets ${client({
              id,
              number: index + 1,
              key: `DESK-${index + 1}`,
              title: id,
              status_id: 'status-backlog',
              source: 'desk',
              project_id: 'project-desk',
              ...AUDIT,
            })}`;
          }
          const history = (id: string, ticket: string, field: string, at: string) =>
            client`INSERT INTO ticket_history (id, ticket_id, actor_kind, field, via, created_at, created_by)
              VALUES (${id}, ${ticket}, 'system', ${field}, 'job', ${at}, 'system')`;
          await history('h1', 'moved', 'created', AUDIT.created_at);
          await history('h2', 'moved', 'status', '2026-11-14T08:00:00Z');
          await history('h3', 'moved', 'status', '2026-11-15T09:30:00Z');
          await history('h4', 'moved', 'title', '2026-11-16T08:00:00Z');
          await history('h5', 'filed', 'created', AUDIT.created_at);
          await client`INSERT INTO notifications ${client({
            id: 'notice-1',
            recipient_user_id: 'user-1',
            ticket_id: 'moved',
            actor_user_id: 'user-1',
            kind: 'moved',
            ...AUDIT,
          })}`;

          await migrateDeskDatabase(url);

          const since = await client`SELECT id, status_since FROM tickets ORDER BY id`;
          expect(since.map((row) => [row.id, row.status_since.toISOString()])).toEqual([
            ['bare', '2026-11-13T08:00:00.000Z'],
            ['filed', '2026-11-13T08:00:00.000Z'],
            ['moved', '2026-11-15T09:30:00.000Z'],
          ]);
          expect([...(await client`SELECT visit_last_at, previous_visit_at FROM users`)]).toEqual([
            { visit_last_at: null, previous_visit_at: null },
          ]);
          expect([...(await client`SELECT via FROM notifications`)]).toEqual([{ via: null }]);
          await expect(client`UPDATE tickets SET status_since = NULL`).rejects.toMatchObject({
            code: '23502',
            column_name: 'status_since',
          });
        } finally {
          await client.end();
        }
      });
    },
  );

  test.concurrent('a sign-in from before takes the project its request asked for', async () => {
    await withEmpty(async (url) => {
      await applyMigrations(url, TAGS.indexOf('0005_asked_address'));
      const client = postgres(url, { max: 1, onnotice: () => undefined });
      try {
        await client`INSERT INTO users ${client({ id: 'user-1', handle: 'alice', role: 'member', ...AUDIT })}`;
        await client`INSERT INTO oauth_clients (id, name, redirect_uris, created_at, created_by)
          VALUES ('client-1', 'Codex', ARRAY['http://127.0.0.1/cb'], ${AUDIT.created_at}, 'system')`;
        const later = '2027-02-01T00:00:00Z';
        for (const id of ['grant-shop', 'grant-all', 'grant-bare']) {
          await client`INSERT INTO oauth_grants ${client({
            id,
            client_id: 'client-1',
            user_id: 'user-1',
            role: 'member',
            expires_at: later,
            absolute_expires_at: later,
            ...AUDIT,
          })}`;
        }
        for (const [grant, project] of [
          ['grant-shop', 'SHOP'],
          ['grant-all', null],
        ]) {
          await client`INSERT INTO oauth_authorizations ${client({
            id: `request-of-${grant}`,
            request_hash: `hash-of-${grant}`,
            binding_hash: 'binding',
            client_id: 'client-1',
            redirect_uri: 'http://127.0.0.1/cb',
            code_challenge: 'challenge',
            request_expires_at: later,
            asked_project: project ?? null,
            grant_id: grant ?? null,
            ...AUDIT,
          })}`;
        }

        await migrateDeskDatabase(url);

        expect([...(await client`SELECT id, asked_project, asked_read_only FROM oauth_grants ORDER BY id`)]).toEqual([
          { id: 'grant-all', asked_project: null, asked_read_only: false },
          { id: 'grant-bare', asked_project: null, asked_read_only: false },
          { id: 'grant-shop', asked_project: 'SHOP', asked_read_only: false },
        ]);
      } finally {
        await client.end();
      }
    });
  });

  test.concurrent('comments and notices from before stay as they were and are no questions', async () => {
    await withEmpty(async (url) => {
      await applyMigrations(url, TAGS.indexOf('0006_questions'));
      const client = postgres(url, { max: 1, onnotice: () => undefined });
      try {
        await client`INSERT INTO workflow_statuses ${client({
          id: 'status-backlog',
          key: 'backlog',
          name: 'Backlog',
          position: 0,
          category: 'open',
          color: '#64748b',
          is_initial: true,
          ...AUDIT,
        })}`;
        await client`INSERT INTO projects ${client({ id: 'project-desk', key: 'DESK', name: 'Default', is_default: true, ...AUDIT })}`;
        await client`INSERT INTO users ${client({ id: 'user-1', handle: 'alice', role: 'member', ...AUDIT })}`;
        await client`INSERT INTO tickets ${client({
          id: 'ticket-old',
          number: 1,
          key: 'DESK-1',
          title: 'old',
          status_id: 'status-backlog',
          status_since: AUDIT.created_at,
          source: 'desk',
          project_id: 'project-desk',
          ...AUDIT,
        })}`;
        const comment = (id: string, kind: string) => ({
          id,
          ticket_id: 'ticket-old',
          author_kind: 'user',
          author_user_id: 'user-1',
          body: `written before (${kind})`,
          kind,
          ...AUDIT,
        });
        await client`INSERT INTO ticket_comments ${client(comment('comment-1', 'comment'))}`;
        await client`INSERT INTO ticket_comments ${client(comment('comment-2', 'feedback'))}`;
        await client`INSERT INTO notifications ${client({
          id: 'notice-1',
          recipient_user_id: 'user-1',
          ticket_id: 'ticket-old',
          actor_user_id: 'user-1',
          kind: 'commented',
          ...AUDIT,
        })}`;

        await migrateDeskDatabase(url);

        expect([
          ...(await client`SELECT id, kind, asked_user_id, answers_comment_id FROM ticket_comments ORDER BY id`),
        ]).toEqual([
          { id: 'comment-1', kind: 'comment', asked_user_id: null, answers_comment_id: null },
          { id: 'comment-2', kind: 'feedback', asked_user_id: null, answers_comment_id: null },
        ]);
        expect([...(await client`SELECT id, kind, actor_user_id, environment_name FROM notifications`)]).toEqual([
          { id: 'notice-1', kind: 'commented', actor_user_id: 'user-1', environment_name: null },
        ]);
        await client`INSERT INTO ticket_comments ${client({
          ...comment('question-1', 'question'),
          asked_user_id: 'user-1',
        })}`;
        await client`INSERT INTO ticket_comments ${client({
          ...comment('answer-1', 'comment'),
          answers_comment_id: 'question-1',
        })}`;
      } finally {
        await client.end();
      }
    });
  });

  test.concurrent('the repository holds the first migration and three after it', () => {
    expect(journal().entries.map((entry) => entry.tag)).toEqual(TAGS);
    expect(readdirSync(DESK_MIGRATIONS_DIR).filter((name) => name.endsWith('.sql'))).toEqual(
      TAGS.map((tag) => `${tag}.sql`),
    );
  });

  test.concurrent('builds every table from an empty database', async () => {
    await withEmpty(async (url) => {
      await migrateDeskDatabase(url);

      expect(await inspect(url)).toEqual({ tables: EXPECTED_TABLES, applied: TAGS.length });
    });
  });

  test.concurrent('servers started together migrate and seed once', async () => {
    await withEmpty(async (url) => {
      await Promise.all([start(url), start(url), start(url)]);
      const rows = await contents(url);

      expect(await inspect(url)).toEqual({ tables: EXPECTED_TABLES, applied: TAGS.length });
      expect([rows.projects?.length, rows.workflow_statuses?.length]).toEqual([1, 9]);
    });
  });

  test.concurrent(
    'a first start seeds the neutral workflow and one Default project, with no rule and no ticket',
    async () => {
      await withEmpty(async (url) => {
        await start(url);
        const rows = await contents(url);
        const sizes = Object.fromEntries(
          Object.entries(rows).flatMap(([table, held]) => (held.length === 0 ? [] : [[table, held.length]])),
        );
        const projects = z
          .array(z.object({ key: z.string(), name: z.string(), is_default: z.boolean() }))
          .parse(rows.projects);

        expect(sizes).toEqual({
          projects: 1,
          release_environments: 3,
          workflow_statuses: 9,
          workflow_transitions: 24,
        });
        expect(projects).toEqual([{ key: 'DESK', name: 'Default', is_default: true }]);
      });
    },
  );

  test.concurrent('a second start changes nothing', async () => {
    await withEmpty(async (url) => {
      await start(url);
      const first = await contents(url);

      await start(url);

      expect(await contents(url)).toEqual(first);
      expect(await inspect(url)).toEqual({ tables: EXPECTED_TABLES, applied: TAGS.length });
    });
  });
});

describe('constraints of the migrated schema', () => {
  test.concurrent(
    'a ticket needs a number and a key of its own, two may share a number, and it must say its source',
    async () => {
      await withSchema(async (client) => {
        const ticket = (id: string, fields: Record<string, string | number>) =>
          client`INSERT INTO tickets ${client({
            id,
            title: id,
            status_id: 'status-backlog',
            project_id: 'project-desk',
            status_since: AUDIT.created_at,
            ...AUDIT,
            ...fields,
          })}`;

        await expect(ticket('same-key', { number: 9, key: 'DESK-1', source: 'desk' })).rejects.toMatchObject({
          constraint_name: 'tickets_key_unique',
        });
        await expect(ticket('no-number', { key: 'DESK-9', source: 'desk' })).rejects.toMatchObject({
          code: '23502',
          column_name: 'number',
        });
        await expect(ticket('no-key', { number: 9, source: 'desk' })).rejects.toMatchObject({
          code: '23502',
          column_name: 'key',
        });
        await expect(ticket('no-source', { number: 9, key: 'DESK-9' })).rejects.toMatchObject({
          code: '23502',
          column_name: 'source',
        });
        await ticket('moved-in', { number: 1, key: 'INF-1', source: 'desk' });
      });
    },
  );

  test.concurrent('a ticket cannot exist without a project that exists', async () => {
    await withSchema(async (client) => {
      const withoutProject = client`
        INSERT INTO tickets (id, number, key, title, status_id, status_since, source, created_at, created_by)
        VALUES ('ticket-no-project', 9, 'DESK-9', 'no project', 'status-backlog', '2026-11-13T08:00:00Z', 'desk', '2026-11-13T08:00:00Z', 'system')`;
      await expect(withoutProject).rejects.toMatchObject({ code: '23502', column_name: 'project_id' });
      await expect(client`UPDATE tickets SET project_id = NULL WHERE id = 'ticket-a'`).rejects.toMatchObject({
        code: '23502',
        column_name: 'project_id',
      });
      await expect(client`UPDATE tickets SET project_id = 'no-such' WHERE id = 'ticket-a'`).rejects.toMatchObject({
        code: '23503',
      });
    });
  });

  test.concurrent('a ticket takes only the listed types and tracking, and starts with auto and no type', async () => {
    await withSchema(async (client) => {
      const [ticket] = await client<
        { type: string | null; acceptance_criteria: string | null; release_tracking: string; revision: number }[]
      >`SELECT type, acceptance_criteria, release_tracking::text AS release_tracking, assignees_revision AS revision
        FROM tickets WHERE id = 'ticket-a'`;
      await expect(client`UPDATE tickets SET type = 'epic' WHERE id = 'ticket-a'`).rejects.toMatchObject({
        code: '22P02',
      });
      await expect(client`UPDATE tickets SET release_tracking = 'maybe' WHERE id = 'ticket-a'`).rejects.toMatchObject({
        code: '22P02',
      });

      expect(ticket).toEqual({ type: null, acceptance_criteria: null, release_tracking: 'auto', revision: 0 });
      expect(await enumValues(client, 'ticket_type')).toEqual(['bug', 'feature', 'task']);
      expect(await enumValues(client, 'release_tracking')).toEqual(['auto', 'tracked', 'untracked']);
      expect(await enumValues(client, 'release_tracking_outcome')).toEqual(['tracked', 'untracked']);
      expect(await enumValues(client, 'board_visibility')).toEqual(['column', 'archive']);
      expect(await enumValues(client, 'github_issue_state')).toEqual(['open', 'closed']);
      expect(await enumValues(client, 'workflow_lifecycle_role')).toEqual([
        'fix_merged',
        'deployed',
        'in_review',
        'released',
      ]);
    });
  });

  test.concurrent('keeps one live pull evidence row per pull request with empty lists', async () => {
    await withSchema(async (client) => {
      const row = (id: string, overrides: Record<string, string> = {}) => ({
        id,
        repo: 'acme/shop',
        number: 7,
        url: 'https://github.com/acme/shop/pull/7',
        state: 'open',
        head_sha: 'a'.repeat(40),
        ...AUDIT,
        ...overrides,
      });
      await client`INSERT INTO pull_evidence ${client(row('evidence-1'))}`;
      await expect(client`INSERT INTO pull_evidence ${client(row('evidence-2'))}`).rejects.toMatchObject({
        code: '23505',
      });
      await client`UPDATE pull_evidence SET deleted_at = '2026-11-13T09:00:00Z' WHERE id = 'evidence-1'`;
      await client`INSERT INTO pull_evidence ${client(row('evidence-3', { state: 'draft' }))}`;
      await expect(client`UPDATE pull_evidence SET ci_verdict = 'green' WHERE id = 'evidence-3'`).rejects.toMatchObject(
        { code: '22P02' },
      );
      const [stored] = await client<
        {
          referenced_issues: unknown;
          referenced_tickets: unknown;
          closing_issues: unknown;
          ci_verdict: string | null;
        }[]
      >`SELECT referenced_issues, referenced_tickets, closing_issues, ci_verdict::text AS ci_verdict
        FROM pull_evidence WHERE id = 'evidence-3'`;

      expect(stored).toEqual({ referenced_issues: [], referenced_tickets: [], closing_issues: [], ci_verdict: null });
      expect(await enumValues(client, 'pull_ci_verdict')).toEqual(['success', 'failure', 'pending', 'none']);
      expect(await enumValues(client, 'pull_request_state')).toEqual(['draft', 'open', 'merged', 'closed']);
      expect(await enumValues(client, 'pull_review_decision')).toEqual(['approved', 'changes_requested', 'none']);
    });
  });

  test.concurrent('keeps one coverage row per backport and covered fix', async () => {
    await withSchema(async (client) => {
      const fix = (id: string, prNumber: number, source: string) => ({
        id,
        ticket_id: 'ticket-a',
        repo: 'acme/shop',
        pr_number: prNumber,
        source,
        ...AUDIT,
      });
      await client`INSERT INTO ticket_fixes ${client([fix('fix-a', 100, 'close_commit'), fix('fix-line', 102, 'backport')])}`;
      const coverage = (id: string) => ({
        id,
        ticket_id: 'ticket-a',
        fix_id: 'fix-line',
        covers_fix_id: 'fix-a',
        ...AUDIT,
      });
      await client`INSERT INTO ticket_fix_coverage ${client(coverage('coverage-1'))}`;

      await expect(client`INSERT INTO ticket_fix_coverage ${client(coverage('coverage-2'))}`).rejects.toMatchObject({
        constraint_name: 'ticket_fix_coverage_fix_covers_key',
      });
      expect(await enumValues(client, 'ticket_fix_source')).toEqual([
        'close_commit',
        'cross_reference',
        'manual',
        'backport',
        'pr_link',
      ]);
    });
  });

  test.concurrent('keeps one open episode per environment, seen in order, and a successor needs an end', async () => {
    await withSchema(async (client) => {
      await environment(client, 'dev', 0);
      const episode = (id: string, fields: Record<string, string> = {}) => ({
        id,
        release_environment_id: 'environment-dev',
        version: '1.0.0',
        first_seen_at: '2026-11-13T09:00:00Z',
        last_seen_at: '2026-11-13T09:00:00Z',
        ...AUDIT,
        ...fields,
      });
      await client`INSERT INTO environment_episodes ${client(episode('open'))}`;

      await expect(client`INSERT INTO environment_episodes ${client(episode('second'))}`).rejects.toMatchObject({
        constraint_name: 'environment_episodes_one_open_key',
      });
      await expect(
        client`UPDATE environment_episodes SET last_seen_at = '2026-11-13T08:00:00Z' WHERE id = 'open'`,
      ).rejects.toMatchObject({ constraint_name: 'environment_episodes_seen_in_order' });
      await expect(
        client`UPDATE environment_episodes SET ended_by_episode_id = 'open' WHERE id = 'open'`,
      ).rejects.toMatchObject({ constraint_name: 'environment_episodes_successor_needs_end' });
    });
  });

  test.concurrent('a triage run names its ticket, its project and one of three triggers', async () => {
    await withSchema(async (client) => {
      const run = {
        id: 'run-1',
        trigger: 'manual',
        model: 'claude-opus-5-5',
        status: 'succeeded',
        started_at: '2026-11-13T08:00:00Z',
        ...AUDIT,
      };

      await expect(client`INSERT INTO triage_runs ${client(run)}`).rejects.toMatchObject({ column_name: 'ticket_id' });
      await expect(client`INSERT INTO triage_runs ${client({ ...run, ticket_id: 'ticket-a' })}`).rejects.toMatchObject({
        column_name: 'project_id',
      });
      await client`INSERT INTO triage_runs ${client({ ...run, ticket_id: 'ticket-a', project_id: 'project-desk' })}`;
      expect(await enumValues(client, 'triage_trigger')).toEqual(['new', 'regression', 'manual']);
      expect(await enumValues(client, 'triage_run_status')).toContain('skipped');
    });
  });

  test.concurrent('keeps one lesson per ticket', async () => {
    await withSchema(async (client) => {
      const lesson = (id: string) => ({
        id,
        ticket_id: 'ticket-a',
        closed_at: '2026-11-13T08:00:00Z',
        computed_verdict: 'missed',
        verdict: 'missed',
        ...AUDIT,
      });
      await client`INSERT INTO lessons ${client(lesson('lesson-1'))}`;

      await expect(client`INSERT INTO lessons ${client(lesson('lesson-2'))}`).rejects.toMatchObject({
        constraint_name: 'lessons_ticket_id_unique',
      });
    });
  });

  test.concurrent('a token names an existing sign-in grant or none', async () => {
    await withSchema(async (client) => {
      await client`INSERT INTO api_tokens ${client({
        id: 'token-1',
        user_id: 'user-1',
        name: 'laptop',
        token_hash: 'hash-1',
        prefix: 'dsk_a1b2',
        scopes: ['member'],
        expires_at: '2027-02-13T08:00:00Z',
        ...AUDIT,
      })}`;
      const [token] = await client<{ oauth_grant_id: string | null }[]>`SELECT oauth_grant_id FROM api_tokens`;

      await expect(client`UPDATE api_tokens SET oauth_grant_id = 'no-such-grant'`).rejects.toMatchObject({
        code: '23503',
      });
      expect(token).toEqual({ oauth_grant_id: null });
    });
  });

  test.concurrent('sign-in clients and requests have their sweep indexes', async () => {
    await withSchema(async (client) => {
      const indexes = await client<{ indexname: string; indexdef: string }[]>`
        SELECT indexname, indexdef FROM pg_indexes
        WHERE tablename IN ('oauth_clients', 'oauth_grants', 'oauth_authorizations') AND indexname LIKE '%_idx'
        ORDER BY indexname`;

      expect(indexes.map((index) => index.indexname)).toEqual([
        'oauth_authorizations_client_created_idx',
        'oauth_authorizations_unanswered_created_idx',
        'oauth_clients_live_created_idx',
        'oauth_clients_registered_from_idx',
        'oauth_grants_client_id_idx',
        'oauth_grants_user_id_idx',
      ]);
      expect(indexes.find((index) => index.indexname === 'oauth_clients_live_created_idx')?.indexdef).toContain(
        'WHERE (deleted_at IS NULL)',
      );
      expect(
        indexes.find((index) => index.indexname === 'oauth_authorizations_unanswered_created_idx')?.indexdef,
      ).toContain('grant_id IS NULL');
    });
  });

  test.concurrent('keeps one live assignment per ticket and user', async () => {
    await withSchema(async (client) => {
      const member = (id: string) => ({ id, ticket_id: 'ticket-a', user_id: 'user-1', ...AUDIT });
      await client`INSERT INTO ticket_assignees ${client(member('member-1'))}`;

      await expect(client`INSERT INTO ticket_assignees ${client(member('member-2'))}`).rejects.toMatchObject({
        code: '23505',
      });
      await client`UPDATE ticket_assignees SET deleted_at = '2026-11-13T10:00:00Z'`;
      await client`INSERT INTO ticket_assignees ${client(member('member-3'))}`;
    });
  });

  test.concurrent(
    'an attachment names a ticket and a user and refuses an empty file, an unknown type and an unknown state',
    async () => {
      await withSchema(async (client) => {
        const row = {
          id: 'attachment-1',
          ticket_id: 'ticket-a',
          object_key: 'tickets/ticket-a/attachment-1',
          file_name: 'shot.png',
          content_type: 'image/png',
          size_bytes: 70,
          state: 'ready',
          uploaded_by_user_id: 'user-1',
          ...AUDIT,
        };
        await client`INSERT INTO ticket_attachments ${client(row)}`;
        const insertOf = (id: string, changes: Record<string, string | number | null> = {}) =>
          client`INSERT INTO ticket_attachments ${client({
            ...row,
            id,
            object_key: `tickets/ticket-a/${id}`,
            ...changes,
          })}`;
        const refused: [Record<string, string | number>, Record<string, string>][] = [
          [{ ticket_id: 'no-such-ticket' }, { code: '23503' }],
          [{ uploaded_by_user_id: 'no-such-user' }, { code: '23503' }],
          [{ size_bytes: 0 }, { constraint_name: 'ticket_attachments_size_positive' }],
          [{ content_type: 'image/svg+xml' }, { constraint_name: 'ticket_attachments_content_type' }],
          [{ content_type: 'text/plain' }, { constraint_name: 'ticket_attachments_content_type' }],
          [{ state: 'deleted' }, { constraint_name: 'ticket_attachments_deleted_has_time' }],
          [{ state: 'archived' }, { code: '22P02' }],
          [{ attempts: -1 }, { constraint_name: 'ticket_attachments_attempts_not_negative' }],
          [{ object_key: row.object_key }, { constraint_name: 'ticket_attachments_object_key_key' }],
        ];
        for (const [changes, error] of refused) {
          await expect(insertOf('attachment-2', changes), JSON.stringify(changes)).rejects.toMatchObject(error);
        }
        await insertOf('attachment-3', { state: 'sweeping' });
        await insertOf('attachment-4', { content_type: 'text/markdown' });
        await insertOf('attachment-5', { content_type: 'text/html' });
        await insertOf('attachment-6', { content_type: 'application/a2ui+json' });
        const [stored] = await client<{ attempts: number; next_attempt_at: Date | null }[]>`
          SELECT attempts, next_attempt_at FROM ticket_attachments WHERE id = 'attachment-1'`;
        const indexes = await client<{ indexname: string; indexdef: string }[]>`
          SELECT indexname, indexdef FROM pg_indexes WHERE tablename = 'ticket_attachments' ORDER BY indexname`;

        expect(stored).toEqual({ attempts: 0, next_attempt_at: null });
        expect(await enumValues(client, 'ticket_attachment_state')).toEqual([
          'uploading',
          'ready',
          'deleting',
          'sweeping',
          'deleted',
          'failed',
        ]);
        expect(indexes.map((index) => index.indexname)).toEqual([
          'ticket_attachments_live_ticket_idx',
          'ticket_attachments_object_key_key',
          'ticket_attachments_pending_idx',
          'ticket_attachments_pkey',
          'ticket_attachments_ticket_id_idx',
        ]);
        expect(indexes.find((index) => index.indexname === 'ticket_attachments_live_ticket_idx')?.indexdef).toContain(
          "'uploading'",
        );
      });
    },
  );

  test.concurrent('a live relation is never to itself, repeated or a second parent', async () => {
    await withSchema(async (client) => {
      const edge = (id: string, ticket: string, related: string, kind: string) => ({
        id,
        ticket_id: ticket,
        related_ticket_id: related,
        kind,
        ...AUDIT,
      });
      const insert = (id: string, ticket: string, related: string, kind: string) =>
        client`INSERT INTO ticket_relations ${client(edge(id, ticket, related, kind))}`;

      await expect(insert('r-self', 'ticket-a', 'ticket-a', 'parent')).rejects.toMatchObject({
        constraint_name: 'ticket_relations_not_self',
      });
      await expect(insert('r-gone', 'ticket-a', 'no-such-ticket', 'parent')).rejects.toMatchObject({
        constraint_name: 'ticket_relations_related_ticket_id_tickets_id_fk',
      });
      await expect(insert('r-kind', 'ticket-a', 'ticket-b', 'sibling')).rejects.toMatchObject({ code: '22P02' });
      await insert('r-parent', 'ticket-a', 'ticket-b', 'parent');
      await expect(insert('r-second', 'ticket-a', 'ticket-c', 'parent')).rejects.toMatchObject({
        constraint_name: 'ticket_relations_one_parent_key',
      });
      await insert('r-block-b', 'ticket-a', 'ticket-b', 'blocked_by');
      await insert('r-block-c', 'ticket-a', 'ticket-c', 'blocked_by');
      await expect(insert('r-block-again', 'ticket-a', 'ticket-b', 'blocked_by')).rejects.toMatchObject({
        constraint_name: 'ticket_relations_edge_key',
      });
      await client`UPDATE ticket_relations SET deleted_at = '2026-12-18T09:00:00Z', deleted_by = 'system' WHERE id = 'r-parent'`;
      await insert('r-parent-c', 'ticket-a', 'ticket-c', 'parent');
      const live = await client<{ id: string }[]>`
        SELECT id FROM ticket_relations WHERE deleted_at IS NULL ORDER BY id`;

      expect(live.map((row) => row.id)).toEqual(['r-block-b', 'r-block-c', 'r-parent-c']);
    });
  });

  test.concurrent('only a question names whom it asks, and only a desk notice needs no actor', async () => {
    await withSchema(async (client) => {
      const comment = (id: string, kind: string, extra: Record<string, string> = {}) =>
        client`INSERT INTO ticket_comments ${client({
          id,
          ticket_id: 'ticket-a',
          author_kind: 'user',
          author_user_id: 'user-1',
          body: 'words',
          kind,
          ...extra,
          ...AUDIT,
        })}`;
      const names = { constraint_name: 'ticket_comments_only_a_question_asks' };

      await comment('q-own', 'question');
      await comment('q-named', 'question', { asked_user_id: 'user-1' });
      await expect(comment('c-asks', 'comment', { asked_user_id: 'user-1' })).rejects.toMatchObject(names);
      await expect(comment('a-nothing', 'comment', { answers_comment_id: 'no-such' })).rejects.toMatchObject({
        code: '23503',
      });
      const notice = (id: string, kind: string) =>
        client`INSERT INTO notifications ${client({
          id,
          recipient_user_id: 'user-1',
          ticket_id: 'ticket-a',
          kind,
          ...AUDIT,
        })}`;

      await expect(notice('n-asked', 'asked')).rejects.toMatchObject({
        constraint_name: 'notifications_actor_unless_the_desk',
      });
      await notice('n-reopened', 'reopened');
      await notice('n-released', 'released');
      expect(await enumValues(client, 'ticket_comment_kind')).toEqual(['comment', 'feedback', 'question']);
    });
  });

  test.concurrent('a comment or a history row of a user names the user', async () => {
    await withSchema(async (client) => {
      const comment = client`INSERT INTO ticket_comments ${client({
        id: 'comment-1',
        ticket_id: 'ticket-a',
        author_kind: 'user',
        body: 'hello',
        kind: 'comment',
        ...AUDIT,
      })}`;
      await expect(comment).rejects.toMatchObject({ constraint_name: 'ticket_comments_user_author_has_id' });
      const history = client`INSERT INTO ticket_history ${client({
        id: 'history-1',
        ticket_id: 'ticket-a',
        actor_kind: 'user',
        field: 'title',
        via: 'ui',
        ...AUDIT,
      })}`;
      await expect(history).rejects.toMatchObject({ constraint_name: 'ticket_history_user_actor_has_id' });
    });
  });
});
