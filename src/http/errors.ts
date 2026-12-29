import { z } from 'zod';

const CodedError = z.object({ code: z.string().nonempty() });

type ErrorAttributes = { 'exception.type': string; code?: string };

function errorCode(error: Error): string | null {
  const own = CodedError.safeParse(error);
  if (own.success) return own.data.code;
  const cause = CodedError.safeParse(error.cause);
  return cause.success ? cause.data.code : null;
}

export function errorAttributes(error: unknown): ErrorAttributes {
  if (!(error instanceof Error)) return { 'exception.type': 'non-error' };
  const code = errorCode(error);
  return { 'exception.type': error.name, ...(code === null ? {} : { code }) };
}
