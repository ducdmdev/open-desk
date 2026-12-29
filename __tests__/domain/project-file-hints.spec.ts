import { tickets } from '@desk/database/schemas/tickets.ts';
import { GITHUB_MIRROR_ACTOR } from '@desk/domain/ticket-context.ts';
import { createTicket } from '@desk/domain/tickets.ts';
import { type FileDesk, withFileDesk } from '@tests/fixtures/project-file.ts';
import { describe, test } from 'vitest';

const SHOP = `
version: 1
project:
  key: SHOP
  name: Online shop
  repositories: [acme/shop]
`;

const kiosk = (labels: string) => `
version: 1
project:
  key: KIOSK
  name: Kiosk
  repositories:
    - { name: acme/shop, issues: labelled }
${labels}`;

async function imported(desk: FileDesk, number: number, label: string): Promise<void> {
  const created = await createTicket(desk.deps, {
    source: 'github',
    fields: { title: `Issue ${number}` },
    actor: GITHUB_MIRROR_ACTOR,
    project: { key: 'SHOP' },
    github: {
      repo: 'acme/shop',
      issueNumber: number,
      issueUrl: `https://github.com/acme/shop/issues/${number}`,
      labels: [label],
      updatedAt: desk.deps.clock.nowDate(),
    },
  });
  if (created.status !== 'created') throw new Error(created.status);
}

describe('what a project file says about issues', () => {
  test.concurrent('tickets that would match are named and not moved, in a dry run and a run', async ({ expect }) => {
    await withFileDesk(async (desk) => {
      expect((await desk.apply(SHOP)).warnings).toEqual([]);
      await imported(desk, 1, 'kiosk');
      await imported(desk, 2, 'kiosk');
      await imported(desk, 3, 'web');
      const file = kiosk('  issueLabels: [kiosk]\n');
      const before = await desk.db.select({ project: tickets.projectId }).from(tickets);

      const planned = await desk.apply(file, { dryRun: true });
      const applied = await desk.apply(file);
      const again = await desk.apply(file);

      for (const report of [planned, applied, again]) {
        expect(report.problems).toEqual([]);
        expect(report.warnings).toEqual([expect.stringContaining('tickets: 2 GitHub issue ticket(s)')]);
      }
      expect(await desk.db.select({ project: tickets.projectId }).from(tickets)).toEqual(before);
    });
  });

  test.concurrent('only labelled issues without an issue label is said', async ({ expect }) => {
    await withFileDesk(async (desk) => {
      await desk.apply(SHOP);

      const planned = await desk.apply(kiosk(''), { dryRun: true });

      expect(planned.warnings).toEqual([
        'issues: acme/shop is taken as labelled and the project has no issue label, so no issue comes in',
      ]);
    });
  });
});
