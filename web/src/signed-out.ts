export const SIGNED_OUT = 'You are signed out.';

export function saysSignedOut(text: string | null): boolean {
  return text?.includes(SIGNED_OUT) === true;
}

export function stillTrue(text: string | null): string | null {
  return saysSignedOut(text) ? null : text;
}
