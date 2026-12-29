import { foreignKey, pgTable, text, timestamp, uniqueIndex } from 'drizzle-orm/pg-core';
import { fingerprints } from './fingerprints.ts';
import { projects } from './projects.ts';

export const fingerprintAliases = pgTable(
  'fingerprint_aliases',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id').notNull(),
    hash: text('hash').notNull(),
    fingerprintId: text('fingerprint_id').references(() => fingerprints.id),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull(),
    createdBy: text('created_by').notNull(),
  },
  (table) => [
    uniqueIndex('fingerprint_aliases_project_hash_key').on(table.projectId, table.hash),
    foreignKey({ name: 'fingerprint_aliases_project_fk', columns: [table.projectId], foreignColumns: [projects.id] }),
  ],
);
