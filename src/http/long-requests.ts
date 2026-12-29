export const LONG_REQUEST_SECONDS = 255;

const LONG_REQUESTS: readonly (readonly [method: string, path: RegExp])[] = [
  ['POST', /^\/mcp$/],
  ['POST', /^\/api\/projects$/],
  ['PATCH', /^\/api\/projects\/[^/]+$/],
  ['POST', /^\/api\/projects\/[^/]+\/move-matching$/],
  ['POST', /^\/api\/projects\/[^/]+\/environments\/[^/]+\/read-now$/],
  ['POST', /^\/api\/tickets\/archive$/],
  ['PUT', /^\/api\/release-tracking\/rules$/],
  ['PUT', /^\/api\/workflow$/],
  ['PUT', /^\/api\/workflow\/statuses$/],
  ['DELETE', /^\/api\/workflow\/statuses\/[^/]+$/],
  ['PUT', /^\/api\/projects\/[^/]+\/environments$/],
];

export function runsLong(request: Request): boolean {
  const { pathname } = new URL(request.url);
  return LONG_REQUESTS.some(([method, path]) => request.method === method && path.test(pathname));
}
