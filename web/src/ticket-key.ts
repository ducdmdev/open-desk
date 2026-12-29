const PROJECT_KEY_BODY = '[A-Z][A-Z0-9]{1,9}';

export const PROJECT_KEY_PATTERN = new RegExp(`^${PROJECT_KEY_BODY}$`);

const TICKET_KEY = new RegExp(String.raw`^${PROJECT_KEY_BODY}-[1-9]\d{0,9}$`, 'i');

export function deskKeyOf(input: string): string | null {
  const typed = input.trim();
  return TICKET_KEY.test(typed) ? typed.toUpperCase() : null;
}

export function canonicalKeyOf(key: string): string | null {
  const canonical = TICKET_KEY.test(key) ? deskKeyOf(key) : null;
  return canonical === key ? null : canonical;
}

export function canonicalProjectKeyOf(key: string): string | null {
  const upper = key.toUpperCase();
  return upper !== key && PROJECT_KEY_PATTERN.test(upper) ? upper : null;
}

export function newsPath(key: string): string {
  return `/tickets/${encodeURIComponent(key)}?at=new`;
}

export function answerPath(key: string, questionId: string): string {
  return `/tickets/${encodeURIComponent(key)}?answer=${encodeURIComponent(questionId)}`;
}
