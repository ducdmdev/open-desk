import { REPO_ISSUES } from '@desk/database/schemas/projects.ts';
import { MAX_DAILY_USD } from '@desk/domain/agent-settings.ts';
import { IGNORE_RULE_LIMITS } from '@desk/domain/ignore-rules.ts';
import {
  MAX_PROJECT_AREA_LABELS,
  MAX_PROJECT_DESCRIPTION_LENGTH,
  MAX_PROJECT_ISSUE_LABELS,
  MAX_PROJECT_NAME_LENGTH,
  MAX_PROJECT_REFS,
  MAX_PROJECT_WORK_RULES_LENGTH,
  type RepoInput,
} from '@desk/domain/projects.ts';
import { MAX_ENVIRONMENTS_PER_PROJECT } from '@desk/domain/release-environments-input.ts';
import { PRIVACY_PROFILES } from '@desk/utilities/redact.ts';
import { z } from 'zod';

export const PROJECT_FILE_VERSION = 1;
export const MAX_PROJECT_FILE_BYTES = 256 * 1024;

export const PROJECT_FILE_DEFAULTS = {
  privacy: 'standard',
  agentEnabled: true,
  versionField: 'appVersion',
  graceMinutes: 10,
  everyMinutes: 5,
} as const;

function unset<T extends z.ZodType>(schema: T) {
  return schema.nullish().transform((value) => value ?? undefined);
}

type FieldDoc = { doc: string; fallback: string; limit: string; example: unknown };

function field<T extends z.ZodType>(schema: T, info: FieldDoc & Record<string, unknown>): T {
  const { doc, fallback, limit, example, ...rest } = info;
  return schema.meta({
    description: doc,
    'x-default': fallback,
    'x-limit': limit,
    'x-example': example,
    ...rest,
  });
}

const REQUIRED = 'needed for a new one';

const AgentSchema = z.strictObject({
  enabled: field(unset(z.boolean()), {
    doc: 'false: the AI agent analyses no error of this project.',
    fallback: 'true',
    limit: 'true or false',
    example: true,
  }),
  dailyLimitUsd: field(z.number().nullish(), {
    'x-clears': true,
    doc: 'The most the AI agent may spend a day (UTC) on this project, in USD. null: only the limit of the desk.',
    fallback: 'null',
    limit: `0 to ${MAX_DAILY_USD}`,
    example: 2.5,
  }),
});

const RepositoryEntry = z.union([z.string(), z.strictObject({ name: z.string(), issues: z.enum(REPO_ISSUES) })]);

export function repoInputOf(entry: z.infer<typeof RepositoryEntry>): RepoInput {
  return typeof entry === 'string' ? entry : { repo: entry.name, issues: entry.issues };
}

