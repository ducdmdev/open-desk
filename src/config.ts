import { tag } from '@pumped-fn/lite';
import { z } from 'zod';

type Env = Record<string, string | undefined>;

export const unsetWhenEmpty = (value: unknown): unknown => (value === '' ? undefined : value);

const required = z.string().nonempty();
const optional = z.preprocess(unsetWhenEmpty, z.string().nonempty().nullish());

const flag = z.preprocess(unsetWhenEmpty, z.enum(['true', 'false']).nullish()).transform((value) => value === 'true');

export const portNumber = z.string().regex(/^\d+$/).transform(Number).pipe(z.number().int().min(0).max(65535));

const CoreSchema = z.object({
  DESK_PORT: portNumber,
  DESK_DATABASE_URL: required,
  DESK_PUBLIC_URL: z.url(),
  DESK_FEATURE_TELEMETRY_TOOLS: flag,
  APP_VERSION: optional,
  DESK_BOOTSTRAP_TOKEN: optional,
  DESK_BOOTSTRAP_ADMIN_LOGIN: optional,
  DESK_TRUST_FORWARDED_FOR: z.preprocess(unsetWhenEmpty, z.enum(['true', 'false']).nullish()),
});

const ProviderUrlsSchema = z.object({
  GITHUB_OAUTH_BASE_URL: z.url(),
  GITHUB_API_BASE_URL: z.url(),
});

const AuthSchema = z.discriminatedUnion('DESK_AUTH_PROVIDER', [
  ProviderUrlsSchema.extend({
    DESK_AUTH_PROVIDER: z.literal('github'),
    GITHUB_CLIENT_ID: required,
    GITHUB_CLIENT_SECRET: required,
  }),
  ProviderUrlsSchema.extend({
    DESK_AUTH_PROVIDER: z.literal('fake'),
    NODE_ENV: z.preprocess(
      unsetWhenEmpty,
      z
        .string()
        .refine((value) => value !== 'production')
        .nullish(),
    ),
  }),
]);

const loginList = z.preprocess(
  (value) =>
    typeof value === 'string'
      ? value
          .split(',')
          .map((login) => login.trim())
          .filter((login) => login !== '')
      : [],
  z.array(z.string().nonempty()),
);

const AccessSchema = z.discriminatedUnion('DESK_GITHUB_ALLOW_MODE', [
  z.object({
    DESK_GITHUB_ALLOW_MODE: z.literal('org'),
    DESK_GITHUB_ORG: required,
    DESK_GITHUB_ALLOWED_LOGINS: loginList,
  }),
  z.object({
    DESK_GITHUB_ALLOW_MODE: z.literal('org-or-list'),
    DESK_GITHUB_ORG: required,
    DESK_GITHUB_ALLOWED_LOGINS: loginList,
  }),
  z.object({
    DESK_GITHUB_ALLOW_MODE: z.literal('list'),
    DESK_GITHUB_ALLOWED_LOGINS: loginList.pipe(z.array(z.string().nonempty()).nonempty()),
  }),
]);

const AgentSchema = z.object({ ANTHROPIC_API_KEY: required });

const LoginSecretSchema = z.object({ DESK_SESSION_SECRET: required });

const GithubAppSchema = z.object({
  GITHUB_APP_ID: required,
  GITHUB_APP_PRIVATE_KEY: required,
  GITHUB_API_BASE_URL: z.url(),
});

const DEFAULT_SYNC_INTERVAL_MS = 300_000;

const DURATION = /^(\d{1,6})(s|m|h|d)$/;
const UNIT_MS: Record<string, number> = { s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 };

const duration = (minMs: number, maxMs: number) =>
  z
    .string()
    .regex(DURATION)
    .transform((value) => {
      const match = DURATION.exec(value);
      return Number(match?.[1]) * (UNIT_MS[match?.[2] ?? ''] ?? Number.NaN);
    })
    .pipe(z.number().int().min(minMs).max(maxMs));

const IssuesSchema = z.object({
  DESK_ISSUE_SYNC_INTERVAL: z.preprocess(unsetWhenEmpty, duration(10_000, 3_600_000).nullish()),
});

const MEBIBYTE = 1_048_576;
export const DEFAULT_ATTACHMENT_MAX_BYTES = 10 * MEBIBYTE;
export const MAX_ATTACHMENT_MAX_BYTES = 25 * MEBIBYTE;
export const DEFAULT_ATTACHMENTS_PER_TICKET = 20;
export const MAX_ATTACHMENTS_PER_TICKET = 100;
export const DEFAULT_S3_REGION = 'us-east-1';

const S3_BUCKET_NAME = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/;

const boundedInteger = (min: number, max: number) =>
  z.string().regex(/^\d+$/).transform(Number).pipe(z.number().int().min(min).max(max));

const AttachmentStorageSchema = z.object({
  DESK_S3_ENDPOINT: z.url({ protocol: /^https?$/ }),
  DESK_S3_BUCKET: z.string().regex(S3_BUCKET_NAME),
  DESK_S3_ACCESS_KEY: required,
  DESK_S3_SECRET_KEY: required,
});

