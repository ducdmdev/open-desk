export type MaskedText = { text: string; masked: number };

const MASK = '<secret>';

const PEM_BLOCK = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g;
const URL_CREDENTIALS = /:\/\/(?<=\b[a-z][a-z0-9+.-]*:\/\/)([^\s/@:]*):([^\s/@]+)@/gi;
const KNOWN_TOKEN = new RegExp(
  '\\b(?:' +
    [
      'gh[pousr]_[A-Za-z0-9]{20,}',
      'github_pat_[A-Za-z0-9_]{20,}',
      'sk-ant-[A-Za-z0-9_-]{10,}',
      'sk-[A-Za-z0-9_-]{20,}',
      '(?:sk|rk)_(?:live|test|org|prod)_(?:(?:live|test)_)?[A-Za-z0-9]{16,}',
      'whsec_[A-Za-z0-9+/=]{24,}',
      'xox[abeprs]-[A-Za-z0-9-]{10,}',
      'xoxe\\.xox[bp]-\\d-[A-Za-z0-9-]{10,}',
      'xapp-\\d-[A-Z0-9]+-\\d+-[A-Za-z0-9]+',
      'SG\\.[A-Za-z0-9_-]{22}\\.[A-Za-z0-9_-]{43}',
      'SK[0-9a-fA-F]{32}(?![0-9A-Za-z])',
      '(?:AKIA|ASIA)[0-9A-Z]{16}',
      '(?:ABIA|ACCA)[A-Z2-7]{16}(?![0-9A-Za-z])',
      'dapi[0-9a-f]{32}(?:-\\d)?(?![0-9A-Za-z])',
      'dp\\.pt\\.[A-Za-z0-9]{40,}',
      'lin_api_[A-Za-z0-9]{40,}',
      'NRAK-[A-Z0-9]{27}',
      'NRII-[A-Za-z0-9_-]{32}',
      'pul-[0-9a-f]{40}(?![0-9A-Za-z])',
      'rubygems_[0-9a-f]{48}',
      'sntryu_[0-9a-f]{64}',
      'sntrys_[A-Za-z0-9+/=_-]{40,}',
      'sq0(?:atp|csp)-[A-Za-z0-9_-]{22,}',
      'EAAA[A-Za-z0-9_-]{22,}',
      'pat[A-Za-z0-9]{14}\\.[0-9a-f]{64}',
      'AGE-SECRET-KEY-1[QPZRY9X8GF2TVDW0S3JN54KHCE6MUA7L]{10,}',
      'v1\\.0-[0-9a-f]{24}-[0-9a-f]{100,}',
      'glsa_[A-Za-z0-9]{32}_[0-9a-fA-F]{8}',
      'glc_[A-Za-z0-9+/]{32,}={0,3}',
      'HRKU-AA[A-Za-z0-9_-]{30,}',
      'ntn_[A-Za-z0-9]{40,}',
      'pplx-[A-Za-z0-9]{40,}',
      'pscale_(?:tkn|pw|oauth)_[A-Za-z0-9_=.-]{31,}[A-Za-z0-9_=-]',
      'PMAK-[0-9a-fA-F]{24}-[0-9a-fA-F]{34}',
      'hv[sb]\\.(?=[A-Za-z_-]*\\d)[A-Za-z0-9_-]{24,}',
      'fo1_[A-Za-z0-9_-]{43}',
      'fm(?:1[ar]|2)_[A-Za-z0-9+/]{60,}={0,3}',
      'ops_eyJ[A-Za-z0-9+/]{40,}={0,3}',
      'AIza[0-9A-Za-z_-]{30,}',
      'GOCSPX-[A-Za-z0-9_-]{20,}',
      'ya29\\.[A-Za-z0-9_-]{20,}',
      '1//0[A-Za-z0-9_-]{30,}',
      'shp(?:at|ca|pa|ss)_[0-9a-fA-F]{32}',
      'hf_[A-Za-z0-9]{30,}',
      'api_org_[A-Za-z0-9]{30,}',
      'pypi-Ag[A-Za-z0-9_-]{40,}',
      'do[opr]_v1_[0-9a-f]{64}',
      'gl(?:pat|dt|rt|cbt|ft|ffct|imt|agent|soat|oas)-[A-Za-z0-9_-]{20,}(?:\\.[0-9a-z]{2}\\.[0-9a-z]{9})?',
      'glptt-[0-9a-f]{40}',
      'GR1348941[A-Za-z0-9_-]{20}',
      'npm_[A-Za-z0-9]{30,}',
      'ds[kp]_[A-Za-z0-9_-]{8,}',
    ].join('|') +
    ')',
  'g',
);
const TELEGRAM_BOT_TOKEN = /(?<![0-9])\d{6,12}:A[A-Za-z0-9_-]{33,}/g;
const MAILGUN_KEY = /(?<![A-Za-z0-9_-])(?:key-[0-9a-f]{32}|[0-9a-f]{32}-[0-9a-f]{8}-[0-9a-f]{8})(?![A-Za-z0-9_-])/g;
const AZURE_CLIENT_SECRET = /(?<![A-Za-z0-9_~.-])[A-Za-z0-9_~.]{3}\dQ~[A-Za-z0-9_~.-]{30,}[A-Za-z0-9_~-]/g;
const SECRET_AFTER_PREFIX: readonly RegExp[] = [
  /((?:AccountKey|SharedAccessKey)=)[A-Za-z0-9+/]{40,}={0,2}/gi,
  /(hooks\.slack(?:-gov)?\.com\/(?:services|workflows|triggers|commands|actions)\/)[A-Za-z0-9_+=/-]{16,}/gi,
  /(discord(?:app)?\.com\/api\/(?:v\d+\/)?webhooks\/)\d{5,}\/[A-Za-z0-9_-]{30,}/gi,
  /([?&](?:amp;)?(?:X-Amz-Signature|X-Amz-Security-Token|X-Goog-Signature|Signature|sig)=)[A-Za-z0-9%+/=_.~-]{16,}/gi,
];
const JWT =
  /(?<![A-Za-z0-9_-])(?=((?:[A-Za-z0-9_-]*?-)??)eyJ)\1eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*/g;
