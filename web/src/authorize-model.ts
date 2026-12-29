import type { ApiError, OAuthAuthorization, OAuthDecision } from '@web/api.ts';
import { describeApiError } from '@web/board-model.ts';
import { clientName, quotedName } from '@web/client-names.ts';

export const REQUEST_PARAM = 'request';
export const GRANT_IDLE_DAYS = 30;
export const GRANT_ABSOLUTE_DAYS = 90;

const REQUEST_PATTERN = /^oar_[A-Za-z0-9_-]{43}$/;
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);
const APP_SCHEME_PATTERN = /^[a-z][a-z0-9+.-]*\.[a-z0-9+.-]+$/;

export function requestTokenFrom(raw: string | null): string | null {
  return raw !== null && REQUEST_PATTERN.test(raw) ? raw : null;
}

export function navigableRedirect(target: string): string | null {
  let url: URL;
  try {
    url = new URL(target);
  } catch {
    return null;
  }
  if (url.username !== '' || url.password !== '') return null;
  if (url.protocol === 'https:') return url.href;
  if (url.protocol === 'http:') return LOOPBACK_HOSTS.has(url.hostname) ? url.href : null;
  return APP_SCHEME_PATTERN.test(url.protocol.slice(0, -1)) ? url.href : null;
}

type ConsentWords = {
  who: string;
  name: string | null;
  where: string | null;
  may: string;
  limits: string[];
  ends: string;
  warning: string | null;
  care: string | null;
};

function whoAsks({ kind, host }: OAuthAuthorization['redirect']): string {
  switch (kind) {
    case 'loopback':
      return 'A program on this computer';
    case 'web':
      return 'A website';
    case 'app':
      return host === 'unknown' ? 'Something unknown' : 'An app on this device';
    default:
      return kind satisfies never;
  }
}

function mayDo(role: OAuthAuthorization['user']['role'], limited: boolean, reads: boolean): string {
  const which = limited ? 'tickets' : 'all tickets';
  if (reads) return `Read ${which}.`;
  const settings = role === 'admin' ? ' Also change projects, the workflow and rules.' : '';
  return `Read, file, comment on and move ${which}.${settings}`;
}

function limitsOf(project: string | null, reads: boolean): string[] {
  const asked = project === null ? [] : [`It asks for ${project} only.`];
  if (reads) return [...asked, 'At this address it can change nothing. Your sign-in could do more.'];
  return project === null ? [] : [...asked, 'The sign-in itself works for every project you see.'];
}

export function consentWords(authorization: OAuthAuthorization, projectName: string | null): ConsentWords {
  const { redirect, client, user } = authorization;
  const project = authorization.project == null ? null : (projectName ?? authorization.project);
  const reads = authorization.readOnly === true;
  const web = redirect.kind === 'web';
  return {
    who: whoAsks(redirect),
    name: clientName(client.name),
    where: web ? `The website ${redirect.host}` : null,
    may: mayDo(user.role, project !== null, reads),
    limits: limitsOf(project, reads),
    ends: `After ${GRANT_IDLE_DAYS} days unused, or after ${GRANT_ABSOLUTE_DAYS} days.`,
    warning: web
      ? `${redirect.host} is a website, not a program here. Allow only if you trust it and started there.`
      : null,
    care: web ? null : 'Allow it only if you started this yourself.',
  };
}

export type Answered = { say: string; more: string; target: string | null; back: string | null };

function nothingSent({ kind, host }: OAuthAuthorization['redirect']): string {
  if (kind !== 'app') return `Nothing was sent to ${host}.`;
  return host === 'unknown' ? 'Nothing was sent.' : `Nothing was sent to the app ${host}.`;
}

export function answered(
  decision: OAuthDecision,
  redirectTo: string,
  name: string | null,
  redirect: OAuthAuthorization['redirect'],
): Answered {
  const target = navigableRedirect(redirectTo);
  const client = name === null ? 'Your AI client' : quotedName(name);
  const approved = decision === 'approve';
  const verb = approved ? 'Allowed' : 'Denied';
  if (target === null) {
    const back = name === null ? 'your AI client' : quotedName(name);
    const more = `This page cannot open the return address. Go back to ${back} yourself.`;
    return { say: `${verb}.`, more, target: null, back: null };
  }
  const local = redirect.kind === 'loopback';
  const more = approved ? `${client} says when it is signed in.` : `${client} gets no access.`;
  if (local) return { say: `${verb}. You can close this tab.`, more, target, back: null };
  if (approved) return { say: `Allowed. ${client} opens again.`, more, target, back: null };
  return { say: `Denied. ${nothingSent(redirect)}`, more, target: null, back: target };
}

export type Refusal = { say: string; more: string };

const AGAIN = 'Start the sign-in again from your AI client.';

export const MISSING_REQUEST: Refusal = {
  say: 'This page needs the link of your AI client.',
  more: 'Start the sign-in there again.',
};

const REFUSALS = new Map<string, Refusal>(
  Object.entries({
    authorization_not_found: {
      say: 'This request is not known in this browser.',
      more: 'Use the browser your AI client opened. Or start the sign-in again.',
    },
    authorization_expired: { say: 'This request has ended.', more: `It lasts 10 minutes. ${AGAIN}` },
    authorization_decided: {
      say: 'This request is answered already.',
      more: 'Go back to your AI client. Or start the sign-in again.',
    },
    authorization_session_mismatch: { say: 'This request belongs to another sign-in.', more: AGAIN },
    session_required: { say: 'Only a signed-in browser can answer this.', more: AGAIN },
  }),
);

export function refusalOf(error: ApiError): Refusal {
  if (error.kind === 'unauthorized') return { say: 'You are signed out. Nothing was allowed.', more: AGAIN };
  const known = error.kind === 'request_failed' ? REFUSALS.get(error.code) : undefined;
  return known ?? { say: 'This request cannot be answered.', more: AGAIN };
}

export function retryable(error: ApiError): boolean {
  if (error.kind === 'network') return true;
  return error.kind === 'request_failed' && error.status >= 500;
}

export function notSent(error: ApiError): string {
  return `Not sent. ${describeApiError(error)}`;
}