const AttachmentLimitsSchema = z.object({
  DESK_S3_REGION: optional,
  DESK_ATTACHMENT_MAX_BYTES: z.preprocess(unsetWhenEmpty, boundedInteger(1, MAX_ATTACHMENT_MAX_BYTES).nullish()),
  DESK_ATTACHMENTS_PER_TICKET: z.preprocess(unsetWhenEmpty, boundedInteger(1, MAX_ATTACHMENTS_PER_TICKET).nullish()),
});

export const scanInterval = duration(10_000, 3_600_000);
export const scanBackfill = duration(60_000, 30 * 86_400_000);

const ScanSchema = z.object({
  DESK_SCAN_ENABLED: z.enum(['true', 'false']),
  DESK_SCAN_INTERVAL: scanInterval,
  DESK_SCAN_BACKFILL: scanBackfill,
});

const AGENT_KEYS = ['ANTHROPIC_API_KEY'] as const;
const SCAN_KEYS = ['DESK_SCAN_ENABLED'] as const;
const GITHUB_APP_KEYS = ['GITHUB_APP_ID', 'GITHUB_APP_PRIVATE_KEY'] as const;
const ATTACHMENT_STORAGE_KEYS = [
  'DESK_S3_ENDPOINT',
  'DESK_S3_BUCKET',
  'DESK_S3_ACCESS_KEY',
  'DESK_S3_SECRET_KEY',
] as const;

type ProviderUrls = { oauthBaseUrl: string; apiBaseUrl: string };

export type DeskAuthConfig =
  | (ProviderUrls & { provider: 'github'; clientId: string; clientSecret: string })
  | (ProviderUrls & { provider: 'fake' });

export type DeskAccessConfig = {
  mode: 'org' | 'org-or-list' | 'list';
  org: string | null;
  allowedLogins: string[];
};

export type TriageAgentConfig = { apiKey: string };

export type DeskScanConfig = { enabled: boolean; intervalMs: number; backfillMs: number };

export type DeskGithubAppConfig = {
  appId: string;
  privateKey: string;
  apiBaseUrl: string;
};

export type DeskIssuesConfig = { syncIntervalMs: number };

export type DeskAttachmentStorageConfig = {
  endpoint: string;
  bucket: string;
  accessKey: string;
  secretKey: string;
  region: string;
};

export type DeskAttachmentsConfig = {
  storage: DeskAttachmentStorageConfig | null;
  maxBytes: number;
  perTicket: number;
};

export type DeskFeatures = {
  agent: boolean;
  githubApp: boolean;
  attachments: boolean;
  telemetryTools: boolean;
};

export type DeskConfig = {
  port: number;
  databaseUrl: string;
  publicUrl: string;
  sessionSecret: string;
  appVersion: string | null;
  auth: DeskAuthConfig;
  access: DeskAccessConfig;
  bootstrap: { token: string | null; adminLogin: string | null };
  agent: TriageAgentConfig | null;
  githubApp: DeskGithubAppConfig | null;
  issues: DeskIssuesConfig;
  scan: DeskScanConfig | null;
  attachments: DeskAttachmentsConfig;
  trustForwardedFor: boolean;
  features: DeskFeatures;
};

function anySet(env: Env, keys: readonly string[]): boolean {
  return keys.some((key) => unsetWhenEmpty(env[key]) !== undefined);
}

function authOf(auth: z.infer<typeof AuthSchema>): DeskAuthConfig {
  const urls = { oauthBaseUrl: auth.GITHUB_OAUTH_BASE_URL, apiBaseUrl: auth.GITHUB_API_BASE_URL };
  if (auth.DESK_AUTH_PROVIDER === 'fake') return { provider: 'fake', ...urls, apiBaseUrl: urls.oauthBaseUrl };
  return { provider: 'github', clientId: auth.GITHUB_CLIENT_ID, clientSecret: auth.GITHUB_CLIENT_SECRET, ...urls };
}

function accessOf(access: z.infer<typeof AccessSchema>): DeskAccessConfig {
  if (access.DESK_GITHUB_ALLOW_MODE === 'list') {
    return { mode: 'list', org: null, allowedLogins: access.DESK_GITHUB_ALLOWED_LOGINS };
  }
  return {
    mode: access.DESK_GITHUB_ALLOW_MODE,
    org: access.DESK_GITHUB_ORG,
    allowedLogins: access.DESK_GITHUB_ALLOWED_LOGINS,
  };
}

function parseSignIn(env: Env): Pick<DeskConfig, 'sessionSecret' | 'auth' | 'access'> {
  const secret = LoginSecretSchema.safeParse(env);
  const auth = AuthSchema.safeParse(env);
  const access = AccessSchema.safeParse(env);
  if (!secret.success || !auth.success || !access.success) {
    throw new z.ZodError([secret, auth, access].flatMap((result) => result.error?.issues ?? []));
  }
  return { sessionSecret: secret.data.DESK_SESSION_SECRET, auth: authOf(auth.data), access: accessOf(access.data) };
}

