import { settings } from '@desk/database/schemas/settings.ts';
import type { DbExecutor, TicketDeps } from '@desk/domain/ticket-context.ts';
import { and, eq, isNull } from 'drizzle-orm';
import { z } from 'zod';

const SETTING_KEY = 'installation';
const DEFAULT_INSTALLATION = { name: 'open-desk', accent: '#0b7285' } as const;

export const InstallationInput = z
  .object({
    name: z
      .string()
      .trim()
      .nonempty()
      .max(40)
      .regex(/^[^\p{Cc}]*$/u),
    accent: z.string().regex(/^#[0-9a-fA-F]{6}$/),
  })
  .strict();

export type Installation = z.infer<typeof InstallationInput>;

export async function loadInstallation(db: DbExecutor): Promise<Installation> {
  const [row] = await db
    .select({ value: settings.value })
    .from(settings)
    .where(and(eq(settings.key, SETTING_KEY), isNull(settings.deletedAt)))
    .limit(1);
  const stored = InstallationInput.safeParse(row?.value);
  return stored.success ? stored.data : { ...DEFAULT_INSTALLATION };
}

export async function saveInstallation(
  deps: Pick<TicketDeps, 'db' | 'clock'>,
  installation: Installation,
  actor: string,
): Promise<Installation> {
  const now = deps.clock.nowDate();
  await deps.db
    .insert(settings)
    .values({ key: SETTING_KEY, value: installation, createdAt: now, createdBy: actor })
    .onConflictDoUpdate({
      target: settings.key,
      set: { value: installation, updatedAt: now, updatedBy: actor, deletedAt: null, deletedBy: null },
    });
  return installation;
}
