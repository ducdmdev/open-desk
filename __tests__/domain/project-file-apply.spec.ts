import { errorSources } from '@desk/database/schemas/error-sources.ts';
import { ignoreRules } from '@desk/database/schemas/ignore-rules.ts';
import { projects } from '@desk/database/schemas/projects.ts';
import { ticketEnvironmentStates } from '@desk/database/schemas/ticket-environment-states.ts';
import { ticketFixes } from '@desk/database/schemas/ticket-fixes.ts';
import { tickets } from '@desk/database/schemas/tickets.ts';
import {
  createErrorSource,
  deleteErrorSource,
  listErrorSources,
  updateErrorSource,
} from '@desk/domain/error-sources.ts';
import { createIgnoreRule, listIgnoreRules, setIgnoreRuleEnabled } from '@desk/domain/ignore-rules.ts';
import { ingestEvents } from '@desk/domain/ingest.ts';
import { createProject, getProject, removeProject, updateProject } from '@desk/domain/projects.ts';
import { listReleaseEnvironments, replaceReleaseEnvironments } from '@desk/domain/release-environments.ts';
import { backendLogEvent } from '@tests/fixtures/error-events.ts';
import { exampleFile, type FileDesk, lines, withFileDesk } from '@tests/fixtures/project-file.ts';
import { eq, isNull } from 'drizzle-orm';
import { describe, test } from 'vitest';

const SHOP = `
version: 1
project:
  key: SHOP
  name: Online shop
  privacy: standard
  repositories: [acme/shop, acme/kiosk]
  areaLabels: [cart, checkout]
environments:
  - key: staging
    name: Staging
    status: Ready on staging
    version: { url: https://staging.shop.example.com/version }
    repository: acme/shop
    enabled: true
  - key: production
    name: Production
    version: { url: https://shop.example.com/version }
    repository: acme/kiosk
    closing: true
    enabled: true
sources:
  - key: shop-web
    name: Shop web
    kind: http
    environment: production
  - key: shop-old
    name: Old shop
    kind: http
    environment: production
ignore:
  - message: "*ResizeObserver loop*"
    reason: Browser noise
  - service: healthcheck
    reason: Noise
`;

function without(text: string, from: string, to: string): string {
  const start = text.indexOf(from);
  const end = text.indexOf(to);
  return text.slice(0, start) + text.slice(end);
}

async function projectRow(desk: FileDesk, key: string) {
  const [row] = await desk.db.select().from(projects).where(eq(projects.key, key));
  if (row === undefined) throw new Error(`no project ${key}`);
  return row;
}

function send(desk: FileDesk, errorSourceKey: string, message: string) {
  const event = backendLogEvent({
    naturalKey: `logs|${message}`,
    rawDigest: 'b'.repeat(64),
    message,
    traceId: null,
    spanId: null,
    errorCode: message,
  });
  return ingestEvents(
    { ...desk.deps, sourceKinds: desk.auth.sourceKinds, redact: desk.redact, fingerprint: desk.fingerprint },
    { errorSourceKey, events: [event] },
  );
}

describe('the example files', () => {
  test.concurrent.for(['minimal.yaml', 'full.yaml', 'dev.yaml'])(
    '%s: the dry run says what the run does, and the second run writes nothing',
    async (name, { expect }) => {
      await withFileDesk(async (desk) => {
        const empty = await desk.snapshot();
        const planned = await desk.apply(exampleFile(name), { dryRun: true });
        expect(planned.status).toBe('planned');
        expect(await desk.snapshot()).toBe(empty);
        const applied = await desk.apply(exampleFile(name));
        expect(applied.status).toBe('applied');
        expect(applied.changes).toEqual(planned.changes);
        expect(applied.warnings).toEqual(planned.warnings);
        const written = await desk.snapshot();
        expect(written).not.toBe(empty);
        const again = await desk.apply(exampleFile(name));
        expect(again).toMatchObject({ status: 'unchanged', changes: [], kept: [] });
        expect(await desk.snapshot()).toBe(written);
        expect((await desk.apply(exampleFile(name), { dryRun: true })).status).toBe('unchanged');
      });
    },
  );
});

