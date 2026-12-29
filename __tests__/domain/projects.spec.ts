import { projects } from '@desk/database/schemas/projects.ts';
import { releaseEnvironments } from '@desk/database/schemas/release-environments.ts';
import { tickets } from '@desk/database/schemas/tickets.ts';
import { users } from '@desk/database/schemas/users.ts';
import { workflowStatuses } from '@desk/database/schemas/workflow-statuses.ts';
import { seedDefaultProject } from '@desk/database/seed.ts';
import { SYSTEM_ACCESS } from '@desk/domain/project-access.ts';
import {
  areaLabelsOfTicket,
  createProject,
  getProject,
  listProjects,
  lockProjectsExclusive,
  MAX_PROJECT_AREA_LABELS,
  MAX_PROJECT_DESCRIPTION_LENGTH,
  MAX_PROJECT_NAME_LENGTH,
  MAX_PROJECT_REFS,
  MAX_PROJECT_WORK_RULES_LENGTH,
  MAX_PROJECTS,
  normalizeProject,
  type ProjectChanges,
  type ProjectCreateInput,
  type ProjectDeps,
  type ProjectProblem,
  type ProjectRecord,
  type ProjectUpdateDeps,
  projectFor,
  projectLabel,
  removeProject,
  updateProject,
} from '@desk/domain/projects.ts';
import {
  ProjectCreateBody,
  ProjectPatchBody,
  ProjectRevisionQuery,
  toCreateInput,
  toUpdateInput,
} from '@desk/domain/projects-input.ts';
import type { TicketActor } from '@desk/domain/ticket-context.ts';
import { deskDatabaseUrl } from '@desk/resources/drizzle.ts';
import { createScope, preset } from '@pumped-fn/lite';
import { hold, LOCK_WAIT, waitingAdvisoryLocks } from '@tests/fixtures/lock-hold.ts';
import { type LoggedLine, recordingLog } from '@tests/fixtures/log.ts';
import { defaultProjectId, nextTicketKey } from '@tests/fixtures/projects.ts';
import { createTestDatabase, resolveAuthDeps } from '@tests/foundation.ts';
import { asc, eq, ne } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';

const ADMIN: TicketActor = { kind: 'user', userId: 'admin-user', via: 'api', canForce: true };
const OTHER_ADMIN: TicketActor = { kind: 'user', userId: 'other-admin', via: 'api', canForce: true };

const SHOP: ProjectCreateInput = {
  key: 'SHOP',
  name: 'shop',
  description: 'The web shop and its checkout',
  repos: ['Acme/Shop'],
  areaLabels: ['frontend', 'backend'],
  workRules: 'Start from the default branch.\nRun the tests before the pull request.',
};

const KIOSK: ProjectCreateInput = {
  key: 'KIOSK',
  name: 'kiosk',
  repos: ['acme/kiosk'],
};

function record(key: string, changes: Partial<ProjectRecord> = {}): ProjectRecord {
  return {
    id: `id-${key}`,
    key,
    name: key.toLowerCase(),
    description: null,
    isDefault: false,
    repos: [],
    areaLabels: [],
    issueLabels: [],
    workRules: null,
    privacy: 'standard',
    agentEnabled: true,
    agentDailyUsdCap: null,
    revision: 1,
    ...changes,
  };
}

async function withProjects<T>(run: (deps: ProjectUpdateDeps, logged: LoggedLine[]) => Promise<T>): Promise<T> {
  const database = await createTestDatabase('seeded');
  const scope = createScope({ presets: [preset(deskDatabaseUrl, database.url)] });
  try {
    const auth = await resolveAuthDeps(scope);
    const { log, lines } = recordingLog();
    return await run({ db: auth.db, clock: auth.clock, ids: auth.ids, access: SYSTEM_ACCESS, log }, lines);
  } finally {
    await scope.dispose();
    await database.dispose();
  }
}

async function created(deps: ProjectDeps, input: ProjectCreateInput) {
  const result = await createProject(deps, input, ADMIN);
  if (result.status !== 'created') throw new Error(result.status);
  return result.project;
}

const keysOf = async (deps: ProjectDeps) => (await listProjects(deps)).map((project) => project.key);

const stored = (deps: ProjectDeps) => deps.db.select().from(projects).orderBy(asc(projects.key));

async function person(deps: ProjectDeps, id: string, handle: string, displayName: string | null) {
  await deps.db
    .insert(users)
    .values({ id, handle, displayName, role: 'admin', createdAt: deps.clock.nowDate(), createdBy: 'test' });
}

