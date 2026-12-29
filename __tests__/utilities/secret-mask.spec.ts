import { maskSecrets, maskTextSecrets } from '@desk/utilities/secret-mask.ts';
import { describe, expect, test } from 'vitest';

const reference = (name: string, tail = ''): string => ['$', '{', name, tail, '}'].join('');

const filled = (unit: string, length: number): string => unit.repeat(Math.ceil(length / unit.length)).slice(0, length);
const lower = (length: number): string => filled('qa7z', length);
const upper = (length: number): string => filled('QA7Z', length);
const hex = (length: number): string => filled('0f3a', length);

const VENDOR_TOKENS: readonly (readonly [string, string])[] = [
  ['an AWS service bearer id', `ABIA${upper(16)}`],
  ['an AWS context id', `ACCA${upper(16)}`],
  ['an Azure client secret', `aB38Q~${lower(20)}.~_-${lower(10)}`],
  ['a Databricks token', `dapi${hex(32)}`],
  ['a Databricks token with a version', `dapi${hex(32)}-2`],
  ['a Doppler token', `dp.pt.${lower(43)}`],
  ['a GitLab feature flag token', `glffct-${lower(20)}`],
  ['a Linear key', `lin_api_${lower(40)}`],
  ['a Mailgun key', `key-${hex(32)}`],
  ['a Mailgun signing key', `${hex(32)}-${hex(8)}-${hex(8)}`],
  ['a New Relic user key', `NRAK-${upper(27)}`],
  ['a New Relic insert key', `NRII-${lower(32)}`],
  ['a Pulumi token', `pul-${hex(40)}`],
  ['a RubyGems key', `rubygems_${hex(48)}`],
  ['a Sentry user token', `sntryu_${hex(64)}`],
  ['a Sentry organisation token', `sntrys_eyJ${lower(60)}_${lower(43)}`],
  ['a Square application id', `sq0atp-${lower(22)}`],
  ['a Square access token', `EAAA${lower(60)}`],
  ['an Airtable token', `pat${lower(14)}.${hex(64)}`],
  ['an age secret key', `AGE-SECRET-KEY-1${filled('QPZRY9X8', 58)}`],
  ['a Cloudflare origin key', `v1.0-${hex(24)}-${hex(146)}`],
  ['a Stripe production key', `sk_prod_${lower(24)}`],
  ['a Grafana service token', `glsa_${lower(32)}_${hex(8)}`],
  ['a Grafana cloud token', `glc_${lower(60)}`],
  ['a Heroku key', `HRKU-AA${lower(58)}`],
  ['a Notion token', `ntn_${lower(46)}`],
  ['a Perplexity key', `pplx-${lower(48)}`],
  ['a PlanetScale token', `pscale_tkn_${lower(43)}`],
  ['a PlanetScale password', `pscale_pw_${lower(43)}`],
  ['a PlanetScale OAuth token', `pscale_oauth_${lower(43)}`],
  ['a Postman key', `PMAK-${hex(24)}-${hex(34)}`],
  ['a Vault service token', `hvs.${lower(95)}`],
  ['a Vault batch token', `hvb.${lower(150)}`],
  ['a Fly token', `fo1_${lower(43)}`],
  ['a Fly macaroon', `fm2_${lower(120)}==`],
  ['a Fly first generation macaroon', `fm1r_${lower(120)}`],
  ['a 1Password service account token', `ops_eyJ${lower(260)}`],
  ['a Slack configuration token', `xoxe.xoxp-1-${upper(164)}`],
];

describe('maskTextSecrets: tokens with a fixed form', () => {
  test.concurrent.each(VENDOR_TOKENS)('masks %s inside a sentence', (_name, token) => {
    expect(maskTextSecrets(`Request with ${token} was refused`)).toEqual({
      text: 'Request with <secret> was refused',
      masked: 1,
    });
    expect(maskSecrets(`Request with ${token} was refused`).text).toBe('Request with <secret> was refused');
  });

  test.concurrent('masks an Azure account key, also one that starts like a path', () => {
    const value = `/${lower(84)}+==`;

    expect(maskTextSecrets(`DefaultEndpointsProtocol=https;AccountKey=${value};EndpointSuffix=x`).text).toBe(
      'DefaultEndpointsProtocol=https;AccountKey=<secret>;EndpointSuffix=x',
    );
    expect(maskTextSecrets(`SharedAccessKey=${value}`).text).toBe('SharedAccessKey=<secret>');
  });

  test.concurrent.each([
    'the key-value store is down',
    'primary key-value pair missing',
    `cache-key-${hex(32)} expired`,
    'the pul-request failed to merge',
    `branch pul-${hex(7)} is gone`,
    'patient.id must not be null',
    `pattern.${hex(64)} did not match`,
    'upgrade to v1.0-rc1 or v1.0-beta.2',
    `image v1.0-${hex(40)} not found`,
    `commit ${hex(40)} broke the build`,
    'order 550e8400-e29b-41d4-a716-446655440000 not found',
    `trace ${hex(32)}-${hex(16)}-01 was dropped`,
    'ReferenceError: lin_api_client is not defined',
    'dapi_client timed out',
    'NRAK-prefixed keys are refused',
    'column sk_prod_id is null',
    'host hvs.internal-reporting-service-for-the-shop did not answer',
    'see glc_config and glsa_token_reader',
    'the fm1_ frame and the fo1_ frame',
    'dp.pt.settings is missing',
    'ACCAPTURED_PAYMENTS is not a setting',
    'error 8Q~ near line 3',
  ])('leaves %j alone', (text) => {
    expect(maskTextSecrets(text)).toEqual({ text, masked: 0 });
  });
});

