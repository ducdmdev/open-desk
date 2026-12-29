import { MAX_DAILY_USD } from '@desk/domain/agent-settings.ts';
import type { ClosedTickets } from '@desk/domain/closing-tickets.ts';
import { IGNORE_RULE_LIMITS } from '@desk/domain/ignore-rules.ts';
import {
  MAX_PROJECT_AREA_LABELS,
  MAX_PROJECT_DESCRIPTION_LENGTH,
  MAX_PROJECT_ISSUE_LABELS,
  MAX_PROJECT_NAME_LENGTH,
  MAX_PROJECT_REFS,
  MAX_PROJECT_WORK_RULES_LENGTH,
  MAX_PROJECTS,
  type ProjectProblem,
} from '@desk/domain/projects.ts';
import type { ReleaseEnvironmentRefusal } from '@desk/domain/release-environments.ts';
import type { SettingsIssue, SourceKind } from '@desk/domain/source-kinds.ts';

const SECRET_TEXT = 'this looks like a secret (a password, a token or a key); a project file holds none';

const PROJECT_MESSAGES = new Map<string, string>(
  Object.entries({
    'projects.too_many': `At most ${MAX_PROJECTS} projects are supported.`,
    'key.invalid': 'A project key is 2 to 10 capital letters and digits and starts with a letter, for example SHOP.',
    'name.invalid': `A project needs a name of at most ${MAX_PROJECT_NAME_LENGTH} characters, on one line.`,
    'description.invalid': `The description can be at most ${MAX_PROJECT_DESCRIPTION_LENGTH} characters.`,
    'workRules.invalid': `The work rules can be at most ${MAX_PROJECT_WORK_RULES_LENGTH} characters.`,
    'repos.invalid': 'A repository must be written as owner/name.',
    'repos.too_many': `A project lists at most ${MAX_PROJECT_REFS} repositories.`,
    'repos.twice': 'A repository is listed twice with different choices for its issues.',
    'issueLabels.invalid':
      'An issue label has 1 to 50 characters, no comma, no control character and not six digits in a row.',
    'issueLabels.too_many': `A project lists at most ${MAX_PROJECT_ISSUE_LABELS} issue labels.`,
    'areaLabels.invalid':
      'An area label starts with a lowercase letter or digit and may use lowercase letters, digits, dots, dashes, colons and underscores, at most 50 characters, without six digits in a row.',
    'areaLabels.too_many': `A project lists at most ${MAX_PROJECT_AREA_LABELS} area labels.`,
    'agentDailyUsdCap.invalid': `The daily limit of the AI agent is an amount in US dollars from 0 to ${MAX_DAILY_USD}, written like 2.50, or null for none.`,
  }),
);

export function projectMessage(problem: ProjectProblem): string {
  return PROJECT_MESSAGES.get(`${problem.field}.${problem.code}`) ?? 'The desk does not accept this value.';
}

export const ENVIRONMENT_MESSAGES: Record<ReleaseEnvironmentRefusal, string> = {
  invalid_key:
    'An environment key may only use lowercase letters, digits and single dashes (for example "staging"), at most 64 characters.',
  duplicate_key: 'Two environments share a key. Keys must be unique.',
  invalid_url: 'A version URL must be a plain http or https address without a username or password.',
  enabled_without_url: 'An enabled environment needs a version URL to poll.',
  invalid_repo: 'The repository must be written as owner/name.',
  invalid_grace: 'The grace period must be between 0 minutes and 24 hours.',
  invalid_interval: 'The poll interval must be between 1 minute and 24 hours.',
  closing_count:
    'Only one environment can be the closing one. While any environment is enabled, exactly one enabled environment must be marked closing.',
  closing_has_status: 'The closing environment closes the ticket, so it cannot move tickets to a status.',
  status_not_deployed:
    'Tickets can only move to a status that means Deployed. Choose another, or save that status as Deployed in the workflow first.',
};

function namedTickets({ count, tickets }: ClosedTickets): string {
  const rest = count - tickets.length;
  return rest === 0 ? tickets.join(', ') : `${tickets.join(', ')} and ${rest} more`;
}

export function heldMessage(keys: readonly string[], held: ClosedTickets): string {
  const fixes = held.count === 1 ? '1 ticket has a fix' : `${held.count} tickets have fixes`;
  const why = held.count === 0 ? 'tickets have recorded fixes there' : `${fixes} recorded there: ${namedTickets(held)}`;
  return `${keys.join(', ')} cannot be removed: ${why}. Settings refuses it too. Keep it in the file, or leave --prune out`;
}

