function decodes(part: string): boolean {
  try {
    decodeURIComponent(part);
    return true;
  } catch {
    return false;
  }
}

export function decoded(part: string): string {
  return decodes(part) ? decodeURIComponent(part) : part;
}

export function readableAddress(pathname: string): boolean {
  return pathname.split('/').every(decodes);
}
