import { tickets } from '@desk/database/schemas/tickets.ts';
import { users } from '@desk/database/schemas/users.ts';
import { liveHuman, namedHuman, personName } from '@desk/domain/ticket-assignees.ts';
import type { DbExecutor } from '@desk/domain/ticket-context.ts';
import { GITHUB_LOGIN_PATTERN, validGithubLogin } from '@desk/utilities/github-login.ts';
import { and, eq, inArray, isNotNull, or, type SQL, sql } from 'drizzle-orm';

export type TicketAuthorKind = 'user' | 'github' | 'system' | 'agent';

export type TicketAuthor = {
  kind: TicketAuthorKind;
  userId: string | null;
  handle: string | null;
  githubLogin: string | null;
};

type AuthorSource = Pick<typeof tickets.$inferSelect, 'id' | 'createdBy' | 'githubAuthorLogin'>;

const NON_USER_AUTHORS: ReadonlyMap<string, Exclude<TicketAuthorKind, 'user'>> = new Map([
  ['github', 'github'],
  ['system', 'system'],
  ['agent', 'agent'],
]);

export function filedBy(userId: string): SQL | undefined {
  const holdsIssueLogin = and(
    eq(users.id, userId),
    liveHuman,
    isNotNull(users.githubId),
    sql`lower(${users.githubLogin}) = lower(${tickets.githubAuthorLogin})`,
  );
  return or(
    eq(tickets.createdBy, userId),
    and(
      eq(tickets.createdBy, 'github'),
      sql`${tickets.githubAuthorLogin} ~ ${GITHUB_LOGIN_PATTERN}`,
      sql`exists (select 1 from ${users} where ${holdsIssueLogin})`,
    ),
  );
}

export async function loadAuthorViews(
  db: DbExecutor,
  sources: readonly AuthorSource[],
): Promise<Map<string, TicketAuthor>> {
  const userIds = [
    ...new Set(sources.map((source) => source.createdBy).filter((label) => !NON_USER_AUTHORS.has(label))),
  ];
  const logins = [
    ...new Set(
      sources.flatMap((source) =>
        source.createdBy === 'github' && source.githubAuthorLogin !== null
          ? [source.githubAuthorLogin.toLowerCase()]
          : [],
      ),
    ),
  ];
  const people =
    userIds.length === 0
      ? []
      : await db
          .select({ id: users.id, handle: users.handle, githubLogin: users.githubLogin, githubId: users.githubId })
          .from(users)
          .where(inArray(users.id, userIds));
  const holders =
    logins.length === 0
      ? []
      : await db
          .select({ id: users.id, handle: users.handle, githubLogin: users.githubLogin, githubId: users.githubId })
          .from(users)
          .where(and(namedHuman, isNotNull(users.githubId), inArray(sql`lower(${users.githubLogin})`, logins)));
  const views = new Map<string, TicketAuthor>();
  for (const source of sources) {
    const kind = NON_USER_AUTHORS.get(source.createdBy) ?? 'user';
    if (kind === 'system' || kind === 'agent') {
      views.set(source.id, { kind, userId: null, handle: null, githubLogin: null });
      continue;
    }
    if (kind === 'github') {
      const login = validGithubLogin(source.githubAuthorLogin);
      const holder =
        login === null
          ? undefined
          : holders.find((person) => person.githubLogin?.toLowerCase() === login.toLowerCase());
      views.set(source.id, {
        kind: 'github',
        userId: holder === undefined ? null : holder.id,
        handle: holder === undefined ? null : holder.handle,
        githubLogin: login,
      });
      continue;
    }
    const person = people.find((candidate) => candidate.id === source.createdBy);
    const name = person === undefined ? null : personName(person);
    views.set(source.id, {
      kind: 'user',
      userId: source.createdBy,
      handle: name === null ? null : name.handle,
      githubLogin: name === null ? null : name.githubLogin,
    });
  }
  return views;
}
