export type NamedEnvironment = { key: string; name: string; tags?: readonly string[] | null | undefined };

export function environmentName(environments: readonly NamedEnvironment[] | null | undefined, value: string): string {
  const wanted = value.toLowerCase();
  const same = (text: string) => text.toLowerCase() === wanted;
  const found =
    environments?.find((environment) => same(environment.key)) ??
    environments?.find((environment) => environment.tags?.some(same) === true || same(environment.name));
  return found?.name ?? value;
}