describe('two example files that share one repository', () => {
  test.concurrent('apply one after the other, and the second run of each writes nothing', async ({ expect }) => {
    await withFileDesk(async (desk) => {
      for (const name of ['monorepo-shop.yaml', 'monorepo-kiosk.yaml']) {
        const planned = await desk.apply(exampleFile(name), { dryRun: true });
        const applied = await desk.apply(exampleFile(name));
        expect([planned.status, applied.status]).toEqual(['planned', 'applied']);
        expect(applied.changes).toEqual(planned.changes);
      }
      const written = await desk.snapshot();
      for (const name of ['monorepo-shop.yaml', 'monorepo-kiosk.yaml']) {
        expect(await desk.apply(exampleFile(name))).toMatchObject({ status: 'unchanged', changes: [], kept: [] });
      }
      expect(await desk.snapshot()).toBe(written);
    });
  });
});

describe('the plan of new entries', () => {
  test.concurrent(
    'says what matters of each: status, closing, version address, reason, services',
    async ({ expect }) => {
      await withFileDesk(async (desk) => {
        const file = SHOP.replace('name: Shop web', 'name: Shop web\n    services: [web-shop, checkout]')
          .replace('name: Old shop', 'name: Old shop\n    enabled: false')
          .replace('    reason: Noise', '    reason: Noise\n    enabled: false');

        const planned = lines(await desk.apply(file, { dryRun: true }));

        expect(planned).toEqual(
          expect.arrayContaining([
            '+ environment staging "Staging" (status Ready on staging, version address https://staging.shop.example.com/version)',
            '+ environment production "Production" (closing, version address https://shop.example.com/version)',
            '+ source shop-web "Shop web" (http, production, services web-shop, checkout)',
            '+ source shop-old "Old shop" (http, production, off)',
            '+ ignore rule message "*ResizeObserver loop*" (reason "Browser noise")',
            '+ ignore rule service "healthcheck" (reason "Noise", off)',
          ]),
        );
      });
    },
  );
});

