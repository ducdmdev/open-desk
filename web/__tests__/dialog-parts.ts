export const BROKEN = 'That stopped working. The page is still here.';

export function breakCall(owner: object, name: string, when: (first: unknown) => boolean = () => true): () => void {
  const before = Object.getOwnPropertyDescriptor(owner, name);
  const real: unknown = Reflect.get(owner, name);
  Object.defineProperty(owner, name, {
    configurable: true,
    value: (...args: unknown[]) => {
      if (when(args[0])) throw new Error('broken for a test');
      return typeof real === 'function' ? Reflect.apply(real, owner, args) : undefined;
    },
  });
  return () => {
    if (before === undefined) Reflect.deleteProperty(owner, name);
    else Object.defineProperty(owner, name, before);
  };
}