async function savedAt(deps: ProjectDeps, key: string): Promise<string> {
  const [row] = await deps.db.select().from(projects).where(eq(projects.key, key));
  const at = row?.updatedAt ?? row?.createdAt;
  if (at === undefined) throw new Error(`no project ${key}`);
  return deps.clock.fromDate(at).toString();
}

function holdingProjects(deps: ProjectDeps) {
  return hold(deps.db, async (tx) => {
    await lockProjectsExclusive(tx);
  });
}

async function fileTicket(deps: ProjectDeps, projectId: string): Promise<string> {
  const [backlog] = await deps.db
    .select({ id: workflowStatuses.id })
    .from(workflowStatuses)
    .where(eq(workflowStatuses.key, 'backlog'));
  const id = deps.ids.generate();
  await deps.db.insert(tickets).values({
    id,
    title: 'probe',
    statusId: backlog?.id ?? '',
    statusSince: deps.clock.nowDate(),
    source: 'desk',
    ...(await nextTicketKey(deps.db, projectId)),
    projectId,
    createdAt: deps.clock.nowDate(),
    createdBy: 'test',
  });
  return id;
}

async function idOf(deps: ProjectDeps, key: string): Promise<string> {
  const [row] = await deps.db.select({ id: projects.id }).from(projects).where(eq(projects.key, key));
  if (row === undefined) throw new Error(`no project ${key}`);
  return row.id;
}

describe('projectFor', () => {
  const LIST = [
    record('KIOSK', { repos: [{ repo: 'acme/kiosk', issues: 'all' }] }),
    record('SHOP', { isDefault: true, repos: [{ repo: 'acme/shop', issues: 'all' }] }),
  ];

  test.concurrent.each([
    ['a mirrored issue of a listed repository, in any letter case', 'Acme/Kiosk', 'KIOSK'],
    ['the default when the repository is in no project', 'someone/else', 'SHOP'],
    ['the default when the ticket has no repository', null, 'SHOP'],
  ])('picks %s', (_name, githubRepo, key) => {
    expect(projectFor(LIST, { githubRepo })).toEqual(LIST.find((project) => project.key === key));
  });

  test.concurrent('answers null when there is nothing to pick from', () => {
    expect(projectFor([], { githubRepo: 'acme/shop' })).toBeNull();
  });
});

describe('projectLabel', () => {
  const LIST = [record('KIOSK', { name: 'Kiosk', repos: [{ repo: 'acme/kiosk', issues: 'off' }] })];

  test.concurrent('names the repository after the project that holds it, in any letter case', () => {
    expect(projectLabel(LIST, 'Acme/KIOSK')).toBe('Kiosk');
  });

  test.concurrent('falls back to the repository name without its owner', () => {
    expect(projectLabel(LIST, 'acme/shop-mobile')).toBe('shop-mobile');
    expect(projectLabel([], 'acme/shop-mobile')).toBe('shop-mobile');
  });
});

describe('the project bodies', () => {
  test.concurrent('a create body keeps only what was sent, and a patch keeps only what changes', () => {
    const create = ProjectCreateBody.parse({ key: 'SHOP', name: 'shop' });
    const patch = ProjectPatchBody.parse({ revision: 2, description: null, repos: [] });

    expect(toCreateInput(create)).toEqual({ key: 'SHOP', name: 'shop' });
    expect(toUpdateInput('SHOP', patch)).toEqual({ key: 'SHOP', revision: 2, description: null, repos: [] });
  });

  test.concurrent.each([
    ['a create without a key', ProjectCreateBody, { name: 'shop' }],
    ['a create without a name', ProjectCreateBody, { key: 'SHOP' }],
    ['an unknown field', ProjectCreateBody, { key: 'SHOP', name: 'shop', position: 1 }],
    ['a patch without a revision', ProjectPatchBody, { name: 'shop' }],
    ['a patch that tries to change the key', ProjectPatchBody, { revision: 1, key: 'NEW' }],
    ['a revision below one', ProjectPatchBody, { revision: 0 }],
    ['a name far beyond any limit', ProjectPatchBody, { revision: 1, name: 'n'.repeat(201) }],
  ])('refuses %s', (_name, schema, body) => {
    expect(schema.safeParse(body).success).toBe(false);
  });

  test.concurrent('the revision of a removal is read from the query string', () => {
    expect(ProjectRevisionQuery.parse({ revision: '3' })).toEqual({ revision: 3 });
    expect([undefined, '', 'x', '0'].map((revision) => ProjectRevisionQuery.safeParse({ revision }).success)).toEqual([
      false,
      false,
      false,
      false,
    ]);
  });
});

