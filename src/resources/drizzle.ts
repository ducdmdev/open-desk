import { deskConfig } from '@desk/config.ts';
import { type DeskDb, deskSchema } from '@desk/database/schema.ts';
import { atom, tags } from '@pumped-fn/lite';
import { drizzle as drizzleOrm } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';

export type { DeskDb };

export const deskDatabaseUrl = atom({
  deps: { config: tags.required(deskConfig) },
  factory: (_ctx, { config }): string => config.databaseUrl,
});

export const deskDb = atom({
  deps: { url: deskDatabaseUrl },
  factory: (ctx, { url }): DeskDb => {
    const client = postgres(url, {
      connect_timeout: 30,
      max_lifetime: 60 * 30,
      connection: { jit: 'off' },
      onnotice: () => undefined,
    });
    ctx.cleanup(async () => {
      await client.end();
    });
    return drizzleOrm(client, { schema: deskSchema });
  },
});