const ProjectSectionSchema = z.strictObject({
  key: field(z.string(), {
    doc: 'Names the project and starts its ticket keys (SHOP-1). Permanent: a file with another key makes a new project.',
    fallback: 'none, always needed',
    limit: '2 to 10 capital letters and digits, starting with a letter',
    example: 'SHOP',
    pattern: '^[A-Z][A-Z0-9]{1,9}$',
  }),
  name: field(unset(z.string()), {
    doc: 'What people see. Unique in the desk, ignoring case.',
    fallback: REQUIRED,
    limit: `1 to ${MAX_PROJECT_NAME_LENGTH} characters on one line`,
    example: 'Online shop',
    maxLength: MAX_PROJECT_NAME_LENGTH,
  }),
  description: field(z.string().nullish(), {
    'x-clears': true,
    doc: 'What this product is, for people and for the AI agent. null or empty clears it.',
    fallback: 'null',
    limit: `${MAX_PROJECT_DESCRIPTION_LENGTH} characters`,
    example: 'The web shop: catalogue, cart and checkout.',
    maxLength: MAX_PROJECT_DESCRIPTION_LENGTH,
  }),
  default: field(unset(z.boolean()), {
    doc: 'true: this project takes the tickets nothing else claims. Exactly one project is the default, so it is moved by naming another one, never switched off.',
    fallback: 'false',
    limit: 'true or false',
    example: false,
  }),
  privacy: field(unset(z.enum(PRIVACY_PROFILES)), {
    doc: 'How personal data in new error text is handled (docs/privacy.md). A weaker profile than the project has needs --weaken-privacy.',
    fallback: PROJECT_FILE_DEFAULTS.privacy,
    limit: PRIVACY_PROFILES.join(', '),
    example: 'standard',
  }),
  repositories: field(unset(z.array(RepositoryEntry)), {
    doc: 'GitHub repositories: owner/name, or { name: owner/name, issues: all, labelled or off }. The name alone is issues: all. all: every issue, unless a label sends it to another project; only one project per repository takes all. labelled: only issues with one of issueLabels. off: no issue, only pull requests, checks, fixes and environments.',
    fallback: '[]',
    limit: `${MAX_PROJECT_REFS} repositories`,
    example: ['acme/shop', { name: 'acme/tools', issues: 'labelled' }],
    maxItems: MAX_PROJECT_REFS,
  }),
  issueLabels: field(unset(z.array(z.string())), {
    doc: 'GitHub labels, compared in lower case, that bring an issue of a listed repository to this project. A label belongs to one project of the desk. These are not the area labels.',
    fallback: '[]',
    limit: `${MAX_PROJECT_ISSUE_LABELS} labels without a comma`,
    example: ['shop'],
    maxItems: MAX_PROJECT_ISSUE_LABELS,
  }),
  areaLabels: field(unset(z.array(z.string())), {
    doc: 'Labels the AI agent may pick from. Empty: it sets none.',
    fallback: '[]',
    limit: `${MAX_PROJECT_AREA_LABELS} labels in lower case`,
    example: ['cart', 'checkout'],
    maxItems: MAX_PROJECT_AREA_LABELS,
  }),
  workRules: field(z.string().nullish(), {
    'x-clears': true,
    doc: 'How work is done in this project, read by agents. null or empty: the general rules.',
    fallback: 'null',
    limit: `${MAX_PROJECT_WORK_RULES_LENGTH} characters`,
    example: 'Write a test first. Name the ticket key in the pull request title.',
    maxLength: MAX_PROJECT_WORK_RULES_LENGTH,
  }),
  agent: field(unset(AgentSchema), {
    doc: 'The AI agent of this project.',
    fallback: 'enabled, no limit of its own',
    limit: 'the fields below',
    example: { enabled: true, dailyLimitUsd: 2 },
  }),
});

const VersionSchema = z.strictObject({
  url: field(z.string().nullish(), {
    'x-clears': true,
    doc: 'The address that says which version runs, as JSON. null: none.',
    fallback: 'null',
    limit: 'http or https, no user name or password, 2048 characters',
    example: 'https://shop.example.com/version',
  }),
  field: field(unset(z.string()), {
    doc: 'The field of that JSON that holds the version.',
    fallback: PROJECT_FILE_DEFAULTS.versionField,
    limit: '1 to 64 characters',
    example: 'version',
    maxLength: 64,
  }),
  everyMinutes: field(unset(z.number()), {
    doc: 'How often the address is asked.',
    fallback: String(PROJECT_FILE_DEFAULTS.everyMinutes),
    limit: '1 to 1440 minutes',
    example: 5,
    minimum: 1,
    maximum: 1440,
  }),
  graceMinutes: field(unset(z.number()), {
    doc: 'How long after a new version an error still counts as the old one.',
    fallback: String(PROJECT_FILE_DEFAULTS.graceMinutes),
    limit: '0 to 1440 minutes',
    example: 10,
    minimum: 0,
    maximum: 1440,
  }),
});