describe('normalizeProject', () => {
  const invalid = (field: ProjectProblem['field'], code: ProjectProblem['code'] = 'invalid'): ProjectProblem => ({
    field,
    code,
  });

  const REFUSED: [string, ProjectChanges, ProjectProblem[]][] = [
    ['a blank name', { name: '   ' }, [invalid('name')]],
    ['a name longer than the limit', { name: 'n'.repeat(MAX_PROJECT_NAME_LENGTH + 1) }, [invalid('name')]],
    ['a name with a line break', { name: 'one\ntwo' }, [invalid('name')]],
    ['a name with a control character', { name: 'one\u0000two' }, [invalid('name')]],
    [
      'a description longer than the limit',
      { description: 'd '.repeat(MAX_PROJECT_DESCRIPTION_LENGTH) },
      [invalid('description')],
    ],
    ['a description with a control character', { description: 'one\u0000two' }, [invalid('description')]],
    [
      'work rules longer than the limit',
      { workRules: 'r '.repeat(MAX_PROJECT_WORK_RULES_LENGTH) },
      [invalid('workRules')],
    ],
    ['work rules with a control character', { workRules: 'one\u001btwo' }, [invalid('workRules')]],
    ['a repository that is not owner/name', { repos: ['acme/shop', 'not-a-repo'] }, [invalid('repos')]],
    ['an area label outside the label pattern', { areaLabels: ['Back End'] }, [invalid('areaLabels')]],
    [
      'more repositories than the limit',
      { repos: Array.from({ length: MAX_PROJECT_REFS + 1 }, (_, index) => `owner/repo-${index}`) },
      [invalid('repos', 'too_many')],
    ],
    [
      'more area labels than the limit',
      { areaLabels: Array.from({ length: MAX_PROJECT_AREA_LABELS + 1 }, (_, index) => `area-${index}`) },
      [invalid('areaLabels', 'too_many')],
    ],
  ];

  test.concurrent.each(REFUSED)('refuses %s', async (_name, input, problems) => {
    expect(normalizeProject(input).problems).toEqual(problems);
  });

  test.concurrent('reports every problem, not only the first', async () => {
    const normalized = normalizeProject({ name: '', repos: ['nope'] });

    expect(normalized.problems).toEqual([invalid('name'), invalid('repos')]);
  });

  test.concurrent('trims, lower-cases repositories, sorts the lists and reads blank text as none', async () => {
    const normalized = normalizeProject({
      name: '  Kiosk  ',
      description: '   ',
      workRules: '\n Run the tests first. \n',
      repos: [' Acme/Kiosk ', 'acme/kiosk', 'a/b'],
      areaLabels: ['frontend', 'backend'],
    });

    expect(normalized).toEqual({
      problems: [],
      changes: {
        name: 'Kiosk',
        description: null,
        workRules: 'Run the tests first.',
        repos: [
          { repo: 'a/b', issues: 'all' },
          { repo: 'acme/kiosk', issues: 'all' },
        ],
        areaLabels: ['backend', 'frontend'],
      },
    });
  });
});

