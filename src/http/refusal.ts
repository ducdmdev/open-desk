import { FREE_TEXT_HINTS, type FreeTextRule } from '@desk/utilities/free-text-gate.ts';
import type { Context } from 'hono';

export function refusedText(c: Context, failures: readonly { field: string; rule: FreeTextRule }[]): Response {
  const fields = failures.map((failure) => ({ ...failure, hint: FREE_TEXT_HINTS[failure.rule] }));
  return c.json({ error: 'text_refused', fields }, 422);
}
