import { portNumber, unsetWhenEmpty } from '@desk/config.ts';
import { z } from 'zod';

type Env = Record<string, string | undefined>;

const shape = {
  DESK_WEB_PORT: z.preprocess(unsetWhenEmpty, portNumber),
  APP_VERSION: z.preprocess(unsetWhenEmpty, z.string().nonempty()),
};

const WebEnvSchema = z.object(shape);

const WEB_ENV_KEYS = Object.keys(shape);

export type WebConfig = { port: number; version: string };

export type WebConfigIssue = { key: string; code: 'missing' | 'invalid' };

export type WebConfigResult = { status: 'ok'; config: WebConfig } | { status: 'invalid'; issues: WebConfigIssue[] };

function issueOf(issue: z.core.$ZodIssue, env: Env): WebConfigIssue {
  const key = String(issue.path[0] ?? '(env)');
  return { key, code: unsetWhenEmpty(env[key]) === undefined ? 'missing' : 'invalid' };
}

function uniqueIssues(issues: WebConfigIssue[]): WebConfigIssue[] {
  return issues.filter((issue, index) => issues.findIndex((other) => other.key === issue.key) === index);
}

export function loadWebConfig(env: Env): WebConfigResult {
  const raw = Object.fromEntries(WEB_ENV_KEYS.map((key) => [key, env[key]]));
  const parsed = WebEnvSchema.safeParse(raw);
  if (!parsed.success) {
    return { status: 'invalid', issues: uniqueIssues(parsed.error.issues.map((issue) => issueOf(issue, env))) };
  }
  return { status: 'ok', config: { port: parsed.data.DESK_WEB_PORT, version: parsed.data.APP_VERSION } };
}