describe('createProject', () => {
  test.concurrent('stores every setting and reads it back, the default first and then by name', async () => {
    await withProjects(async (deps) => {
      const shop = await created(deps, SHOP);
      await created(deps, { key: 'ARCHIVE', name: 'archive' });

      expect(shop).toEqual({
        key: 'SHOP',
        name: 'shop',
        description: 'The web shop and its checkout',
        isDefault: false,
        repos: [{ repo: 'acme/shop', issues: 'all' }],
        areaLabels: ['backend', 'frontend'],
        issueLabels: [],
        workRules: 'Start from the default branch.\nRun the tests before the pull request.',
        privacy: 'standard',
        agentEnabled: true,
        agentDailyUsdCap: null,
        revision: 1,
      });
      expect(await getProject(deps, 'SHOP')).toEqual(shop);
      expect(await keysOf(deps)).toEqual(['DESK', 'ARCHIVE', 'SHOP']);
      expect(await getProject(deps, 'NOPE')).toBeNull();
    });
  });

  test.concurrent('a new default takes the mark from the old one in the same step', async () => {
    await withProjects(async (deps) => {
      await created(deps, { ...SHOP, isDefault: true });

      const listed = await listProjects(deps);

      expect(listed.map((project) => [project.key, project.isDefault, project.revision])).toEqual([
        ['SHOP', true, 1],
        ['DESK', false, 2],
      ]);
    });
  });

  test.concurrent.each(['A', 'shop', 'shop-app', '1SHOP', 'ABCDEFGHIJK', 'SH OP', 'SH_OP', ''])(
    'refuses the key %j',
    async (key) => {
      await withProjects(async (deps) => {
        const refused = await createProject(deps, { key, name: 'shop' }, ADMIN);

        expect(refused).toEqual({
          status: 'invalid_project',
          problems: [{ field: 'key', code: 'invalid' }],
        });
        expect(await keysOf(deps)).toEqual(['DESK']);
      });
    },
  );

  test.concurrent.each(['AB', 'INF', 'SHOP2', 'ABCDEFGHIJ'])('accepts the key %s', async (key) => {
    await withProjects(async (deps) => {
      expect((await created(deps, { key, name: 'other' })).key).toBe(key);
    });
  });

  test.concurrent('a key that was used once is never free again, also after the project is removed', async () => {
    await withProjects(async (deps) => {
      await created(deps, SHOP);
      const taken = await createProject(deps, { key: 'SHOP', name: 'other' }, ADMIN);
      await removeProject(deps, { key: 'SHOP', revision: 1 }, ADMIN);
      const afterRemoval = await createProject(deps, { key: 'SHOP', name: 'other' }, ADMIN);

      const refusal = { status: 'key_taken', conflicts: [{ value: 'SHOP', key: 'SHOP' }] };
      expect([taken, afterRemoval]).toEqual([refusal, refusal]);
      expect(await keysOf(deps)).toEqual(['DESK']);
    });
  });

  test.concurrent('refuses a name or a repository of another live project, naming what collides', async () => {
    await withProjects(async (deps) => {
      await created(deps, SHOP);
      const before = await stored(deps);

      const name = await createProject(deps, { key: 'OTHER', name: 'Shop' }, ADMIN);
      const repo = await createProject(deps, { key: 'OTHER', name: 'other', repos: ['ACME/shop'] }, ADMIN);

      expect(name).toEqual({ status: 'name_taken', conflicts: [{ value: 'Shop', key: 'SHOP' }] });
      expect(repo).toEqual({ status: 'repo_issues_taken', conflicts: [{ value: 'acme/shop', key: 'SHOP' }] });
      expect(await stored(deps)).toEqual(before);
    });
  });

  test.concurrent('the name and repositories of a removed project are free again', async () => {
    await withProjects(async (deps) => {
      await created(deps, SHOP);
      await removeProject(deps, { key: 'SHOP', revision: 1 }, ADMIN);

      const again = await createProject(deps, { ...SHOP, key: 'SHOP2' }, ADMIN);

      expect(again.status).toBe('created');
    });
  });

  test.concurrent(`holds at most ${MAX_PROJECTS} live projects`, async () => {
    await withProjects(async (deps) => {
      await deps.db.insert(projects).values(
        Array.from({ length: MAX_PROJECTS - 1 }, (_, index) => ({
          id: deps.ids.generate(),
          key: `P${index}`,
          name: `project-${index}`,
          createdAt: deps.clock.nowDate(),
          createdBy: 'test',
        })),
      );

      const refused = await createProject(deps, KIOSK, ADMIN);

      expect(refused).toEqual({
        status: 'invalid_project',
        problems: [{ field: 'projects', code: 'too_many' }],
      });
    });
  });

  test.concurrent.for([
    ['the same key', { key: 'SHOP', name: 'other' }, 'key_taken'],
    ['the same repository', { key: 'OTHER', name: 'other', repos: ['acme/shop'] }, 'repo_issues_taken'],
    ['the same name', { key: 'OTHER', name: 'SHOP' }, 'name_taken'],
  ] as const)('of two creations at once with %s, exactly one wins', async ([, second, refusal], { expect }) => {
    await withProjects(async (deps) => {
      const barrier = holdingProjects(deps);
      await barrier.ready;

      const first = createProject(deps, SHOP, ADMIN);
      await expect.poll(() => waitingAdvisoryLocks(deps.db), LOCK_WAIT).toBe(1);
      const other = createProject(deps, second, OTHER_ADMIN);
      await expect.poll(() => waitingAdvisoryLocks(deps.db), LOCK_WAIT).toBe(2);
      barrier.release();
      await barrier.done;

      const results = await Promise.all([first, other]);
      expect(results.map((result) => result.status).sort()).toEqual(['created', refusal].sort());
      expect(await keysOf(deps)).toHaveLength(2);
    });
  });
});