export const EnvironmentEntrySchema = z.strictObject({
  key: field(z.string(), {
    doc: 'Names the environment inside the project. Sources point to it with their environment.',
    fallback: 'none, always needed',
    limit: 'lower case letters, digits and single dashes, 64 characters',
    example: 'production',
  }),
  name: field(unset(z.string()), {
    doc: 'What people see.',
    fallback: REQUIRED,
    limit: '1 to 64 characters',
    example: 'Production',
    maxLength: 64,
  }),
  status: field(z.string().nullish(), {
    'x-clears': true,
    doc: 'The workflow status (key or name) a ticket gets when its fix is live here. It must mean Deployed; of the statuses a new desk has, those are Ready on dev and Ready on staging. null: tickets do not move. The closing environment has none.',
    fallback: 'null',
    limit: 'a status of this desk',
    example: 'Ready on staging',
  }),
  version: field(unset(VersionSchema), {
    doc: 'Where the running version is read.',
    fallback: 'no address',
    limit: 'the fields below',
    example: { url: 'https://shop.example.com/version', field: 'version' },
  }),
  repository: field(unset(z.string()), {
    doc: 'The repository that is deployed here; one of the repositories of the project. Empty: none.',
    fallback: 'the one of the environment listed before it, else empty',
    limit: 'owner/name',
    example: 'acme/shop',
  }),
  closing: field(unset(z.boolean()), {
    doc: 'true: a fix that is live here closes the ticket. One environment at most; marking one takes the mark off the others.',
    fallback: 'false',
    limit: 'true or false',
    example: true,
  }),
  enabled: field(unset(z.boolean()), {
    doc: 'true: the desk asks the version address and moves tickets. It needs an address, a repository and an enabled closing environment.',
    fallback: 'false',
    limit: 'true or false',
    example: true,
  }),
});

export const SourceEntrySchema = z.strictObject({
  key: field(z.string(), {
    doc: 'Names the error source in the whole desk. Never free again once used.',
    fallback: 'none, always needed',
    limit: 'lower case letters, digits and dashes, 63 characters',
    example: 'shop-web',
    pattern: '^[a-z0-9][a-z0-9-]{0,62}$',
  }),
  name: field(unset(z.string()), {
    doc: 'What people see.',
    fallback: REQUIRED,
    limit: '1 to 120 characters',
    example: 'Shop web',
    maxLength: 120,
  }),
  kind: field(unset(z.string()), {
    doc: 'How errors arrive. A change of kind ends the tokens of the source.',
    fallback: REQUIRED,
    limit: 'a kind of this desk (see "Source settings")',
    example: 'http',
  }),
  environment: field(unset(z.string()), {
    doc: 'The environment the errors come from. When it is the key of an environment of the project, releases are followed.',
    fallback: REQUIRED,
    limit: 'letters, digits, dots, colons, dashes, underscores; 120 characters',
    example: 'production',
  }),
  services: field(unset(z.array(z.string())), {
    doc: 'The service names to read. Empty: every service.',
    fallback: '[]',
    limit: '20 names',
    example: ['shop-backend'],
    maxItems: 20,
  }),
  enabled: field(unset(z.boolean()), {
    doc: 'false: the source is switched off.',
    fallback: 'true',
    limit: 'true or false',
    example: true,
  }),
  settings: field(unset(z.record(z.string(), z.unknown())), {
    doc: 'What only one kind needs. On an existing source a field that is left out stays, and null clears it.',
    fallback: '{}',
    limit: 'see "Source settings"',
    example: { origins: ['https://shop.example.com'] },
  }),
});

const PATTERN_DOC = 'the whole text, * stands for anything';

function patternField(doc: string, example: string) {
  return field(unset(z.string()), {
    doc,
    fallback: 'one of service, operation, message, environment is needed',
    limit: `${IGNORE_RULE_LIMITS.pattern} characters, ${PATTERN_DOC}`,
    example,
    maxLength: IGNORE_RULE_LIMITS.pattern,
  });
}

