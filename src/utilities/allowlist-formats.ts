import { LOG_SERVICE_NAME } from '@desk/utilities/log.ts';

export type AllowlistField =
  | 'service'
  | 'operation'
  | 'environment'
  | 'errorCode'
  | 'exceptionType'
  | 'failureKind'
  | 'setupStep'
  | 'repoPath'
  | 'sha'
  | 'serviceVersion'
  | 'level'
  | 'label'
  | 'model'
  | 'errorSourceKey'
  | 'component'
  | 'productArea';

export const LONG_DIGIT_RUN = /\d{6,}/;

export const MAX_OPERATION_LENGTH = 120;
const HEX_TOKEN_ANY_CASE = '(?<![A-Za-z0-9])(?=[0-9A-Fa-f]*\\d)[0-9A-Fa-f]{8,}(?![A-Za-z0-9])';
const NATS_OPERATION = new RegExp(
  `^(?=[A-Za-z0-9$._-]{1,${MAX_OPERATION_LENGTH}}$)(?!.*${HEX_TOKEN_ANY_CASE})\\$?[A-Za-z0-9]+(?:[._-][A-Za-z0-9]+)+$`,
);
const ROUTE_SEGMENT = '(?:[a-z0-9]+(?:[._-][a-z0-9]+)*|<key>)';
const HEX_TOKEN = '(?<![a-z0-9])(?=[0-9a-f]*\\d)[0-9a-f]{8,}(?![a-z0-9])';
const HTTP_ROUTE = new RegExp(
  `^(?=.{1,${MAX_OPERATION_LENGTH}}$)(?!.*${HEX_TOKEN})/${ROUTE_SEGMENT}(?:/${ROUTE_SEGMENT})*$`,
);

const FORMATS: Record<AllowlistField, RegExp> = {
  service: /^[a-z0-9._-]{1,120}$/,
  operation: new RegExp(`${NATS_OPERATION.source}|${HTTP_ROUTE.source}`),
  environment: /^[a-z0-9._:-]{1,60}$/,
  errorCode: /^(?=.{1,80}$)[A-Z][A-Z0-9]*(?:[_-][A-Z0-9]+)+$/,
  exceptionType: /^(?=.{1,81}$)(?:[A-Za-z][A-Za-z0-9_$]*\.){0,4}(?:[A-Za-z][A-Za-z0-9_$]*)?(?:Error|Exception)$/,
  failureKind:
    /^(?:timeout|no-responders|connection-closed|disconnected|request|envelope-decode|envelope-shape|response-parse|setup|unauthenticated|unknown|credentials-unavailable|scope-key-missing|request-invalid)$/,
  setupStep: /^(?:connection|credentials|prepare)$/,
  repoPath: /^(?=.{1,200}$)(?!.*(?:^|\/)\.{1,2}(?:\/|$))[A-Za-z0-9_@.+-]+(?:\/[A-Za-z0-9_@.+-]+)*$/,
  sha: /^[0-9a-f]{40}$/,
  serviceVersion:
    /^(?:v?\d{1,4}\.\d{1,4}\.\d{1,4}(?:-[0-9A-Za-z.]{1,30})?|[0-9a-f]{7,40}|development|local|staging|production)$/,
  level: /^(?:trace|debug|info|warn|warning|error|fatal)$/,
  label: /^[a-z0-9][a-z0-9._:-]{0,49}$/,
  model: /^claude-[a-z0-9.-]{1,60}$/,
  errorSourceKey: /^[a-z0-9][a-z0-9-]{0,62}$/,
  component: /^c3-\d{1,5}$/,
  productArea: /^[a-z][a-z0-9-]{1,40}$/,
};

const DIGIT_RUN_EXEMPT: ReadonlySet<AllowlistField> = new Set(['sha', 'serviceVersion']);

export function allowValue(field: AllowlistField, value: string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  if (!FORMATS[field].test(value)) return null;
  if (!DIGIT_RUN_EXEMPT.has(field) && LONG_DIGIT_RUN.test(value)) return null;
  return value;
}

export type StructuredField =
  | 'level'
  | 'failureKind'
  | 'setupStep'
  | 'errorCode'
  | 'exceptionType'
  | 'serviceVersion'
  | 'operation'
  | 'traceId'
  | 'spanId';