describe('updateProject', () => {
  test.concurrent('logs a change of the privacy profile with the project, both profiles and the person', async () => {
    await withProjects(async (deps, logged) => {
      const shop = await created(deps, SHOP);

      await updateProject(deps, { key: 'SHOP', revision: 1, name: 'webshop' }, ADMIN);
      const changed = await updateProject(deps, { key: 'SHOP', revision: 2, privacy: 'healthcare-de' }, ADMIN);
      await updateProject(deps, { key: 'SHOP', revision: 3, privacy: 'healthcare-de' }, ADMIN);
      await updateProject(deps, { key: 'SHOP', revision: 1, privacy: 'off' }, OTHER_ADMIN);

      expect(shop.privacy).toBe('standard');
      expect(changed).toMatchObject({ status: 'updated', project: { privacy: 'healthcare-de', revision: 3 } });
      expect(logged).toEqual([
        {
          level: 'info',
          msg: 'desk project privacy profile changed',
          attributes: { project: 'SHOP', from: 'standard', to: 'healthcare-de', actor: 'admin-user' },
        },
      ]);
    });
  });

  test.concurrent('changes only what is sent, raises the revision and clears a text with null', async () => {
    await withProjects(async (deps) => {
      const shop = await created(deps, SHOP);

      const renamed = await updateProject(deps, { key: 'SHOP', revision: 1, name: 'webshop' }, ADMIN);
      const cleared = await updateProject(
        deps,
        { key: 'SHOP', revision: 2, description: null, workRules: '', repos: [], areaLabels: ['infra'] },
        ADMIN,
      );

      expect(renamed).toEqual({ status: 'updated', project: { ...shop, name: 'webshop', revision: 2 } });
      expect(cleared).toEqual({
        status: 'updated',
        project: {
          ...shop,
          name: 'webshop',
          description: null,
          workRules: null,
          repos: [],
          areaLabels: ['infra'],
          revision: 3,
        },
      });
      expect(await getProject(deps, 'SHOP')).toEqual(cleared.status === 'updated' ? cleared.project : null);
    });
  });

  test.concurrent('writes nothing for a change that changes nothing', async () => {
    await withProjects(async (deps) => {
      await created(deps, SHOP);
      const before = await stored(deps);

      const same = await updateProject(deps, { key: 'SHOP', revision: 1, name: 'shop', repos: ['ACME/shop'] }, ADMIN);

      expect(same).toMatchObject({ status: 'updated', project: { revision: 1 } });
      expect(await stored(deps)).toEqual(before);
    });
  });

  test.concurrent('moves the default mark in one step and never leaves the desk without a default', async () => {
    await withProjects(async (deps) => {
      await created(deps, SHOP);

      const moved = await updateProject(deps, { key: 'SHOP', revision: 1, isDefault: true }, ADMIN);
      const unmarked = await updateProject(deps, { key: 'SHOP', revision: 2, isDefault: false }, ADMIN);

      expect(moved).toMatchObject({ status: 'updated', project: { isDefault: true, revision: 2 } });
      expect(unmarked).toEqual({ status: 'default_project' });
      expect((await listProjects(deps)).map((project) => [project.key, project.isDefault, project.revision])).toEqual([
        ['SHOP', true, 2],
        ['DESK', false, 2],
      ]);
    });
  });

  test.concurrent('refuses collisions, invalid values and unknown keys and stores nothing', async () => {
    await withProjects(async (deps) => {
      await created(deps, SHOP);
      await created(deps, KIOSK);
      const before = await stored(deps);
      const change = (changes: ProjectChanges) => updateProject(deps, { key: 'KIOSK', revision: 1, ...changes }, ADMIN);

      const name = await change({ name: 'SHOP' });
      const repo = await change({ repos: ['acme/kiosk', 'acme/shop'] });
      const bad = await change({ name: ' ' });
      const unknown = await updateProject(deps, { key: 'NOPE', revision: 1, name: 'x' }, ADMIN);

      expect(name).toEqual({ status: 'name_taken', conflicts: [{ value: 'SHOP', key: 'SHOP' }] });
      expect(repo).toEqual({ status: 'repo_issues_taken', conflicts: [{ value: 'acme/shop', key: 'SHOP' }] });
      expect(bad).toEqual({ status: 'invalid_project', problems: [{ field: 'name', code: 'invalid' }] });
      expect(unknown).toEqual({ status: 'project_not_found' });
      expect(await stored(deps)).toEqual(before);
    });
  });

  test.concurrent('a stale revision is refused with the current project and stores nothing', async () => {
    await withProjects(async (deps) => {
      await created(deps, SHOP);
      await updateProject(deps, { key: 'SHOP', revision: 1, name: 'webshop' }, ADMIN);
      const current = await getProject(deps, 'SHOP');

      const stale = await updateProject(deps, { key: 'SHOP', revision: 1, description: 'mine' }, OTHER_ADMIN);

      expect(stale).toEqual({
        status: 'project_changed',
        project: current,
        changedBy: null,
        changedAt: await savedAt(deps, 'SHOP'),
      });
      expect(await getProject(deps, 'SHOP')).toEqual(current);
    });
  });

  test.concurrent('a stale revision names who saved last, by display name or else by handle', async () => {
    await withProjects(async (deps) => {
      await person(deps, ADMIN.userId ?? '', 'farah', 'Farah Haddad');
      await person(deps, OTHER_ADMIN.userId ?? '', 'bob', null);
      await created(deps, SHOP);
      const stale = () => updateProject(deps, { key: 'SHOP', revision: 1, description: 'mine' }, OTHER_ADMIN);

      await updateProject(deps, { key: 'SHOP', revision: 1, name: 'webshop' }, ADMIN);
      const byFarah = await stale();
      await updateProject(deps, { key: 'SHOP', revision: 2, name: 'storefront' }, OTHER_ADMIN);
      const byBob = await stale();
      const removal = await removeProject(deps, { key: 'SHOP', revision: 1 }, ADMIN);

      expect(byFarah).toMatchObject({ status: 'project_changed', changedBy: 'Farah Haddad' });
      expect(byBob).toMatchObject({ changedBy: 'bob', changedAt: await savedAt(deps, 'SHOP') });
      expect(removal).toMatchObject({ status: 'project_changed', changedBy: 'bob' });
    });
  });

  test.concurrent(
    'of two admins who edit one project at once, the second gets project_changed and nothing is lost',
    async ({ expect }) => {
      await withProjects(async (deps) => {
        await created(deps, SHOP);
        const barrier = holdingProjects(deps);
        await barrier.ready;

        const first = updateProject(deps, { key: 'SHOP', revision: 1, name: 'webshop' }, ADMIN);
        await expect.poll(() => waitingAdvisoryLocks(deps.db), LOCK_WAIT).toBe(1);
        const second = updateProject(deps, { key: 'SHOP', revision: 1, description: 'mine' }, OTHER_ADMIN);
        await expect.poll(() => waitingAdvisoryLocks(deps.db), LOCK_WAIT).toBe(2);
        barrier.release();
        await barrier.done;

        const [won, lost] = await Promise.all([first, second]);
        expect(won.status).toBe('updated');
        expect(lost).toEqual({
          status: 'project_changed',
          project: won.status === 'updated' ? won.project : null,
          changedBy: null,
          changedAt: await savedAt(deps, 'SHOP'),
        });
        expect(await getProject(deps, 'SHOP')).toMatchObject({
          name: 'webshop',
          description: 'The web shop and its checkout',
          revision: 2,
        });
      });
    },
  );
});

