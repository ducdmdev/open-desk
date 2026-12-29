import { SYSTEM_ACCESS } from '@desk/domain/project-access.ts';
import { projectEnvironments, type ReleaseEnvironmentInput } from '@desk/domain/release-environments.ts';
import { SYSTEM_JOB_ACTOR } from '@desk/domain/ticket-context.ts';
import { createTicket } from '@desk/domain/tickets.ts';
import { inputOf, saveEnvironments } from '@tests/fixtures/environments.ts';
import { insertProjects } from '@tests/fixtures/projects.ts';
import type { ReleaseHarness, SeededTicket, TicketSeed } from '@tests/fixtures/release-harness.ts';

export const KIOSK_REPO = 'acme/kiosk';

export function kioskUrl(environment: string): string {
  return `https://kiosk-${environment}.example.test/api/config`;
}

export function idOf(ids: Readonly<Record<string, string>>, environment: string): string {
  const id = ids[environment];
  if (id === undefined) throw new Error(`environment ${environment} is not configured`);
  return id;
}

export type KioskOptions = {
  environments?: readonly string[];
  changes?: Record<string, Partial<ReleaseEnvironmentInput>>;
};

export type Kiosk = {
  environmentIds: Record<string, string>;
  ticket(seed: TicketSeed): Promise<SeededTicket>;
};

export async function addKiosk(h: ReleaseHarness, options: KioskOptions = {}): Promise<Kiosk> {
  await insertProjects(h.ticketDeps, [{ key: 'KIOSK', name: 'kiosk', isDefault: false, repos: [KIOSK_REPO] }]);
  const desk = await projectEnvironments({ ...h.fixDeps, access: SYSTEM_ACCESS }, 'DESK');
  if (desk === null) throw new Error('no project DESK');
  const wanted = options.environments ?? desk.environments.map((environment) => environment.key);
  const saved = await saveEnvironments(
    { ...h.fixDeps, access: SYSTEM_ACCESS },
    desk.environments
      .filter((environment) => wanted.includes(environment.key))
      .map((environment) => ({
        ...inputOf(environment),
        versionUrl: kioskUrl(environment.key),
        repo: KIOSK_REPO,
        ...options.changes?.[environment.key],
      })),
    { project: 'KIOSK' },
  );
  if (saved.status !== 'ok') throw new Error(`kiosk environments: ${saved.status}`);
  return {
    environmentIds: Object.fromEntries(saved.environments.map((environment) => [environment.key, environment.id])),
    ticket: async (seed) => {
      const created = await createTicket(h.ticketDeps, {
        source: 'desk',
        fields: { title: 'Kiosk ticket' },
        actor: SYSTEM_JOB_ACTOR,
        project: { key: 'KIOSK' },
      });
      if (created.status !== 'created') throw new Error(`ticket: ${created.status}`);
      return h.adopt(created.ticket.key, {
        ...seed,
        fixes: (seed.fixes ?? []).map((fix) => ({ repo: KIOSK_REPO, ...fix })),
      });
    },
  };
}