const AUTHORIZATION = /\b(Bearer|Basic)(\s+)[A-Za-z0-9._~+/=-]{12,}/gi;

const SECRET_KEY_WORDS = [
  'password',
  'passwd',
  'passphrase',
  'pwd',
  'secret',
  'token',
  'api[_-]?key',
  'apikey',
  'private[_-]?key',
  'access[_-]?key',
  'auth[_-]?key',
  'signing[_-]?key',
  'encryption[_-]?key',
  'credential',
  'salt',
  'dsn',
].join('|');

const VARIABLE_REFERENCE = '\\$\\{[^}\\n]{0,400}\\}';

const KEY_VALUE = new RegExp(
  '((?<![A-Za-z0-9_.-])(?=[A-Za-z0-9_.-]*?(?:' +
    SECRET_KEY_WORDS +
    '))[A-Za-z0-9_.-]*["\']?\\s*[:=]\\s*)("[^"\\n]*"|\'[^\'\\n]*\'|`[^`\\n]*`|' +
    VARIABLE_REFERENCE +
    '|[^\\s,;]+)',
  'gi',
);

const HEX_RUN = /(?<![0-9A-Za-z])[0-9a-fA-F]{32,}(?![0-9A-Za-z])/g;
const LONG_MIXED_RUN = /(?<![A-Za-z0-9_-])[A-Za-z0-9_-]{40,}(?![A-Za-z0-9_-])/g;

const ENV_READ = /^(?:process\.env|Bun\.env|import\.meta\.env|env)\b/;
const VARIABLE_ONLY = /^\$(?:\{[A-Za-z_][A-Za-z0-9_]*(?::?\?[^}]*|:?-)?\}|[A-Za-z_][A-Za-z0-9_]*)$/;
const VARIABLE_WITH_DEFAULT = /^(\$\{[A-Za-z_][A-Za-z0-9_]*:?[-=+])([^}]+)(\})$/;
const PLAIN_LITERAL = /^(?:true|false|null|undefined|~)$/i;

