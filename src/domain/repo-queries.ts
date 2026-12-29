import { type AnyColumn, inArray, type SQL, sql } from 'drizzle-orm';

export function inRepos(column: AnyColumn, repos: readonly string[]): SQL {
  return inArray(
    sql<string>`lower(${column})`,
    repos.map((repo) => repo.toLowerCase()),
  );
}

export function turnPerRepo(column: AnyColumn, order: SQL): SQL {
  return sql`row_number() over (partition by lower(${column}) order by ${order})`;
}
