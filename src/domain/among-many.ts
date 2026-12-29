import { type SQL, type SQLWrapper, sql } from 'drizzle-orm';

export function amongMany(column: SQLWrapper, values: readonly string[]): SQL {
  return sql`${column} = any(${sql.param([...values])}::text[])`;
}