describe('changes, made in the file and in Settings', () => {
  test.concurrent('one change of each kind is planned, then done, then nothing is left', async ({ expect }) => {
    await withFileDesk(async (desk) => {
      expect((await desk.apply(SHOP)).status).toBe('applied');
      const settings = await getProject(desk.deps, 'SHOP');
      await updateProject(
        { ...desk.deps, log: undefined },
        {
          key: 'SHOP',
          revision: settings?.revision ?? 0,
          description: 'Typed in Settings',
          workRules: 'From Settings',
        },
        desk.actor,
      );
      const listed = await listIgnoreRules(desk.deps, 'SHOP');
      const noise = listed.status === 'ok' ? listed.rules.find((rule) => rule.field === 'service') : undefined;
      await setIgnoreRuleEnabled(desk.deps, { projectKey: 'SHOP', id: noise?.id ?? '', enabled: false }, desk.actor);
      await updateErrorSource(
        { ...desk.deps, sourceKinds: desk.auth.sourceKinds },
        {
          project: 'SHOP',
          key: 'shop-web',
          revision: 1,
          patch: { displayName: 'Renamed in Settings' },
          actor: desk.admin,
        },
      );
      const changedFile = SHOP.replace('name: Online shop', 'name: Web shop')
        .replace('privacy: standard', 'privacy: healthcare-de\n  workRules: From the file')
        .replace('[acme/shop, acme/kiosk]', '[acme/shop, acme/kiosk, acme/payments]')
        .replace('[cart, checkout]', '[cart, checkout, search]')
        .replace('url: https://shop.example.com/version', 'url: https://shop.example.com/v, everyMinutes: 2')
        .replace('    environment: production\n  - key: shop-old', '    environment: staging\n  - key: shop-old')
        .replace(
          '  - service: healthcheck\n    reason: Noise',
          '  - service: healthcheck\n    reason: Probes\n    enabled: true',
        );
      const before = await desk.snapshot();
      const planned = await desk.apply(changedFile, { dryRun: true });
      expect(lines(planned)).toEqual([
        '~ project name: "Online shop" → "Web shop"',
        '~ project privacy: "standard" → "healthcare-de"',
        '~ project workRules: "From Settings" → "From the file"',
        '+ repository acme/payments',
        '+ area label search',
        '~ environment production version.url: "https://shop.example.com/version" → "https://shop.example.com/v"',
        '~ environment production version.everyMinutes: 5 → 2',
        '~ source shop-web name: "Renamed in Settings" → "Shop web"',
        '~ source shop-web environment: "production" → "staging"',
        '~ ignore rule service "healthcheck" reason: "Noise" → "Probes"',
        '~ ignore rule service "healthcheck" enabled: false → true',
      ]);
      expect(await desk.snapshot()).toBe(before);
      const applied = await desk.apply(changedFile);
      expect(applied.changes).toEqual(planned.changes);
      expect(await getProject(desk.deps, 'SHOP')).toMatchObject({
        name: 'Web shop',
        description: 'Typed in Settings',
        workRules: 'From the file',
        privacy: 'healthcare-de',
      });
      const written = await desk.snapshot();
      expect((await desk.apply(changedFile)).status).toBe('unchanged');
      expect(await desk.snapshot()).toBe(written);
      expect(desk.logged.map((line) => line.msg)).toContain('desk project privacy profile changed');
    });
  });

  test.concurrent('a line without a value is left alone, and clears only what may be empty', async ({ expect }) => {
    await withFileDesk(async (desk) => {
      await desk.apply(SHOP.replace('name: Online shop', 'name: Online shop\n  description: The shop'));
      const report = await desk.apply('version: 1\nproject:\n  key: SHOP\n  name:\n  privacy:\n  description:\n', {
        prune: true,
      });
      expect(lines(report)).toEqual(['~ project description: "The shop" → none']);
      const lists = await desk.apply('version: 1\nproject:\n  key: SHOP\n  repositories:\nsources:\nignore:\n', {
        prune: true,
      });
      expect(lines(lists)).toEqual([
        'project.repositories:4 expected a list, got nothing; write [] for an empty one',
        'sources:5 expected a list, got nothing; write [] for an empty one',
        'ignore:6 expected a list, got nothing; write [] for an empty one',
      ]);
    });
  });

  test.concurrent('a part that is not in the file is left alone', async ({ expect }) => {
    await withFileDesk(async (desk) => {
      await desk.apply(SHOP);
      const written = await desk.snapshot();
      const report = await desk.apply('version: 1\nproject:\n  key: SHOP\n');
      expect(report).toMatchObject({ status: 'unchanged', kept: [] });
      expect(await desk.snapshot()).toBe(written);
    });
  });

  test.concurrent(
    'a file that changes a source moves its revision on, and one that does not keeps it',
    async ({ expect }) => {
      await withFileDesk(async (desk) => {
        const revision = async () =>
          (await listErrorSources({ ...desk.deps, sourceKinds: desk.auth.sourceKinds }, { project: 'SHOP' })).find(
            (source) => source.key === 'shop-web',
          )?.revision;
        await desk.apply(SHOP);
        await desk.apply(SHOP);
        const applied = await revision();
        await desk.apply(SHOP.replace('name: Shop web', 'name: Web shop'));
        const stale = await updateErrorSource(
          { ...desk.deps, sourceKinds: desk.auth.sourceKinds },
          { project: 'SHOP', key: 'shop-web', revision: 1, patch: { enabled: false }, actor: desk.admin },
        );

        expect([applied, await revision()]).toEqual([1, 2]);
        expect(stale).toMatchObject({ status: 'error_source_changed', changedBy: expect.any(String) });
      });
    },
  );

  test.concurrent('a source switched off in Settings stays off until the file says otherwise', async ({ expect }) => {
    await withFileDesk(async (desk) => {
      await desk.apply(SHOP);
      await updateErrorSource(
        { ...desk.deps, sourceKinds: desk.auth.sourceKinds },
        { project: 'SHOP', key: 'shop-web', revision: 1, patch: { enabled: false }, actor: desk.admin },
      );
      expect((await desk.apply(SHOP)).status).toBe('unchanged');
      const stated = SHOP.replace('name: Shop web', 'name: Shop web\n    enabled: true');
      expect(lines(await desk.apply(stated))).toEqual(['~ source shop-web enabled: false → true']);
    });
  });

  test.concurrent(
    'a source without a token is told where to make one, by the name of the button',
    async ({ expect }) => {
      await withFileDesk(async (desk) => {
        const applied = await desk.apply(SHOP);

        expect(applied.warnings).toContain(
          'source shop-web has no token yet: make one in Settings › Projects › SHOP › Error sources (Make token)',
        );
      });
    },
  );

  test.concurrent('what a list leaves out stays and is named, and --prune removes it', async ({ expect }) => {
    await withFileDesk(async (desk) => {
      await desk.apply(SHOP);
      expect(await send(desk, 'shop-old', 'OLD_FAILURE_A')).toMatchObject({ accepted: 1 });
      expect(await send(desk, 'shop-old', 'OLD_FAILURE_B')).toMatchObject({ accepted: 1 });
      const listed = without(without(SHOP, '  - key: staging', '  - key: production'), '  - key: shop-old', 'ignore:');
      const shorter = listed
        .slice(0, listed.indexOf('  - service: healthcheck'))
        .replace('[acme/shop, acme/kiosk]', '[acme/kiosk]')
        .replace('[cart, checkout]', '[cart]');
      const written = await desk.snapshot();
      const kept = await desk.apply(shorter);
      expect(kept.status).toBe('unchanged');
      expect(kept.kept).toEqual([
        'repository acme/shop',
        'area label checkout',
        'environment staging',
        'source shop-old',
        'ignore rule service "healthcheck"',
      ]);
      expect(await desk.snapshot()).toBe(written);
      const planned = await desk.apply(shorter, { dryRun: true, prune: true });
      expect(lines(planned)).toEqual([
        '- area label checkout',
        '- environment staging "Staging"',
        '- repository acme/shop',
        '- source shop-old: 2 tickets stay, its tokens stop working',
        '- ignore rule service "healthcheck"',
      ]);
      expect(await desk.snapshot()).toBe(written);
      expect((await desk.apply(shorter, { prune: true })).changes).toEqual(planned.changes);
      expect((await listReleaseEnvironments(desk.deps)).filter((e) => e.project === 'SHOP')).toHaveLength(1);
      expect(await desk.db.select().from(tickets).where(isNull(tickets.deletedAt))).toHaveLength(2);
      expect(await desk.db.select().from(ignoreRules).where(isNull(ignoreRules.deletedAt))).toHaveLength(1);
      expect((await desk.apply(shorter, { prune: true })).status).toBe('unchanged');
    });
  });

  test.concurrent('changes what a repository does with issues and which labels bring them in', async ({ expect }) => {
    await withFileDesk(async (desk) => {
      const head = 'version: 1\nproject:\n  key: SHOP\n';
      const first = `${head}  name: Online shop\n  repositories: [acme/shop, acme/kiosk]\n  issueLabels: [shop, web]\n`;
      expect((await desk.apply(first)).status).toBe('applied');
      const next = `${head}  repositories: [{ name: ACME/Shop, issues: labelled }]\n  issueLabels: [Shop]\n`;

      const kept = await desk.apply(next);
      const afterKept = await projectRow(desk, 'SHOP');
      const pruned = await desk.apply(next, { prune: true });
      const afterPrune = await projectRow(desk, 'SHOP');

      expect(lines(kept)).toEqual(['~ repository acme/shop issues: "all" → "labelled"']);
      expect([afterKept.repos, afterKept.issueLabels]).toEqual([
        ['acme/kiosk', 'acme/shop'],
        ['shop', 'web'],
      ]);
      expect(lines(pruned)).toEqual(['- issue label web', '- repository acme/kiosk']);
      expect([afterPrune.repos, afterPrune.repoIssues, afterPrune.issueLabels]).toEqual([
        ['acme/shop'],
        { 'acme/shop': 'labelled' },
        ['shop'],
      ]);
    });
  });

  test.concurrent('an environment with recorded fixes is not pruned, as in Settings', async ({ expect }) => {
    await withFileDesk(async (desk) => {
      await desk.apply(SHOP);
      await send(desk, 'shop-web', 'BROKEN_CART');
      const [ticket] = await desk.db.select({ id: tickets.id, key: tickets.key }).from(tickets);
      const staging = (await listReleaseEnvironments(desk.deps)).find(
        (e) => e.project === 'SHOP' && e.key === 'staging',
      );
      const stamp = { createdAt: desk.auth.clock.nowDate(), createdBy: 'test' };
      await desk.db.insert(ticketFixes).values({
        id: 'fix-1',
        ticketId: ticket?.id ?? '',
        repo: 'acme/shop',
        prNumber: 1,
        mergeSha: 'a'.repeat(40),
        source: 'manual',
        mergedAt: stamp.createdAt,
        ...stamp,
      });
      await desk.db.insert(ticketEnvironmentStates).values({
        id: 'state-1',
        ticketId: ticket?.id ?? '',
        releaseEnvironmentId: staging?.id ?? '',
        fixId: 'fix-1',
        version: '1.0.0',
        deployedAt: stamp.createdAt,
        ...stamp,
      });
      const before = await desk.snapshot();
      const shorter = without(SHOP, '  - key: staging', '  - key: production');
      const report = await desk.apply(shorter, { prune: true, dryRun: true });
      expect(report.status).toBe('refused');
      expect(lines(report)).toEqual([
        `environments:9 staging cannot be removed: 1 ticket has a fix recorded there: ${ticket?.key}. Settings refuses it too. Keep it in the file, or leave --prune out`,
      ]);
      expect(await desk.snapshot()).toBe(before);
    });
  });
});