const UPPER_CODE = '[A-Z][A-Z0-9]*(?:-[A-Z0-9]+)*(?:_[A-Z0-9]+(?:-[A-Z0-9]+)*)+';
const SNAKE_CODE = '[a-z][a-z0-9]*(?:_[a-z0-9]+)+';
const NO_DATE_SPELLED_AS_CODE = '(?!.*[-_]\\d+[-_]\\d+(?:[-_]|$))';
const NATS_SEGMENT = '[A-Za-z][A-Za-z0-9]*(?:[_-](?=[A-Za-z0-9]*[A-Za-z])[A-Za-z0-9]+)*';
const ROUTE_WORD = '(?=[a-z0-9]*[a-z])[a-z0-9]+';
const STRUCTURED_ROUTE_SEGMENT = `(?:${ROUTE_WORD}(?:[._-]${ROUTE_WORD})*|<n>|<id>|<hex>)`;
const VERSION_NUMBER = '(?:0|[1-9]\\d{0,2})';
const STRUCTURED_VERSION = new RegExp(
  `^(?:v?${VERSION_NUMBER}\\.${VERSION_NUMBER}\\.${VERSION_NUMBER}(?:-(?:alpha|beta|rc|dev|next|canary|snapshot|pre)(?:\\.${VERSION_NUMBER})?)?|(?=[0-9a-f]*\\d)(?=[0-9a-f]*[a-f])[0-9a-f]{40}|development|local|staging|production|e2e)$`,
);
const STRUCTURED_NATS_OPERATION = new RegExp(
  `^(?=[A-Za-z0-9$._-]{1,${MAX_OPERATION_LENGTH}}$)(?=.*[._-])(?!.*${HEX_TOKEN_ANY_CASE})\\$?${NATS_SEGMENT}(?:\\.${NATS_SEGMENT})*$`,
);
const STRUCTURED_HTTP_ROUTE = new RegExp(
  `^(?=.{1,${MAX_OPERATION_LENGTH}}$)(?!.*${HEX_TOKEN})/${STRUCTURED_ROUTE_SEGMENT}(?:/${STRUCTURED_ROUTE_SEGMENT})*$`,
);

const STRUCTURED_FORMATS: Record<StructuredField, RegExp> = {
  level: FORMATS.level,
  failureKind: FORMATS.failureKind,
  setupStep: FORMATS.setupStep,
  errorCode: new RegExp(`^(?=.{1,80}$)${NO_DATE_SPELLED_AS_CODE}(?:${UPPER_CODE}|${SNAKE_CODE})$`),
  exceptionType: new RegExp(
    `^(?=.{1,80}$)${NO_DATE_SPELLED_AS_CODE}(?:(?:[A-Z][A-Za-z0-9]*)?(?:Error|Exception)|${UPPER_CODE})$`,
  ),
  serviceVersion: STRUCTURED_VERSION,
  operation: new RegExp(`${STRUCTURED_NATS_OPERATION.source}|${STRUCTURED_HTTP_ROUTE.source}`),
  traceId: /^[0-9a-f]{32}$/,
  spanId: /^[0-9a-f]{16}$/,
};

const STRUCTURED_DIGIT_RUN_EXEMPT: ReadonlySet<StructuredField> = new Set(['serviceVersion', 'traceId', 'spanId']);

export function allowStructured(field: StructuredField, value: string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  if (!STRUCTURED_FORMATS[field].test(value)) return null;
  if (!STRUCTURED_DIGIT_RUN_EXEMPT.has(field) && LONG_DIGIT_RUN.test(value)) return null;
  return value;
}

