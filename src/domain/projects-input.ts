import { REPO_ISSUES } from '@desk/database/schemas/projects.ts';
import { DailyUsdInput } from '@desk/domain/agent-settings.ts';
import { MOVE_PAGE_MAX } from '@desk/domain/project-move.ts';
import {
  MAX_PROJECT_AREA_LABELS,
  MAX_PROJECT_DESCRIPTION_LENGTH,
  MAX_PROJECT_ISSUE_LABELS,
  MAX_PROJECT_NAME_LENGTH,
  MAX_PROJECT_REFS,
  MAX_PROJECT_WORK_RULES_LENGTH,
  type ProjectChanges,
  type ProjectCreateInput,
  type ProjectUpdateInput,
} from '@desk/domain/projects.ts';
import { PRIVACY_PROFILES } from '@desk/utilities/redact.ts';
import { z } from 'zod';

const MAX_BODY_VALUE = 200;
const MAX_BODY_TEXT = 20_000;
const MAX_BODY_ITEMS = 1_000;

const value = z.string().max(MAX_BODY_VALUE);
const text = z.string().max(MAX_BODY_TEXT);
const list = z.array(value).max(MAX_BODY_ITEMS);
const repo = z.union([value, z.object({ repo: value, issues: z.enum(REPO_ISSUES) }).strict()]);
const key = value.describe('2 to 10 capitals and digits, first a letter; set once, never free again');
const revision = z.number().int().min(1).describe('The revision you read (list_projects)');

const settings = {
  name: value.describe(`What people see, up to ${MAX_PROJECT_NAME_LENGTH} characters, unique ignoring case`),
  description: text
    .nullish()
    .describe(`What this product is, up to ${MAX_PROJECT_DESCRIPTION_LENGTH} characters; null clears it`),
  isDefault: z.boolean().describe('true: the default project, which takes tickets nothing else claims; exactly one is'),
  repos: z
    .array(repo)
    .max(MAX_BODY_ITEMS)
    .describe(
      `Up to ${MAX_PROJECT_REFS}: owner/name, or {repo, issues}. all (a plain name): one project per repo; labelled: by issueLabels; off: none`,
    ),
  issueLabels: list.describe(
    `Up to ${MAX_PROJECT_ISSUE_LABELS} labels that bring an issue of a repo here; one project each`,
  ),
  areaLabels: list.describe(`Labels the AI agent may pick, lower case, up to ${MAX_PROJECT_AREA_LABELS}; empty: none`),
  workRules: text
    .nullish()
    .describe(`How work is done here, up to ${MAX_PROJECT_WORK_RULES_LENGTH} characters; null: the general rules`),
  privacy: z
    .enum(PRIVACY_PROFILES)
    .describe(
      'standard (default) hides e-mail addresses, phone numbers, IBANs, card numbers and secrets; healthcare-de: strict rules for German patient data; off: only secrets. New data only',
    ),
  agentEnabled: z.boolean().describe('false: the AI agent analyses no error here; default true'),
  agentDailyUsdCap: DailyUsdInput.nullish().describe(
    'USD the AI agent may spend a day (UTC) on this project, within the limit of the desk; null: only that limit',
  ),
};

const optionalSettings = {
  description: settings.description,
  isDefault: settings.isDefault.exactOptional(),
  repos: settings.repos.exactOptional(),
  issueLabels: settings.issueLabels.exactOptional(),
  areaLabels: settings.areaLabels.exactOptional(),
  workRules: settings.workRules,
  privacy: settings.privacy.exactOptional(),
  agentEnabled: settings.agentEnabled.exactOptional(),
  agentDailyUsdCap: settings.agentDailyUsdCap,
};

export const WEAKER_PRIVACY_ASK =
  "A profile that hides less needs the person's yes first: ask them, then send weakenPrivacy: true.";

export const ProjectCreateBody = z.object({ key, name: settings.name, ...optionalSettings }).strict();

export const ProjectPatchBody = z
  .object({
    revision,
    name: settings.name.exactOptional(),
    ...optionalSettings,
    weakenPrivacy: z.boolean().nullish().describe(WEAKER_PRIVACY_ASK),
  })
  .strict();

export const ProjectUpdateArgs = ProjectPatchBody.extend({ key }).strict();

export const ProjectRemoveArgs = z.object({ key, revision }).strict();

export const ProjectRevisionQuery = z.object({ revision: z.coerce.number().int().min(1) });

export const MoveMatchingQuery = z.object({
  includeFinished: z.enum(['true', 'false']).nullish(),
  offset: z.coerce.number().int().min(0).nullish(),
  limit: z.coerce.number().int().min(1).max(MOVE_PAGE_MAX).nullish(),
});

export const MoveMatchingBody = z.strictObject({
  digest: z.string().nonempty().max(MAX_BODY_VALUE),
  includeFinished: z.boolean().nullish(),
  closeTickets: z.boolean().nullish(),
});

export const MoveMatchingToolArgs = z.strictObject({
  project: value.describe('Key of the project to move into'),
  mode: z.enum(['preview', 'move']).nullish().describe('preview is the default and changes nothing'),
  includeFinished: z.boolean().nullish().describe('Move closed tickets too'),
  closeTickets: z.boolean().nullish().describe('Yes to closing the tickets the preview lists under closes'),
  digest: z.string().nonempty().max(MAX_BODY_VALUE).nullish().describe('From the preview; needed to move'),
  offset: z.number().int().min(0).max(1_000_000).nullish(),
  limit: z.number().int().min(1).max(MOVE_PAGE_MAX).nullish(),
});

type OptionalBody = Omit<z.infer<typeof ProjectPatchBody>, 'revision'>;

function toChanges(body: OptionalBody): ProjectChanges {
  return {
    ...(body.name === undefined ? {} : { name: body.name }),
    ...(body.description === undefined ? {} : { description: body.description }),
    ...(body.isDefault === undefined ? {} : { isDefault: body.isDefault }),
    ...(body.repos === undefined ? {} : { repos: body.repos }),
    ...(body.issueLabels === undefined ? {} : { issueLabels: body.issueLabels }),
    ...(body.areaLabels === undefined ? {} : { areaLabels: body.areaLabels }),
    ...(body.workRules === undefined ? {} : { workRules: body.workRules }),
    ...(body.privacy === undefined ? {} : { privacy: body.privacy }),
    ...(body.agentEnabled === undefined ? {} : { agentEnabled: body.agentEnabled }),
    ...(body.agentDailyUsdCap === undefined ? {} : { agentDailyUsdCap: body.agentDailyUsdCap }),
  };
}

export function toCreateInput(body: z.infer<typeof ProjectCreateBody>): ProjectCreateInput {
  return { ...toChanges(body), key: body.key, name: body.name };
}

export function toUpdateInput(projectKey: string, body: z.infer<typeof ProjectPatchBody>): ProjectUpdateInput {
  return {
    ...toChanges(body),
    key: projectKey,
    revision: body.revision,
    ...(body.weakenPrivacy === true ? { weakenPrivacy: true } : {}),
  };
}
