import { defineConfig } from 'drizzle-kit';
import { z } from 'zod';

const config = z.object({ databaseUrl: z.string().nonempty() }).parse({ databaseUrl: process.env.DESK_DATABASE_URL });

export default defineConfig({
  out: './src/database/migrations',
  schema: './src/database/schemas/*.ts',
  dialect: 'postgresql',
  dbCredentials: { url: config.databaseUrl },
});