const SYSTEM_ERROR_CODES = `
E2BIG EACCES EADDRINUSE EADDRNOTAVAIL EAFNOSUPPORT EAGAIN EALREADY EBADF EBADFAMILY EBADMSG EBADNAME EBADQUERY
EBADRESP EBUSY ECANCELED ECANCELLED ECHARSET ECHILD ECONNABORTED ECONNREFUSED ECONNRESET EDEADLK EDESTADDRREQ EDOM
EDQUOT EEXIST EFAULT EFBIG EFORMERR EFTYPE EHOSTDOWN EHOSTUNREACH EIDRM EILSEQ EINPROGRESS EINTR EINVAL EIO EISCONN
EISDIR ELOOP EMFILE EMLINK EMSGSIZE EMULTIHOP ENAMETOOLONG ENETDOWN ENETRESET ENETUNREACH ENFILE ENOBUFS ENODATA
ENODEV ENOENT ENOEXEC ENOLCK ENOLINK ENOMEM ENOMSG ENONET ENOPROTOOPT ENOSPC ENOSR ENOSTR ENOSYS ENOTCONN ENOTDIR
ENOTEMPTY ENOTFOUND ENOTIMP ENOTSOCK ENOTSUP ENOTTY ENXIO EOF EOPNOTSUPP EOVERFLOW EPERM EPIPE EPROTO
EPROTONOSUPPORT EPROTOTYPE ERANGE EREFUSED EREMOTEIO EROFS ESERVFAIL ESHUTDOWN ESOCKTNOSUPPORT ESPIPE ESRCH ESTALE
ETIME ETIMEDOUT ETIMEOUT ETXTBSY EUNATCH EWOULDBLOCK EXDEV UNKNOWN`;
const BUN_FETCH_ERROR_CODES = `
ConnectionRefused FailedToOpenSocket HTTP2Unsupported HTTP3Unsupported InvalidHTTPResponse InvalidRedirectURL
RedirectURLInvalid RedirectURLTooLong ShortRead Timeout TooManyRedirects UnexpectedData UnexpectedRedirect
UnrequestedUpgrade UnsupportedRedirectProtocol UnsupportedTransferEncoding WriteFailed`;
const POSTGRES_SQLSTATES = `
00000 01000 01003 01004 01006 01007 01008 0100C 01P01 02000 02001 03000 08000 08001 08003 08004 08006 08007 08P01
09000 0A000 0B000 0F000 0F001 0L000 0LP01 0P000 0Z000 0Z002 20000 21000 22000 22001 22002 22003 22004 22005 22007
22008 22009 2200B 2200C 2200D 2200F 2200G 2200H 2200L 2200M 2200N 2200S 2200T 22010 22011 22012 22013 22014 22015
22016 22018 22019 2201B 2201E 2201F 2201G 2201W 2201X 22021 22022 22023 22024 22025 22026 22027 2202E 2202G 2202H
22030 22031 22032 22033 22034 22035 22036 22037 22038 22039 2203A 2203B 2203C 2203D 2203E 2203F 2203G 22P01 22P02
22P03 22P04 22P05 22P06 22P07 23000 23001 23502 23503 23505 23514 23P01 24000 25000 25001 25002 25003 25004 25005
25006 25007 25008 25P01 25P02 25P03 25P04 26000 27000 28000 28P01 2B000 2BP01 2D000 2F000 2F002 2F003 2F004 2F005
34000 38000 38001 38002 38003 38004 39000 39001 39004 39P01 39P02 39P03 3B000 3B001 3D000 3F000 40000 40001 40002
40003 40P01 42000 42501 42601 42602 42611 42622 42701 42702 42703 42704 42710 42712 42723 42725 42803 42804 42809
42830 42846 42883 428C9 42939 42P01 42P02 42P03 42P04 42P05 42P06 42P07 42P08 42P09 42P10 42P11 42P12 42P13 42P14
42P15 42P16 42P17 42P18 42P19 42P20 42P21 42P22 44000 53000 53100 53200 53300 53400 54000 54001 54011 54023 55000
55006 55P02 55P03 55P04 57000 57014 57P01 57P02 57P03 57P04 57P05 58000 58030 58P01 58P02 F0000 F0001 HV000 HV001
HV002 HV004 HV005 HV006 HV007 HV008 HV009 HV00A HV00B HV00C HV00D HV00J HV00K HV00L HV00M HV00N HV00P HV00Q HV00R
HV010 HV014 HV021 HV024 HV090 HV091 P0000 P0001 P0002 P0003 P0004 XX000 XX001 XX002`;

const DESK_RUNTIME_ERROR_CODES: ReadonlySet<string> = new Set(
  [SYSTEM_ERROR_CODES, BUN_FETCH_ERROR_CODES, POSTGRES_SQLSTATES].flatMap((codes) => codes.trim().split(/\s+/)),
);

export function allowErrorCode(service: string | null, value: string | null | undefined): string | null {
  const code = allowValue('errorCode', value);
  if (code !== null) return code;
  if (service !== LOG_SERVICE_NAME || value === null || value === undefined) return null;
  return DESK_RUNTIME_ERROR_CODES.has(value) ? value : allowStructured('errorCode', value);
}

export function allowValues(field: AllowlistField, values: readonly (string | null | undefined)[]): string[] {
  const kept = new Set<string>();
  for (const value of values) {
    const allowed = allowValue(field, value);
    if (allowed !== null) kept.add(allowed);
  }
  return [...kept].sort();
}

export const UNKNOWN_OPERATION = 'unknown-operation';

export function factTitle(parts: {
  service: string;
  errorCode: string | null;
  exceptionType: string | null;
  operation: string | null;
}): string {
  const what = parts.errorCode ?? parts.exceptionType ?? 'error';
  return `${parts.service}: ${what} in ${parts.operation ?? UNKNOWN_OPERATION}`;
}