export function closedTicketsNote({ count, tickets }: ClosedTickets): string {
  const named = namedTickets({ count, tickets });
  const what = count === 1 ? '1 ticket that waits' : `${count} tickets that wait`;
  return `saving these environments closes ${what} for a release: ${named}`;
}

const ADDRESS_RULE = 'An address starts with http:// or https://, and holds no password, query or fragment.';
const TOKEN_RULE =
  'Letters, digits, dots, colons, dashes and underscores, starting with a letter or digit, at most 120.';
const GRAFANA_RULE = 'All three Grafana fields, or none.';

export const SOURCE_FIELD_MESSAGES = new Map<string, string>(
  Object.entries({
    key: 'A key has lowercase letters, digits and dashes, starts with a letter or digit, and has at most 63.',
    name: 'A name has 1 to 120 characters.',
    environment: TOKEN_RULE,
    environmentTag: TOKEN_RULE,
    services: `At most 20 service names. ${TOKEN_RULE}`,
    origins: 'Web origins such as https://shop.example.com, without a path, at most 20.',
    'grafana.url': `A Grafana address starts with https:// and holds no password. ${GRAFANA_RULE}`,
    'grafana.logsDatasourceUid': `${GRAFANA_RULE} A UID has letters, digits, dots, dashes and underscores.`,
    'grafana.tracesDatasourceUid': `${GRAFANA_RULE} A UID has letters, digits, dots, dashes and underscores.`,
  }),
);

export function settingsMessage(kind: SourceKind, issue: SettingsIssue): string {
  const name = issue.path.slice(1).join('.');
  if (issue.code === 'needs_logs_or_traces_url')
    return 'Give a VictoriaLogs address, a VictoriaTraces address, or both.';
  if (issue.code === 'unrecognized_keys') {
    const known = kind.fields.map((field) => field.name);
    const meant = nearest(name, known);
    const hint = meant === null ? `it has ${known.join(', ')}` : `did you mean \`${meant}\`?`;
    return `kind ${kind.kind} has no setting "${name}"; ${hint}`;
  }
  const known = SOURCE_FIELD_MESSAGES.get(name);
  if (known !== undefined) return known;
  if (/url$/i.test(name)) return ADDRESS_RULE;
  const field = kind.fields.find((candidate) => candidate.name === name);
  const choices = field?.choices?.map((choice) => choice.value).join(', ');
  if (choices !== undefined) return `expected one of ${choices}`;
  return issue.code === 'invalid_type'
    ? 'This setting is missing or has the wrong type.'
    : 'The desk does not accept this value.';
}

export const IGNORE_MESSAGES = {
  emptyPattern: 'Write the text the rule should match.',
  everything: 'A pattern of only * would drop every error. Add some of the text it should match.',
  tooLong: `Pattern and reason hold at most ${IGNORE_RULE_LIMITS.pattern} characters.`,
  reason: `Write why, in at most ${IGNORE_RULE_LIMITS.reason} characters.`,
  oneField: 'A rule has exactly one of service, operation, message or environment.',
  tooMany: `A project holds at most ${IGNORE_RULE_LIMITS.rules} ignore rules. Delete one first.`,
  notClean: 'The pattern holds text the privacy profile hides. Write * in its place.',
} as const;

export { SECRET_TEXT };

function distance(a: string, b: string): number {
  const rows = Array.from({ length: a.length + 1 }, (_, i) =>
    Array.from({ length: b.length + 1 }, (_, j) => (i === 0 || j === 0 ? i + j : 0)),
  );
  const at = (i: number, j: number): number => rows[i]?.[j] ?? 0;
  for (let i = 1; i <= a.length; i += 1) {
    for (let j = 1; j <= b.length; j += 1) {
      const swapped = i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1];
      const best = Math.min(
        at(i - 1, j) + 1,
        at(i, j - 1) + 1,
        at(i - 1, j - 1) + (a[i - 1] === b[j - 1] ? 0 : 1),
        swapped ? at(i - 2, j - 2) + 1 : Number.POSITIVE_INFINITY,
      );
      const row = rows[i];
      if (row !== undefined) row[j] = best;
    }
  }
  return at(a.length, b.length);
}

export function nearest(typed: string, known: readonly string[]): string | null {
  const low = typed.toLowerCase();
  const scored = known
    .map((candidate) => ({ candidate, far: distance(low, candidate.toLowerCase()) }))
    .sort((left, right) => left.far - right.far);
  const [best] = scored;
  if (best !== undefined && best.far <= Math.min(2, Math.floor(typed.length / 2))) return best.candidate;
  return low.length < 4 ? null : (known.find((candidate) => candidate.toLowerCase().startsWith(low)) ?? null);
}