function unquoted(value: string): { open: string; inner: string; close: string } {
  const first = value[0] ?? '';
  const last = value.at(-1) ?? '';
  const quoted = value.length >= 2 && (first === '"' || first === "'" || first === '`') && last === first;
  return quoted ? { open: first, inner: value.slice(1, -1), close: last } : { open: '', inner: value, close: '' };
}

function maskedValue(value: string): string | null {
  const { open, inner, close } = unquoted(value);
  if (inner === '' || PLAIN_LITERAL.test(inner) || ENV_READ.test(inner) || VARIABLE_ONLY.test(inner)) return null;
  const withDefault = VARIABLE_WITH_DEFAULT.exec(inner);
  if (withDefault !== null) {
    return (withDefault[2] ?? '') === MASK
      ? null
      : open + (withDefault[1] ?? '') + MASK + (withDefault[3] ?? '') + close;
  }
  return inner === MASK ? null : open + MASK + close;
}

function hasLetterDigitAndCase(run: string): boolean {
  return /[a-z]/.test(run) && /[A-Z]/.test(run) && /\d/.test(run);
}

const TEXT_KEY_VALUE = new RegExp(
  '(?<![A-Za-z0-9_.-])([A-Za-z0-9_.-]+)(?=["\'\\s=:])(?<=(?:' +
    SECRET_KEY_WORDS +
    ')(?:[_-]?(?:key|base|value|hash)|[_-]?[0-9]+(?![0-9]))*)(["\']?)(\\s*(?:=>|=|:)\\s*)' +
    '("(?:[^"\\\\\\n]|\\\\.)*"|\'[^\'\\n]*\'|`[^`\\n]*`|' +
    VARIABLE_REFERENCE +
    '|<[^<>\\n]*>|[^\\s,;&"\'`<>]+)',
  'gi',
);
const TEXT_AUTHORIZATION = /\b(Bearer|Basic)(\s+)([A-Za-z0-9._~+/=-]{12,})/gi;
const CHECKSUM_RUN = /^sha(?:1|256|384|512)-/i;

const TEXT_LITERAL = /^(?:true|false|null|undefined|none|nil|nan)$/i;
const TEXT_PLACEHOLDER = /^(?:<.*>|\*+|x{3,}|\[.*|\{.*)$/i;
const PATH_VALUE = /^(?:\.{0,2}\/|~\/|[A-Za-z]:[\\/])/;
const ONLY_WORDS = /^(?:[A-Z]?[a-z]+(?:[A-Z][a-z]+)*|[A-Z]+)(?:[_.-](?:[A-Z]?[a-z]+(?:[A-Z][a-z]+)*|[A-Z]+))*$/;
const STATUS_WORD = /^(?:required|missing|invalid|expired|incorrect|wrong|empty|mismatch|redacted|hidden|masked)$/i;
const ENV_KEY = /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$/;
const PASSWORD_KEY = /password|passwd|passphrase|pwd|secret/i;
const TRAILING_PUNCTUATION = /(?<![.,:;!?)\]}])[.,:;!?)\]}]+$/;

type Assignment = { key: string; jsonKey: boolean; separator: string };