describe('a privacy profile that hides less', () => {
  const WEAKER = [
    ['healthcare-de', 'standard'],
    ['healthcare-de', 'off'],
    ['standard', 'off'],
  ] as const;

  test.concurrent.each(WEAKER)('from %s to %s is refused without the yes and changes nothing', async (from, to) => {
    await withProjects(async (deps, logged) => {
      await created(deps, { ...SHOP, privacy: from });
      const before = await stored(deps);

      const unasked = await updateProject(deps, { key: 'SHOP', revision: 1, privacy: to, name: 'webshop' }, ADMIN);
      const declined = await updateProject(
        deps,
        { key: 'SHOP', revision: 1, privacy: to, weakenPrivacy: false },
        ADMIN,
      );

      expect(unasked).toEqual({ status: 'privacy_weaker', from, to });
      expect(declined).toEqual(unasked);
      expect(await stored(deps)).toEqual(before);
      expect(logged).toEqual([]);
    });
  });

  test.concurrent.each(WEAKER)('from %s to %s is stored and logged with the yes', async (from, to) => {
    await withProjects(async (deps, logged) => {
      await created(deps, { ...SHOP, privacy: from });

      const changed = await updateProject(deps, { key: 'SHOP', revision: 1, privacy: to, weakenPrivacy: true }, ADMIN);

      expect(changed).toMatchObject({ status: 'updated', project: { privacy: to, revision: 2 } });
      expect((await getProject(deps, 'SHOP'))?.privacy).toBe(to);
      expect(logged).toEqual([
        {
          level: 'info',
          msg: 'desk project privacy profile changed',
          attributes: { project: 'SHOP', from, to, actor: 'admin-user' },
        },
      ]);
    });
  });

  test.concurrent('a stronger profile and the same one need no yes', async () => {
    await withProjects(async (deps) => {
      await created(deps, { ...SHOP, privacy: 'off' });

      const stronger = await updateProject(deps, { key: 'SHOP', revision: 1, privacy: 'standard' }, ADMIN);
      const strongest = await updateProject(deps, { key: 'SHOP', revision: 2, privacy: 'healthcare-de' }, ADMIN);
      const same = await updateProject(
        deps,
        { key: 'SHOP', revision: 3, privacy: 'healthcare-de', description: 'The shop' },
        ADMIN,
      );

      expect(stronger).toMatchObject({ status: 'updated', project: { privacy: 'standard' } });
      expect(strongest).toMatchObject({ status: 'updated', project: { privacy: 'healthcare-de' } });
      expect(same).toMatchObject({ status: 'updated', project: { privacy: 'healthcare-de', revision: 4 } });
    });
  });

  test.concurrent('is answered after a stale revision and after the other refusals', async () => {
    await withProjects(async (deps) => {
      await created(deps, { ...SHOP, privacy: 'healthcare-de' });
      await created(deps, KIOSK);
      const weaker = { key: 'SHOP', privacy: 'off' } as const;

      const stale = await updateProject(deps, { ...weaker, revision: 7 }, ADMIN);
      const taken = await updateProject(deps, { ...weaker, revision: 1, name: 'kiosk' }, ADMIN);

      expect(stale).toMatchObject({ status: 'project_changed', project: { revision: 1 } });
      expect(taken).toMatchObject({ status: 'name_taken' });
    });
  });

  test.concurrent('may be chosen freely for a new project', async () => {
    await withProjects(async (deps) => {
      const result = await createProject(deps, { ...KIOSK, privacy: 'off' }, ADMIN);

      expect(result).toMatchObject({ status: 'created', project: { privacy: 'off' } });
    });
  });
});