describe('what Settings refuses, the file refuses', () => {
  test.concurrent('a weaker privacy profile needs --weaken-privacy', async ({ expect }) => {
    await withFileDesk(async (desk) => {
      await desk.apply(SHOP.replace('privacy: standard', 'privacy: healthcare-de'));
      const before = await desk.snapshot();
      const refused = await desk.apply(SHOP);
      expect(lines(refused)).toEqual([
        'project.privacy:6 standard is weaker than healthcare-de: it hides e-mail addresses, phone numbers, IBANs, card numbers and secrets, while healthcare-de applies the strict rules for German patient data. It applies to new data only. Add --weaken-privacy to change it',
      ]);
      expect(await desk.snapshot()).toBe(before);
      const done = await desk.apply(SHOP, { weakenPrivacy: true });
      expect(lines(done)).toEqual(['~ project privacy: "healthcare-de" → "standard"']);
      expect(done.warnings[0]).toMatch(/^privacy: standard is weaker than healthcare-de/);
    });
  });

  test.concurrent('keys and repositories that are taken', async ({ expect }) => {
    await withFileDesk(async (desk) => {
      await desk.apply(SHOP);
      const other = `
version: 1
project:
  key: KIOSK
  name: online shop
  repositories: [ACME/Shop]
sources:
  - key: shop-web
    name: Kiosk web
    kind: http
    environment: production
`;
      const before = await desk.snapshot();
      expect(lines(await desk.apply(other))).toEqual([
        'project.name:5 project SHOP already has this name. The key of a project never changes: a file with another key makes a new project',
        'project.repositories:6 project SHOP takes all issues of acme/shop; write { name: acme/shop, issues: labelled } or off',
        'sources[0].key:8 the key shop-web belongs to a source of project SHOP. A key is unique in the desk and a source does not move: give it another key here, and remove it there',
      ]);
      expect(await desk.snapshot()).toBe(before);
    });
  });

  test.concurrent('the keys of a removed project and of a removed source are never free again', async ({ expect }) => {
    await withFileDesk(async (desk) => {
      await desk.apply('version: 1\nproject:\n  key: GONE\n  name: Gone\n');
      await removeProject(desk.deps, { key: 'GONE', revision: 1 }, desk.actor);
      expect(lines(await desk.apply('version: 1\nproject:\n  key: GONE\n  name: Back\n'))).toEqual([
        'project.key:3 this key belonged to a removed project; a key is never free again',
      ]);
      await desk.apply(SHOP);
      await deleteErrorSource(
        { ...desk.deps, sourceKinds: desk.auth.sourceKinds },
        { project: 'SHOP', key: 'shop-old', revision: 1, actor: desk.admin },
      );
      expect(lines(await desk.apply(SHOP))).toEqual([
        'sources[1].key:27 the source shop-old was removed; its key is not free again',
      ]);
      const elsewhere =
        'version: 1\nproject:\n  key: KIOSK\n  name: Kiosk\nsources:\n  - key: shop-old\n    name: Moved\n    kind: http\n    environment: production\n';
      expect(lines(await desk.apply(elsewhere))).toEqual([
        'sources[0].key:6 the source shop-old of project SHOP was removed; its key is not free again',
      ]);
    });
  });

  test.concurrent('the default project is moved by naming another one', async ({ expect }) => {
    await withFileDesk(async (desk) => {
      await desk.apply(SHOP);
      expect(lines(await desk.apply('version: 1\nproject:\n  key: DESK\n  default: false\n'))).toEqual([
        'project.default:4 one project is always the default: mark another project as default instead of switching this one off',
      ]);
      const moved = await desk.apply('version: 1\nproject:\n  key: SHOP\n  default: true\n');
      expect(lines(moved)).toEqual(['~ project default: false → true']);
      expect((await projectRow(desk, 'DESK')).isDefault).toBe(false);
    });
  });

  test.concurrent('marking another environment as closing takes the mark off the old one', async ({ expect }) => {
    await withFileDesk(async (desk) => {
      await desk.apply(SHOP);
      const report = await desk.apply(
        'version: 1\nproject:\n  key: SHOP\nenvironments:\n  - key: staging\n    closing: true\n  - key: production\n',
      );
      expect(lines(report)).toEqual([
        '~ environment staging status: "ready-on-staging" → none',
        '~ environment staging closing: false → true',
        '~ environment production closing: true → false',
      ]);
    });
  });

  test.concurrent('a file and Settings share one set of rules', async ({ expect }) => {
    await withFileDesk(async (desk) => {
      await desk.apply(SHOP);
      const project = await getProject(desk.deps, 'SHOP');
      const environments = (await listReleaseEnvironments(desk.deps)).filter((e) => e.project === 'SHOP');
      const same = await replaceReleaseEnvironments(desk.deps, {
        project: 'SHOP',
        revision: project?.revision ?? 0,
        environments,
        actor: desk.admin,
        closeTickets: false,
      });
      expect(same.status).toBe('ok');
      expect((await desk.apply(SHOP)).status).toBe('unchanged');
      expect((await createProject(desk.deps, { key: 'NEW', name: 'x'.repeat(65) }, desk.actor)).status).toBe(
        'invalid_project',
      );
      const rule = await createIgnoreRule(
        desk.deps,
        'SHOP',
        { field: 'message', pattern: '*jane@example.com*', reason: 'x' },
        desk.actor,
      );
      expect(rule.status).toBe('text_refused');
      const source = await createErrorSource(
        { ...desk.deps, sourceKinds: desk.auth.sourceKinds },
        {
          project: 'SHOP',
          input: { key: 'shop-web', displayName: 'x', kind: 'http', environment: 'production', settings: {} },
          actor: desk.admin,
        },
      );
      expect(source.status).toBe('key_taken');
      expect(await desk.db.select().from(errorSources)).toHaveLength(2);
    });
  });
});
