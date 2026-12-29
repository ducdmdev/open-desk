import type { Context } from 'hono';
import type { z } from 'zod';

export type ParsedBody<T> = { ok: true; data: T } | { ok: false; response: Response };

export async function parseJsonBody<T>(c: Context, schema: z.ZodType<T>): Promise<ParsedBody<T>> {
  let raw: unknown;
  try {
    raw = await c.req.json();
  } catch {
    return { ok: false, response: c.json({ error: 'invalid_json' }, 400) };
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((issue) => ({ path: issue.path.map(String), code: issue.code }));
    return { ok: false, response: c.json({ error: 'invalid_request', issues }, 400) };
  }
  return { ok: true, data: parsed.data };
}