describe('removeProject', () => {
  test.concurrent('removes a project without live tickets and keeps its row', async () => {
    await withProjects(async (deps) => {
      await created(deps, SHOP);

      const removed = await removeProject(deps, { key: 'SHOP', revision: 1 }, ADMIN);
      const again = await removeProject(deps, { key: 'SHOP', revision: 2 }, ADMIN);

      expect(removed).toEqual({ status: 'removed', key: 'SHOP' });
      expect(again).toEqual({ status: 'project_not_found' });
      expect(await keysOf(deps)).toEqual(['DESK']);
      const [row] = await deps.db.select().from(projects).where(eq(projects.key, 'SHOP'));
      expect([row?.deletedBy, row?.revision]).toEqual(['admin-user', 2]);
    });
  });

  test.concurrent('refuses the default project and a stale revision', async () => {
    await withProjects(async (deps) => {
      const shop = await created(deps, SHOP);

      const theDefault = await removeProject(deps, { key: 'DESK', revision: 1 }, ADMIN);
      const stale = await removeProject(deps, { key: 'SHOP', revision: 7 }, ADMIN);

      expect(theDefault).toEqual({ status: 'default_project' });
      expect(stale).toEqual({
        status: 'project_changed',
        project: shop,
        changedBy: null,
        changedAt: await savedAt(deps, 'SHOP'),
      });
      expect(await keysOf(deps)).toEqual(['DESK', 'SHOP']);
    });
  });

  test.concurrent(
    'refuses a project with live tickets, with the count, and removes it once they are gone',
    async () => {
      await withProjects(async (deps) => {
        await created(deps, KIOSK);
        const kiosk = await idOf(deps, 'KIOSK');
        const first = await fileTicket(deps, kiosk);
        await fileTicket(deps, kiosk);
        await fileTicket(deps, await defaultProjectId(deps.db));
        const remove = () => removeProject(deps, { key: 'KIOSK', revision: 1 }, ADMIN);

        const refused = await remove();
        await deps.db
          .update(tickets)
          .set({ deletedAt: deps.clock.nowDate(), deletedBy: 'test' })
          .where(eq(tickets.id, first));
        const stillRefused = await remove();
        await deps.db.update(tickets).set({ deletedAt: deps.clock.nowDate(), deletedBy: 'test' });
        const removed = await remove();

        expect(refused).toEqual({ status: 'project_in_use', tickets: 2 });
        expect(stillRefused).toEqual({ status: 'project_in_use', tickets: 1 });
        expect(removed).toEqual({ status: 'removed', key: 'KIOSK' });
      });
    },
  );
});

