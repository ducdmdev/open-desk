import type { MissingField } from '@desk/database/schemas/release-environments.ts';
import { tellingNames } from '@desk/resources/named-fetch.ts';
import {
  APP_CONFIG_PATH,
  type BackendNotConfirmed,
  judgeReleaseVersionDocument,
  looksLikeHtml,
  normalizeVersion,
  RELEASE_VERSION_PATH,
  type ReleaseVersionVerdict,
  type ReportedVersions,
  reportedVersions,
} from '@desk/resources/release-version-document.ts';
import { type NetworkFailure, networkFailureOf } from '@desk/utilities/network-failure.ts';
import { atom } from '@pumped-fn/lite';

export const RELEASE_VERSION_TIMEOUT_MS = 10_000;
export const RELEASE_VERSION_MAX_BYTES = 64 * 1024;
const USER_AGENT = 'open-desk';
const DERIVED_FIELD = 'appVersion';
const LISTED_FIELDS = 5;
const FIELD_NAME = /^[\p{L}_$][\p{L}\p{N}_$.-]{0,63}$/u;
const DOCUMENT_PARTS = ['frontend', 'backend'];

export type ReleaseVersionUnreachable =
  | Exclude<NetworkFailure, 'network_error'>
  | 'network'
  | 'not_json'
  | 'field_missing'
  | 'too_large';

type UnreachableCode = ReleaseVersionUnreachable | `http_${number}`;

export type ReleaseVersionRead =
  | { kind: 'version'; version: string; reported?: ReportedVersions }
  | { kind: 'other'; code: 'not_a_version' | BackendNotConfirmed; reported?: ReportedVersions }
  | { kind: 'unreachable'; code: UnreachableCode; missing?: MissingField };

export type ReleaseVersionHttp = {
  read(input: { url: string; field: string }): Promise<ReleaseVersionRead>;
};

export type ReleaseVersionFetch = (url: string, init: RequestInit) => Promise<Response>;

type Body = { status: 'ok'; text: string } | { status: 'failed'; code: ReleaseVersionUnreachable };

function unreachableBy(error: unknown): ReleaseVersionUnreachable {
  const failure = networkFailureOf(error);
  return failure === 'network_error' ? 'network' : failure;
}

function declaredTooLarge(response: Response): boolean {
  const declared = response.headers.get('content-length');
  return declared !== null && /^\d+$/.test(declared) && Number(declared) > RELEASE_VERSION_MAX_BYTES;
}

async function readCapped(response: Response): Promise<Body> {
  if (declaredTooLarge(response)) return { status: 'failed', code: 'too_large' };
  if (response.body === null) return { status: 'ok', text: '' };
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      total += next.value.byteLength;
      if (total > RELEASE_VERSION_MAX_BYTES) {
        await reader.cancel();
        return { status: 'failed', code: 'too_large' };
      }
      chunks.push(next.value);
    }
  } catch (error) {
    return { status: 'failed', code: unreachableBy(error) };
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { status: 'ok', text: new TextDecoder().decode(bytes) };
}

function parseJson(text: string): { ok: true; value: unknown } | { ok: false } {
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch {
    return { ok: false };
  }
}

function isObject(body: unknown): body is object {
  return typeof body === 'object' && body !== null && !Array.isArray(body);
}

function fieldOf(body: unknown, field: string): unknown {
  return isObject(body) ? Reflect.get(body, field) : undefined;
}

function missingField(body: unknown, field: string): MissingField {
  const keys = isObject(body) ? Object.keys(body) : [];
  const others = keys.filter((key) => key !== field);
  const found = others.filter((key) => FIELD_NAME.test(key)).slice(0, LISTED_FIELDS);
  return { field, present: keys.includes(field), found, more: others.length > found.length };
}

function fieldMissing(missing?: MissingField): ReleaseVersionRead {
  return { kind: 'unreachable', code: 'field_missing', ...(missing === undefined ? {} : { missing }) };
}

function partMissing(body: unknown): ReleaseVersionRead {
  const part = DOCUMENT_PARTS.find((name) => !isObject(fieldOf(body, name)));
  return fieldMissing(part === undefined ? undefined : missingField(body, part));
}