function looksLikeSecret(assignment: Assignment, quoted: boolean, core: string): boolean {
  const { key, jsonKey, separator } = assignment;
  if (ENV_KEY.test(key) && separator === '=') return true;
  if (quoted && (jsonKey || PASSWORD_KEY.test(key))) return !STATUS_WORD.test(core);
  if (/^\d+$/.test(core)) return core.length >= (PASSWORD_KEY.test(key) ? 4 : 16);
  if (core.length < 4 || ONLY_WORDS.test(core)) return false;
  return /[A-Za-z]/.test(core) && /[0-9!@#$%^&*+=|~?]/.test(core);
}

function textValue(assignment: Assignment, value: string): string | null {
  const { open, inner, close } = unquoted(value);
  const core = inner.replace(TRAILING_PUNCTUATION, '');
  if (!/[A-Za-z0-9]/.test(core) || /\s/.test(inner)) return null;
  if (TEXT_LITERAL.test(core) || TEXT_PLACEHOLDER.test(core) || core.includes(MASK)) return null;
  if (ENV_READ.test(inner) || VARIABLE_ONLY.test(inner) || PATH_VALUE.test(inner)) return null;
  const withDefault = VARIABLE_WITH_DEFAULT.exec(inner);
  if (withDefault !== null) return maskedValue(value);
  const quoted = open !== '';
  if (!looksLikeSecret(assignment, quoted, core)) return null;
  return quoted ? `${open}${MASK}${close}` : `${MASK}${inner.slice(core.length)}`;
}

function looksRandom(run: string): boolean {
  if (!hasLetterDigitAndCase(run)) return false;
  const classOf = (character: string): number => {
    if (/[a-z]/.test(character)) return 1;
    if (/[A-Z]/.test(character)) return 2;
    return /\d/.test(character) ? 3 : 4;
  };
  let changes = 0;
  for (let index = 1; index < run.length; index += 1) {
    if (classOf(run.charAt(index)) !== classOf(run.charAt(index - 1))) changes += 1;
  }
  return changes / run.length >= 0.3;
}

function maskAfterPrefixes(value: string, hit: () => string): string {
  return SECRET_AFTER_PREFIX.reduce(
    (text, pattern) => text.replace(pattern, (_whole, prefix: string) => `${prefix}${hit()}`),
    value,
  );
}

export function maskTextSecrets(value: string): MaskedText {
  let masked = 0;
  const hit = (): string => {
    masked += 1;
    return MASK;
  };
  const withoutBlocks = value
    .replace(PEM_BLOCK, hit)
    .replace(URL_CREDENTIALS, (found, _user: string, password: string) =>
      VARIABLE_ONLY.test(password) || password === MASK ? found : `://${hit()}@`,
    );
  const text = maskAfterPrefixes(withoutBlocks, hit)
    .replace(KNOWN_TOKEN, hit)
    .replace(TELEGRAM_BOT_TOKEN, hit)
    .replace(MAILGUN_KEY, hit)
    .replace(AZURE_CLIENT_SECRET, hit)
    .replace(JWT, (_whole, before: string) => `${before}${hit()}`)
    .replace(TEXT_AUTHORIZATION, (whole, scheme: string, space: string, token: string) =>
      /[0-9+/=]|[a-z][A-Z]/.test(token) ? `${scheme}${space}${hit()}` : whole,
    )
    .replace(TEXT_KEY_VALUE, (whole, key: string, quote: string, separator: string, tail: string) => {
      const replaced = textValue({ key, jsonKey: quote !== '', separator }, tail);
      if (replaced === null) return whole;
      masked += 1;
      return `${key}${quote}${separator}${replaced}`;
    })
    .replace(LONG_MIXED_RUN, (run) => (looksRandom(run) && !CHECKSUM_RUN.test(run) ? hit() : run));
  return { text, masked };
}

export function maskModelSecrets(value: string): string {
  return maskTextSecrets(value)
    .text.replace(HEX_RUN, MASK)
    .replace(LONG_MIXED_RUN, (run) => (hasLetterDigitAndCase(run) ? MASK : run));
}

export function maskSecrets(value: string): MaskedText {
  let masked = 0;
  const hit = (): string => {
    masked += 1;
    return MASK;
  };
  const withoutBlocks = value
    .replace(PEM_BLOCK, hit)
    .replace(URL_CREDENTIALS, (whole, _user: string, password: string) =>
      VARIABLE_ONLY.test(password) ? whole : `://${hit()}@`,
    );
  const text = maskAfterPrefixes(withoutBlocks, hit)
    .replace(KNOWN_TOKEN, hit)
    .replace(TELEGRAM_BOT_TOKEN, hit)
    .replace(MAILGUN_KEY, hit)
    .replace(AZURE_CLIENT_SECRET, hit)
    .replace(JWT, (_whole, before: string) => `${before}${hit()}`)
    .replace(AUTHORIZATION, (_whole, scheme: string, space: string) => `${scheme}${space}${hit()}`)
    .replace(KEY_VALUE, (whole, head: string, tail: string) => {
      const replaced = maskedValue(tail);
      if (replaced === null) return whole;
      masked += 1;
      return head + replaced;
    })
    .replace(HEX_RUN, hit)
    .replace(LONG_MIXED_RUN, (run) => (hasLetterDigitAndCase(run) ? hit() : run));
  return { text, masked };
}