describe('project texts', () => {
  test.concurrent(
    'an admin writes names, descriptions and work rules as they are: only length and control characters count',
    async () => {
      await withProjects(async (deps) => {
        const workRules = [
          'Run `task check` before you push.',
          'Read docs/plan.md first. Release on Tuesdays.',
          'Ask in the Shop Platform channel before a schema change.',
        ].join('\n\t');

        const made = await created(deps, { key: 'KIOSK', name: 'Kiosk App', description: workRules, workRules });
        const changed = await updateProject(
          deps,
          { key: 'KIOSK', revision: 1, workRules: 'Write to max.mustermann@example.com before 2026-12-31.' },
          ADMIN,
        );

        expect(made).toMatchObject({ name: 'Kiosk App', description: workRules, workRules });
        expect(changed).toMatchObject({
          status: 'updated',
          project: { workRules: 'Write to max.mustermann@example.com before 2026-12-31.' },
        });
      });
    },
  );
});

describe('areaLabelsOfTicket', () => {
  test.concurrent('answers the labels of the project of the ticket and of no other', async () => {
    await withProjects(async (deps) => {
      await created(deps, SHOP);
      await created(deps, { ...KIOSK, areaLabels: ['kiosk-screen'] });
      const inShop = await fileTicket(deps, await idOf(deps, 'SHOP'));
      const inKiosk = await fileTicket(deps, await idOf(deps, 'KIOSK'));
      const inDefault = await fileTicket(deps, await defaultProjectId(deps.db));

      expect(await areaLabelsOfTicket(deps.db, inShop)).toEqual(['backend', 'frontend']);
      expect(await areaLabelsOfTicket(deps.db, inKiosk)).toEqual(['kiosk-screen']);
      expect(await areaLabelsOfTicket(deps.db, inDefault)).toEqual([]);
      expect(await areaLabelsOfTicket(deps.db, 'no-such-ticket')).toEqual([]);
    });
  });
});

describe('seedDefaultProject', () => {
  const seed = (deps: ProjectDeps) =>
    seedDefaultProject(deps.db, { ids: deps.ids, now: deps.clock.nowDate(), actor: 'system' });

  test.concurrent('an empty desk gets one default project, key DESK and name Default, once', async () => {
    await withProjects(async (deps) => {
      await deps.db.delete(releaseEnvironments);
      await deps.db.delete(projects);

      const first = await seed(deps);
      const second = await seed(deps);

      expect([first, second]).toEqual([
        { projects: 1, environments: 3 },
        { projects: 0, environments: 0 },
      ]);
      expect(await listProjects(deps)).toEqual([
        {
          key: 'DESK',
          name: 'Default',
          description: null,
          isDefault: true,
          repos: [],
          areaLabels: [],
          issueLabels: [],
          workRules: null,
          privacy: 'standard',
          agentEnabled: true,
          agentDailyUsdCap: null,
          revision: 1,
        },
      ]);
    });
  });

  test.concurrent('leaves a desk that has projects alone, also when the seeded one was removed', async () => {
    await withProjects(async (deps) => {
      await created(deps, { ...SHOP, isDefault: true });
      await removeProject(deps, { key: 'DESK', revision: 2 }, ADMIN);
      await deps.db.delete(projects).where(ne(projects.key, 'DESK'));

      expect(await seed(deps)).toEqual({ projects: 0, environments: 0 });
      expect(await listProjects(deps)).toEqual([]);
    });
  });

  test.concurrent(
    'waits for a save in progress and seeds nothing once that save has stored a project',
    async ({ expect }) => {
      await withProjects(async (deps) => {
        await deps.db.delete(releaseEnvironments);
        await deps.db.delete(projects);
        const saveInProgress = hold(deps.db, async (tx) => {
          await lockProjectsExclusive(tx);
          await tx.insert(projects).values({
            id: deps.ids.generate(),
            key: 'SHOP',
            name: 'shop',
            isDefault: true,
            createdAt: deps.clock.nowDate(),
            createdBy: 'test',
          });
        });
        await saveInProgress.ready;

        const seeding = seed(deps);
        await expect.poll(() => waitingAdvisoryLocks(deps.db), LOCK_WAIT).toBe(1);
        saveInProgress.release();
        await saveInProgress.done;

        expect(await seeding).toEqual({ projects: 0, environments: 0 });
        expect(await keysOf(deps)).toEqual(['SHOP']);
      });
    },
  );
});
