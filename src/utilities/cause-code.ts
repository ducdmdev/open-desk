const DRIVER_CODE = /^\w{1,40}$/;
const MAX_CAUSE_DEPTH = 4;

export function causeCode(error: unknown): string | null {
  let current: unknown = error;
  for (let depth = 0; depth < MAX_CAUSE_DEPTH && current instanceof Error; depth += 1) {
    if ('code' in current && typeof current.code === 'string' && DRIVER_CODE.test(current.code)) return current.code;
    current = current.cause;
  }
  return null;
}
