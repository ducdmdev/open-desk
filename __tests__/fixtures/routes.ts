type RouteSource = { routes: readonly { method: string; path: string }[] };

export function liveRoutes(app: RouteSource): string[] {
  const concrete = new Set(app.routes.filter((route) => route.method !== 'ALL').map((route) => route.path));
  const keys = new Set<string>();
  for (const route of app.routes) {
    const isRoute = route.method === 'ALL' ? !route.path.includes('*') && !concrete.has(route.path) : true;
    if (isRoute) keys.add(`${route.method} ${route.path}`);
  }
  return [...keys].sort();
}
