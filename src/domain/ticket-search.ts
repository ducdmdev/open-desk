import { fingerprints } from '@desk/database/schemas/fingerprints.ts';
import { ticketAssignees } from '@desk/database/schemas/ticket-assignees.ts';
import { ticketFixes } from '@desk/database/schemas/ticket-fixes.ts';
import { ticketLinks } from '@desk/database/schemas/ticket-links.ts';
import { tickets } from '@desk/database/schemas/tickets.ts';
import { users } from '@desk/database/schemas/users.ts';
import { amongMany } from '@desk/domain/among-many.ts';
import { isIngestSummary } from '@desk/domain/ingest-summary.ts';
import type { DbExecutor } from '@desk/domain/ticket-context.ts';
import { SHORT_MESSAGE } from '@desk/domain/ticket-headline.ts';
import { oneSpaced } from '@desk/utilities/spaces.ts';
import { and, eq, inArray, ne, or, type SQL, sql } from 'drizzle-orm';

const COMBINING_MARKS = '[\u0300-\u036f]';
const UNACCENTED: Readonly<Record<string, string>> = {
  ø: 'o',
  ł: 'l',
  đ: 'd',
  ı: 'i',
  æ: 'ae',
  œ: 'oe',
  ß: 'ss',
  þ: 'th',
};
const UNACCENTED_LETTERS = /[øłđıæœßþ]/g;
const ONE_FOR_ONE = { from: 'øØłŁđĐı', to: 'oollddi' };
const ONE_FOR_TWO: readonly (readonly [string, string])[] = [
  ['æ', 'ae'],
  ['Æ', 'ae'],
  ['œ', 'oe'],
  ['Œ', 'oe'],
  ['ß', 'ss'],
  ['ẞ', 'ss'],
  ['þ', 'th'],
  ['Þ', 'th'],
];
const SMALL_WORDS: ReadonlySet<string> = new Set([
  'a',
  'an',
  'and',
  'at',
  'by',
  'for',
  'from',
  'in',
  'is',
  'it',
  'of',
  'on',
  'or',
  'the',
  'to',
  'with',
]);
const QUOTED = /["“„]([^"“”„]*)["“”]/g;
const QUOTES = /["“”„]/g;
const NUMBER_WORD = /^#?([1-9]\d{0,8})$/;

export function foldText(value: string): string {
  return value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(UNACCENTED_LETTERS, (letter) => UNACCENTED[letter] ?? letter);
}

export function withoutQuotes(text: string): string {
  return oneSpaced(text.replace(QUOTES, ' '));
}

export function searchParts(text: string): string[] {
  const quoted: string[] = [];
  const rest = text.replace(QUOTED, (_match, inner: string) => {
    quoted.push(oneSpaced(inner));
    return ' ';
  });
  const words = rest
    .split(/\s+/)
    .map((word) => word.replace(QUOTES, ''))
    .filter((word) => foldText(word) !== '');
  const phrases = quoted.filter((phrase) => foldText(phrase) !== '');
  const telling = words.filter((word) => !SMALL_WORDS.has(foldText(word)));
  const parts = phrases.length + telling.length > 0 ? [...phrases, ...telling] : words;
  const folds = parts.map(foldText);
  return parts.filter((_part, index) => folds.indexOf(folds[index] ?? '') === index);
}

export function queryWords(text: string): string[] {
  return searchParts(text).map((part) => oneSpaced(foldText(part)));
}

function folded(value: SQL): SQL {
  const unmarked = sql`lower(regexp_replace(normalize(${value}, NFD), ${COMBINING_MARKS}, '', 'g'))`;
  const single = sql`translate(${unmarked}, ${ONE_FOR_ONE.from}, ${ONE_FOR_ONE.to})`;
  const unaccented = ONE_FOR_TWO.reduce((text, [from, to]) => sql`replace(${text}, ${from}, ${to})`, single);
  return sql`case when octet_length(${value}) = char_length(${value}) then lower(${value}) else ${unaccented} end`;
}

function holds(column: SQL, word: string): SQL {
  return sql`strpos(${column}, ${word}) > 0`;
}

type Searchable = { id: string; texts: string[]; login: string | null };

async function searchablePeople(db: DbExecutor): Promise<Searchable[]> {
  const rows = await db
    .select({
      id: users.id,
      handle: users.handle,
      displayName: users.displayName,
      githubLogin: users.githubLogin,
      githubId: users.githubId,
    })
    .from(users)
    .where(ne(users.role, 'collector'));
  return rows.map((row) => {
    const login = row.githubId === null ? null : row.githubLogin;
    const texts = [row.handle, row.displayName, login].flatMap((text) => (text === null ? [] : [foldText(text)]));
    return { id: row.id, texts, login: login?.toLowerCase() ?? null };
  });
}

function byPeople(word: string, people: readonly Searchable[]): (SQL | undefined)[] {
  const found = people.filter((person) => person.texts.some((text) => text.includes(word)));
  const ids = found.map((person) => person.id);
  const logins = found.flatMap((person) => (person.login === null ? [] : [person.login]));
  const author = sql`lower(${tickets.githubAuthorLogin})`;
  const fromGithub = and(
    eq(tickets.createdBy, 'github'),
    or(holds(author, word), logins.length === 0 ? undefined : amongMany(author, logins)),
  );
  if (ids.length === 0) return [fromGithub];
  return [
    sql`${tickets.id} in (select ${ticketAssignees.ticketId} from ${ticketAssignees}
      where ${ticketAssignees.deletedAt} is null and ${amongMany(ticketAssignees.userId, ids)})`,
    amongMany(tickets.assigneeUserId, ids),
    amongMany(tickets.createdBy, ids),
    fromGithub,
  ];
}

function byNumber(word: string): SQL[] {
  const digits = NUMBER_WORD.exec(word)?.[1];
  if (digits === undefined) return [];
  const number = Number(digits);
  return [
    eq(tickets.githubIssueNumber, number),
    sql`${tickets.id} in (select ${ticketLinks.ticketId} from ${ticketLinks}
      where ${inArray(ticketLinks.kind, ['pr', 'issue'])} and ${ticketLinks.number} = ${number}
      and ${ticketLinks.deletedAt} is null and ${ticketLinks.state} is distinct from 'unlinked')`,
    sql`${tickets.id} in (select ${ticketFixes.ticketId} from ${ticketFixes}
      where ${ticketFixes.prNumber} = ${number} and ${ticketFixes.deletedAt} is null)`,
  ];
}

const WRITTEN_SUMMARY = sql`case when ${isIngestSummary(tickets.summary)} then null else ${tickets.summary} end`;

const MESSAGE = sql`case when ${tickets.evidence} ->> 'excerpt' like '  at %' then ''
  else split_part(${tickets.evidence} ->> 'excerpt', E'\\n  at ', 1) end`;

const FIRST_LINE = sql`btrim(split_part(ltrim(${MESSAGE}, E' \\r\\n\\t'), E'\\n', 1), E' \\r\\t')`;

const NAMED_SHORT_LINE = sql`case when char_length(${FIRST_LINE}) < ${SHORT_MESSAGE} then
  coalesce(${tickets.evidence} ->> 'exceptionType', ${tickets.evidence} ->> 'errorCode') || ': ' || nullif(${FIRST_LINE}, '') end`;

function ticketText(title: SQL, ref: SQL | undefined): SQL {
  const names = ref === undefined ? sql`${tickets.key}` : sql`${tickets.key}, ${ref}`;
  const all = sql`concat_ws(E'\\n', ${names}, ${title}, ${WRITTEN_SUMMARY}, ${tickets.component},
    array_to_string(${tickets.labels}, E'\\n'), array_to_string(${tickets.githubLabels}, E'\\n'),
    array_to_string(${tickets.environments}, E'\\n'), ${MESSAGE},
    ${tickets.evidence} ->> 'errorCode', ${tickets.evidence} ->> 'exceptionType', ${fingerprints.errorCode},
    ${fingerprints.exceptionType}, ${fingerprints.keyParts} ->> 'service', ${fingerprints.keyParts} ->> 'operation',
    ${fingerprints.keyParts} ->> 'codeOrType', ${NAMED_SHORT_LINE})`;
  const head = sql`concat_ws(E'\\n', ${title}, ${MESSAGE}, ${NAMED_SHORT_LINE})`;
  return sql`(select ${folded(sql`raw.doc`)} as doc, ${folded(sql`raw.head`)} as head
    from (select ${all} as doc, ${head} as head offset 0) as raw offset 0) as ticket_text`;
}

function rankOf(text: string, words: readonly string[], ref: SQL | undefined): SQL {
  const whole = oneSpaced(foldText(text));
  const names = [sql`lower(${tickets.key})`, ...(ref === undefined ? [] : [ref])];
  const asked = [...new Set([whole, ...words])];
  const head = sql`ticket_text.head`;
  return sql`case
    when ${or(...names.map((name) => inArray(name, asked)))} then 0
    when ${or(...names.map((name) => sql`starts_with(${name}, ${whole})`))} then 1
    when ${and(...words.map((word) => holds(head, word)))} then 2
    else 3 end`;
}

export type TextSearch = { join: SQL; matches: SQL | undefined; rank: SQL };

export async function textSearch(
  db: DbExecutor,
  text: string,
  { title, githubVisible, ref }: { title: SQL; githubVisible: boolean; ref?: SQL },
): Promise<TextSearch | null> {
  const words = queryWords(text);
  if (words.length === 0) return null;
  const people = await searchablePeople(db);
  const holdsWord = (word: string) =>
    or(holds(sql`ticket_text.doc`, word), ...byPeople(word, people), ...(githubVisible ? byNumber(word) : []));
  return { join: ticketText(title, ref), matches: and(...words.map(holdsWord)), rank: rankOf(text, words, ref) };
}