const GITHUB_TOKEN = `ghs_${'a1B2c3D4'.repeat(5)}`;
const ANTHROPIC_KEY = `sk-ant-api03-${'Zx9'.repeat(12)}`;
const jwtPart = (value: string): string => Buffer.from(value).toString('base64url');
const JWT_VALUE = [
  jwtPart('{"alg":"HS256"}'),
  jwtPart('{"sub":"1234567890"}'),
  'dBjftJeZ4CVPmB92K27uhbUJU1p1r_wW1gFWFOEjXk',
].join('.');

describe('maskSecrets', () => {
  test.concurrent.each([
    ['a private key block', '+-----BEGIN PRIVATE KEY-----\n+MIIEvQIBADANBg\n+-----END PRIVATE KEY-----', '+<secret>'],
    ['a GitHub token', `token source ${GITHUB_TOKEN} end`, 'token source <secret> end'],
    ['an Anthropic key', `use ${ANTHROPIC_KEY} here`, 'use <secret> here'],
    ['a desk token', 'minted dsk_abcdEFGH12345678', 'minted <secret>'],
    ['an error source token', 'sent with dsp_abcdEFGH12345678_-zz', 'sent with <secret>'],
    ['an AWS access key id', 'id AKIAIOSFODNN7EXAMPLE', 'id <secret>'],
    ['a JWT', `session ${JWT_VALUE}`, 'session <secret>'],
    ['a bearer header', 'Authorization: Bearer abcdefghijklmnop12345', 'Authorization: Bearer <secret>'],
    ['a password in a URL', 'postgres://app:hunter2hunter2@db:5432/app', 'postgres://<secret>@db:5432/app'],
    ['a long hex digest', 'key 0123456789abcdef0123456789abcdef01234567 end', 'key <secret> end'],
    ['a long mixed-case token', `value ${'aB3dE6gH9jK2mN5pQ8sT1vW4yZ7cF0hJ3lO6rU9x'} end`, 'value <secret> end'],
  ])('masks %s', (_name, input, expected) => {
    const result = maskSecrets(input);

    expect(result.text).toBe(expected);
    expect(result.masked).toBeGreaterThan(0);
    expect(result.text).not.toContain(GITHUB_TOKEN);
  });

  test.concurrent.each([
    ['a compose literal', '+      POSTGRES_PASSWORD: s3cr3t-value', '+      POSTGRES_PASSWORD: <secret>'],
    ['an env file line', 'API_KEY=abc123', 'API_KEY=<secret>'],
    ['a JSON pair', '{"clientSecret": "abc"}', '{"clientSecret": "<secret>"}'],
    ['a quoted value in code', "const config = { password: 'abc' };", "const config = { password: '<secret>' };"],
    [
      'the default of a variable',
      `+  SMTP_PASSWORD: ${reference('SMTP_PASSWORD', ':-changeme')}`,
      `+  SMTP_PASSWORD: ${reference('SMTP_PASSWORD', ':-<secret>')}`,
    ],
  ])('masks the value behind a secret-looking key in %s', (_name, input, expected) => {
    expect(maskSecrets(input).text).toBe(expected);
  });

  test.concurrent.each([
    ['a variable reference', `AUTH_SERVER_TOKEN: ${reference('AUTH_SERVER_TOKEN')}`],
    ['a required variable', `AUTH_SERVER_TOKEN: ${reference('AUTH_SERVER_TOKEN', ':?set it')}`],
    ['an empty default', `AUTH_SERVER_TOKEN: ${reference('AUTH_SERVER_TOKEN', ':-')}`],
    ['an empty value', 'AUTH_SERVER_WEBAUTHN_RP_ID='],
    ['an empty secret key', 'API_KEY='],
    ['a flag', 'SECRET_ROTATION_ENABLED: true'],
    ['an environment read', 'const password = process.env.DB_PASSWORD;'],
    ['a key without a secret-looking name', 'AUTODERM_ENABLED: false\nNOTIFICATION_SMS_PROVIDER: sinch'],
    [
      'a diff header and a path',
      'diff --git a/apps/backend/database/migrations-shared/0026_ticket_environment_state_rows.sql',
    ],
    ['a hunk header', '@@ -12,7 +12,9 @@ services:'],
    ['a short commit id', 'fixes a1b2c3d'],
    [
      'a long snake case name',
      'ALTER TABLE x ADD CONSTRAINT ticket_environment_states_environment_has_version CHECK (y);',
    ],
  ])('leaves %s alone', (_name, input) => {
    expect(maskSecrets(input)).toEqual({ text: input, masked: 0 });
  });

  test.concurrent('counts every masked value and is idempotent', () => {
    const input = `A_TOKEN=one\nB_TOKEN=two\n${GITHUB_TOKEN}`;

    const once = maskSecrets(input);

    expect(once).toEqual({ text: 'A_TOKEN=<secret>\nB_TOKEN=<secret>\n<secret>', masked: 3 });
    expect(maskSecrets(once.text)).toEqual({ text: once.text, masked: 0 });
  });

  test.concurrent('a private key block with no end marker is masked up to the end of the text', () => {
    expect(maskSecrets('before\n-----BEGIN RSA PRIVATE KEY-----\nMIIE\nmore')).toEqual({
      text: 'before\n<secret>',
      masked: 1,
    });
  });
});
