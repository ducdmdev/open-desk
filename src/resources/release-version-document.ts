const VERSION = /^v?(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})$/;

export const RELEASE_VERSION_PATH = '/release-version';
export const APP_CONFIG_PATH = '/api/config';

export type BackendNotConfirmed =
  | 'backend_unreachable'
  | 'backend_unconfigured'
  | 'backend_differs'
  | 'backend_not_a_version';

export type ReleaseVersionVerdict =
  | { kind: 'confirmed'; version: string }
  | { kind: 'frontend_not_a_version' }
  | { kind: 'not_confirmed'; code: BackendNotConfirmed }
  | { kind: 'not_a_document' };

const NOT_A_DOCUMENT: ReleaseVersionVerdict = { kind: 'not_a_document' };

export function normalizeVersion(raw: string): string | null {
  const match = VERSION.exec(raw.trim());
  return match === null ? null : `${match[1]}.${match[2]}.${match[3]}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function versionOf(value: unknown): string | null {
  return typeof value === 'string' ? normalizeVersion(value) : null;
}

function judgeBackend(backend: Record<string, unknown>, frontendVersion: string): ReleaseVersionVerdict {
  switch (backend.status) {
    case 'ok': {
      const version = versionOf(backend.version);
      if (version === null) return { kind: 'not_confirmed', code: 'backend_not_a_version' };
      if (version !== frontendVersion) return { kind: 'not_confirmed', code: 'backend_differs' };
      return { kind: 'confirmed', version };
    }
    case 'unreachable':
      return { kind: 'not_confirmed', code: 'backend_unreachable' };
    case 'unconfigured':
      return { kind: 'not_confirmed', code: 'backend_unconfigured' };
    default:
      return NOT_A_DOCUMENT;
  }
}

export function judgeReleaseVersionDocument(body: unknown): ReleaseVersionVerdict {
  if (!isRecord(body) || !isRecord(body.frontend) || !isRecord(body.backend)) return NOT_A_DOCUMENT;
  const frontendVersion = versionOf(body.frontend.version);
  if (frontendVersion === null) return { kind: 'frontend_not_a_version' };
  return judgeBackend(body.backend, frontendVersion);
}

export type ReportedVersions = { frontend: string | null; backend: string | null };

export const NOTHING_REPORTED: ReportedVersions = { frontend: null, backend: null };

export function reportedVersions(body: unknown): ReportedVersions {
  if (!isRecord(body)) return NOTHING_REPORTED;
  const frontend = isRecord(body.frontend) ? versionOf(body.frontend.version) : null;
  const backend = isRecord(body.backend) && body.backend.status === 'ok' ? versionOf(body.backend.version) : null;
  return { frontend, backend };
}

export function looksLikeHtml(response: Response, text: string): boolean {
  const contentType = response.headers.get('content-type') ?? '';
  return contentType.toLowerCase().includes('text/html') || text.trimStart().startsWith('<');
}