type Fetched = { status: 'json'; value: unknown } | { status: 'failed'; code: UnreachableCode; absent: boolean };

function failed(code: UnreachableCode, absent = false): Fetched {
  return { status: 'failed', code, absent };
}

async function fetchJson(fetchImpl: ReleaseVersionFetch, url: string): Promise<Fetched> {
  let response: Response;
  try {
    response = await fetchImpl(url, {
      method: 'GET',
      redirect: 'manual',
      credentials: 'omit',
      headers: { accept: 'application/json', 'user-agent': USER_AGENT },
    });
  } catch (error) {
    return failed(unreachableBy(error));
  }
  if (response.status < 200 || response.status > 299) {
    await response.body?.cancel().catch(() => undefined);
    return failed(`http_${response.status}`, response.status === 404);
  }
  const body = await readCapped(response);
  if (body.status === 'failed') return failed(body.code);
  const json = parseJson(body.text);
  if (!json.ok) return failed('not_json', looksLikeHtml(response, body.text));
  return { status: 'json', value: json.value };
}

function readOfField(fetched: Fetched, field: string): ReleaseVersionRead {
  if (fetched.status === 'failed') return { kind: 'unreachable', code: fetched.code };
  const value = fieldOf(fetched.value, field);
  if (typeof value !== 'string' || value.trim() === '') return fieldMissing(missingField(fetched.value, field));
  const version = normalizeVersion(value);
  return version === null ? { kind: 'other', code: 'not_a_version' } : { kind: 'version', version };
}

function readOfVerdict(
  verdict: Exclude<ReleaseVersionVerdict, { kind: 'not_a_document' }>,
  reported: ReportedVersions,
): ReleaseVersionRead {
  switch (verdict.kind) {
    case 'confirmed':
      return { kind: 'version', version: verdict.version, reported };
    case 'frontend_not_a_version':
      return { kind: 'other', code: 'not_a_version', reported };
    case 'not_confirmed':
      return { kind: 'other', code: verdict.code, reported };
    default:
      return verdict satisfies never;
  }
}

type Source =
  | { kind: 'field'; url: string; field: string }
  | { kind: 'document'; url: string; fallback: { url: string; field: string } | null };

function sourceOf(url: string, field: string): Source {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return { kind: 'field', url, field };
  }
  const path = parsed.pathname.replace(/\/+$/, '');
  if (path.endsWith(RELEASE_VERSION_PATH)) return { kind: 'document', url, fallback: null };
  if (!path.endsWith(APP_CONFIG_PATH) || field !== DERIVED_FIELD) return { kind: 'field', url, field };
  const route = new URL(parsed);
  route.pathname = `${path.slice(0, -APP_CONFIG_PATH.length)}${RELEASE_VERSION_PATH}`;
  route.search = '';
  route.hash = '';
  return { kind: 'document', url: route.toString(), fallback: { url, field } };
}

function routeAnswer(route: Fetched): ReleaseVersionRead | null {
  if (route.status === 'failed') return route.absent ? null : { kind: 'unreachable', code: route.code };
  const verdict = judgeReleaseVersionDocument(route.value);
  return verdict.kind === 'not_a_document'
    ? partMissing(route.value)
    : readOfVerdict(verdict, reportedVersions(route.value));
}

export function createReleaseVersionHttp(fetchImpl: ReleaseVersionFetch): ReleaseVersionHttp {
  return {
    read: async ({ url, field }) => {
      const source = sourceOf(url, field);
      if (source.kind === 'field') return readOfField(await fetchJson(fetchImpl, source.url), source.field);
      const route = await fetchJson(fetchImpl, source.url);
      const answer = routeAnswer(route);
      if (answer !== null) return answer;
      if (source.fallback !== null) {
        return readOfField(await fetchJson(fetchImpl, source.fallback.url), source.fallback.field);
      }
      return { kind: 'unreachable', code: route.status === 'failed' ? route.code : 'field_missing' };
    },
  };
}

export const releaseVersionHttp = atom({
  factory: (): ReleaseVersionHttp =>
    createReleaseVersionHttp(
      tellingNames((url, init) => fetch(url, { ...init, signal: AbortSignal.timeout(RELEASE_VERSION_TIMEOUT_MS) })),
    ),
});
