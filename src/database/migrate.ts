import { join } from 'node:path';
import { drizzle } from 'drizzle-orm/postgres-js';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import postgres from 'postgres';

export const DESK_MIGRATIONS_DIR = join(import.meta.dirname, 'migrations');

const MIGRATION_LOCK_KEY = 'desk.migrations';

export async function migrateDeskDatabase(databaseUrl: string): Promise<void> {
  const client = postgres(databaseUrl, { max: 1, onnotice: () => undefined });
  try {
    await client`SELECT pg_advisory_lock(hashtext(${MIGRATION_LOCK_KEY}))`;
    await migrate(drizzle(client), { migrationsFolder: DESK_MIGRATIONS_DIR });
  } finally {
    await client.end();
  }
}