function parseAgent(env: Env): TriageAgentConfig | null {
  if (!anySet(env, AGENT_KEYS)) return null;
  return { apiKey: AgentSchema.parse(env).ANTHROPIC_API_KEY };
}

function parseGithubApp(env: Env): DeskGithubAppConfig | null {
  if (!anySet(env, GITHUB_APP_KEYS)) return null;
  const app = GithubAppSchema.parse(env);
  return {
    appId: app.GITHUB_APP_ID,
    privateKey: app.GITHUB_APP_PRIVATE_KEY,
    apiBaseUrl: app.GITHUB_API_BASE_URL,
  };
}

function parseIssues(env: Env): DeskIssuesConfig {
  const issues = IssuesSchema.parse(env);
  return { syncIntervalMs: issues.DESK_ISSUE_SYNC_INTERVAL ?? DEFAULT_SYNC_INTERVAL_MS };
}

function parseScan(env: Env): DeskScanConfig | null {
  if (!anySet(env, SCAN_KEYS)) return null;
  const scan = ScanSchema.parse(env);
  return {
    enabled: scan.DESK_SCAN_ENABLED === 'true',
    intervalMs: scan.DESK_SCAN_INTERVAL,
    backfillMs: scan.DESK_SCAN_BACKFILL,
  };
}

function parseAttachments(env: Env): DeskAttachmentsConfig {
  const limits = AttachmentLimitsSchema.parse(env);
  const common = {
    maxBytes: limits.DESK_ATTACHMENT_MAX_BYTES ?? DEFAULT_ATTACHMENT_MAX_BYTES,
    perTicket: limits.DESK_ATTACHMENTS_PER_TICKET ?? DEFAULT_ATTACHMENTS_PER_TICKET,
  };
  if (!anySet(env, ATTACHMENT_STORAGE_KEYS)) return { storage: null, ...common };
  const storage = AttachmentStorageSchema.parse(env);
  return {
    storage: {
      endpoint: storage.DESK_S3_ENDPOINT,
      bucket: storage.DESK_S3_BUCKET,
      accessKey: storage.DESK_S3_ACCESS_KEY,
      secretKey: storage.DESK_S3_SECRET_KEY,
      region: limits.DESK_S3_REGION ?? DEFAULT_S3_REGION,
    },
    ...common,
  };
}

export function loadDeskConfig(env: Env): DeskConfig {
  const core = CoreSchema.parse(env);
  const signIn = parseSignIn(env);
  const agent = parseAgent(env);
  const githubApp = parseGithubApp(env);
  const attachments = parseAttachments(env);
  return {
    port: core.DESK_PORT,
    databaseUrl: core.DESK_DATABASE_URL,
    publicUrl: core.DESK_PUBLIC_URL,
    ...signIn,
    appVersion: core.APP_VERSION ?? null,
    bootstrap: { token: core.DESK_BOOTSTRAP_TOKEN ?? null, adminLogin: core.DESK_BOOTSTRAP_ADMIN_LOGIN ?? null },
    agent,
    githubApp,
    issues: parseIssues(env),
    scan: parseScan(env),
    attachments,
    trustForwardedFor: core.DESK_TRUST_FORWARDED_FOR === 'true',
    features: {
      agent: agent !== null,
      githubApp: githubApp !== null,
      attachments: attachments.storage !== null,
      telemetryTools: core.DESK_FEATURE_TELEMETRY_TOOLS,
    },
  };
}

const PLACEHOLDER = /^<[\s\S]*>$/;
const OWN_KEY = /^(?:DESK_|GITHUB_|ANTHROPIC_|PGPASSWORD$)/;

export function placeholderKeys(env: Env): string[] {
  return Object.keys(env)
    .filter((key) => OWN_KEY.test(key) && PLACEHOLDER.test(env[key]?.trim() ?? ''))
    .sort();
}

export const stillPlaceholder = (key: string): string => `${key} still holds the placeholder of the example file`;

export type DeskConfigResult = { status: 'ok'; config: DeskConfig } | { status: 'invalid'; issues: string[] };

export function readDeskConfig(env: Env): DeskConfigResult {
  const placeholders = placeholderKeys(env);
  const held = placeholders.map(stillPlaceholder);
  try {
    const config = loadDeskConfig(env);
    return held.length === 0 ? { status: 'ok', config } : { status: 'invalid', issues: held };
  } catch (error) {
    if (!(error instanceof z.ZodError)) throw error;
    const issues = error.issues.flatMap((issue) => {
      const key = issue.path.join('.') || '(env)';
      if (placeholders.includes(key)) return [];
      return [unsetWhenEmpty(env[key]) === undefined ? `${key} is not set` : `${key}: ${issue.message}`];
    });
    return { status: 'invalid', issues: [...held, ...issues] };
  }
}

export const deskConfig = tag<DeskConfig>({ label: 'desk.config' });