export const IgnoreEntrySchema = z.strictObject({
  service: patternField('Errors of this service are dropped.', 'healthcheck-*'),
  operation: patternField('Errors of this operation are dropped.', 'GET /ping'),
  message: patternField('Errors with this message are dropped.', '*ResizeObserver loop*'),
  environment: patternField('Errors from this environment are dropped.', 'load-test'),
  reason: field(unset(z.string()), {
    doc: 'Why these errors are not wanted.',
    fallback: REQUIRED,
    limit: `${IGNORE_RULE_LIMITS.reason} characters`,
    example: 'Browser noise, no effect for people',
    maxLength: IGNORE_RULE_LIMITS.reason,
  }),
  enabled: field(unset(z.boolean()), {
    doc: 'false: the rule is kept and drops nothing.',
    fallback: 'true',
    limit: 'true or false',
    example: true,
  }),
});

export const IGNORE_FIELDS = ['service', 'operation', 'message', 'environment'] as const;

export const ProjectFileSchema = z.strictObject({
  version: field(z.literal(PROJECT_FILE_VERSION), {
    doc: 'The format of the file.',
    fallback: 'none, always needed',
    limit: String(PROJECT_FILE_VERSION),
    example: PROJECT_FILE_VERSION,
  }),
  project: field(ProjectSectionSchema, {
    doc: 'The project. One file is one project.',
    fallback: 'none, always needed',
    limit: 'the fields below',
    example: { key: 'SHOP', name: 'Online shop' },
  }),
  environments: field(unset(z.array(EnvironmentEntrySchema)), {
    doc: 'Where the project runs, in order, first to closing.',
    fallback: 'left alone',
    limit: `${MAX_ENVIRONMENTS_PER_PROJECT} environments`,
    example: [{ key: 'production', name: 'Production', closing: true }],
    maxItems: MAX_ENVIRONMENTS_PER_PROJECT,
  }),
  sources: field(unset(z.array(SourceEntrySchema)), {
    doc: 'Where errors come from.',
    fallback: 'left alone',
    limit: 'no limit of its own',
    example: [{ key: 'shop-web', name: 'Shop web', kind: 'http', environment: 'production' }],
  }),
  ignore: field(unset(z.array(IgnoreEntrySchema)), {
    doc: 'Errors that are dropped before they make a ticket.',
    fallback: 'left alone',
    limit: `${IGNORE_RULE_LIMITS.rules} rules`,
    example: [{ message: '*ResizeObserver loop*', reason: 'Browser noise' }],
    maxItems: IGNORE_RULE_LIMITS.rules,
  }),
});

type JsonSchema = z.core.JSONSchema.BaseSchema;

function withoutNull(node: JsonSchema): void {
  if (Array.isArray(node.type)) {
    const [type, ...more] = node.type.filter((name) => name !== 'null');
    if (type !== undefined && more.length === 0) node.type = type;
    return;
  }
  const [only, none] = node.anyOf ?? [];
  if (typeof only !== 'object' || typeof none !== 'object' || none.type !== 'null') return;
  delete node.anyOf;
  Object.assign(node, only);
}

function tidied(node: JsonSchema, extend: (node: JsonSchema) => void): void {
  if (node['x-clears'] !== true) withoutNull(node);
  if (node['x-example'] !== undefined) {
    node.examples = [node['x-example']];
    delete node['x-example'];
  }
  const { items } = node;
  const children = [...Object.values(node.properties ?? {}), ...(Array.isArray(items) ? [] : [items])];
  for (const child of children) if (typeof child === 'object') tidied(child, extend);
  extend(node);
}

export function projectFileJsonSchema(extend: (node: JsonSchema) => void = () => undefined): JsonSchema {
  const schema = z.toJSONSchema(ProjectFileSchema, { io: 'input', target: 'draft-7', unrepresentable: 'any' });
  tidied(schema, extend);
  return schema;
}

export type ProjectFile = z.output<typeof ProjectFileSchema>;
export type FileProjectSection = ProjectFile['project'];
export type FileEnvironment = NonNullable<ProjectFile['environments']>[number];
export type FileSource = NonNullable<ProjectFile['sources']>[number];
export type FileIgnoreRule = NonNullable<ProjectFile['ignore']>[number];
