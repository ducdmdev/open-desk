export type SkimPath = readonly (string | number)[];

export type SkimValue =
  | { kind: 'object' }
  | { kind: 'array' }
  | { kind: 'null' }
  | { kind: 'boolean'; value: boolean }
  | { kind: 'number'; value: number }
  | { kind: 'string'; text: string; truncated: boolean };

export type Skim = {
  feed(chunk: Uint8Array): void;
  finish(): void;
  readonly failed: boolean;
};

type Mode = 'value' | 'first' | 'key' | 'firstKey' | 'colon' | 'after' | 'string' | 'literal' | 'done' | 'failed';

const MAX_DEPTH = 32;
const TEXT_CAP = 256;
const LITERAL_CAP = 40;
const OVERLONG_KEY = '\u0000';
const NUMBER = /^-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/;

const OBJECT: SkimValue = { kind: 'object' };
const ARRAY: SkimValue = { kind: 'array' };
const NULL: SkimValue = { kind: 'null' };
const TRUE: SkimValue = { kind: 'boolean', value: true };
const FALSE: SkimValue = { kind: 'boolean', value: false };

const SPACE = [0x20, 0x0a, 0x0d, 0x09];
const QUOTE = 0x22;
const BACKSLASH = 0x5c;
const COMMA = 0x2c;
const COLON = 0x3a;
const OPEN_OBJECT = 0x7b;
const CLOSE_OBJECT = 0x7d;
const OPEN_ARRAY = 0x5b;
const CLOSE_ARRAY = 0x5d;

function startsLiteral(byte: number): boolean {
  const digit = byte >= 0x30 && byte <= 0x39;
  return digit || byte === 0x2d || byte === 0x74 || byte === 0x66 || byte === 0x6e;
}

function endsLiteral(byte: number): boolean {
  return SPACE.includes(byte) || byte === COMMA || byte === CLOSE_OBJECT || byte === CLOSE_ARRAY;
}

function unescaped(raw: string): string {
  try {
    const parsed: unknown = JSON.parse(`"${raw}"`);
    return typeof parsed === 'string' ? parsed : raw;
  } catch {
    return raw;
  }
}

function literalValue(literal: string): SkimValue | null {
  switch (literal) {
    case 'true':
      return TRUE;
    case 'false':
      return FALSE;
    case 'null':
      return NULL;
    default:
      return NUMBER.test(literal) ? { kind: 'number', value: Number(literal) } : null;
  }
}

export function createSkim(onValue: (path: SkimPath, value: SkimValue, batch: boolean) => void): Skim {
  const objects: boolean[] = [];
  const path: (string | number)[] = [];
  const text = new Uint8Array(TEXT_CAP);
  const decoder = new TextDecoder();
  let mode: Mode = 'value';
  let batch = false;
  let kept = 0;
  let truncated = false;
  let escaped = false;
  let hasEscape = false;
  let asKey = false;
  let literal = '';

  const fail = (): void => {
    mode = 'failed';
  };

  const completed = (): void => {
    mode = objects.length === 0 ? 'done' : 'after';
  };

  const open = (object: boolean): void => {
    if (objects.length >= MAX_DEPTH) {
      fail();
      return;
    }
    if (objects.length === 0 && !object) batch = true;
    onValue(path, object ? OBJECT : ARRAY, batch);
    objects.push(object);
    path.push(object ? '' : 0);
    mode = object ? 'firstKey' : 'first';
  };

  const close = (object: boolean): void => {
    if (objects.pop() !== object) {
      fail();
      return;
    }
    path.pop();
    completed();
  };

  const startString = (key: boolean): void => {
    asKey = key;
    kept = 0;
    truncated = false;
    escaped = false;
    hasEscape = false;
    mode = 'string';
  };

  const endString = (): void => {
    const raw = decoder.decode(text.subarray(0, kept));
    const value = hasEscape && !truncated ? unescaped(raw) : raw;
    if (asKey) {
      path[path.length - 1] = truncated ? OVERLONG_KEY : value;
      mode = 'colon';
      return;
    }
    onValue(path, { kind: 'string', text: value, truncated }, batch);
    completed();
  };

  const endLiteral = (): void => {
    const value = literalValue(literal);
    if (value === null) {
      fail();
      return;
    }
    onValue(path, value, batch);
    completed();
  };

  const scanString = (chunk: Uint8Array, from: number): number => {
    let at = from;
    while (at < chunk.length) {
      const byte = chunk[at] ?? 0;
      at += 1;
      if (escaped) {
        escaped = false;
      } else if (byte === BACKSLASH) {
        escaped = true;
        hasEscape = true;
      } else if (byte === QUOTE) {
        endString();
        return at;
      }
      if (kept < TEXT_CAP) {
        text[kept] = byte;
        kept += 1;
      } else {
        truncated = true;
      }
    }
    return at;
  };

  const scanLiteral = (chunk: Uint8Array, from: number): number => {
    let at = from;
    while (at < chunk.length) {
      const byte = chunk[at] ?? 0;
      if (endsLiteral(byte)) {
        endLiteral();
        return at;
      }
      literal += String.fromCharCode(byte);
      at += 1;
      if (literal.length > LITERAL_CAP) {
        fail();
        return chunk.length;
      }
    }
    return at;
  };

  const begin = (byte: number): void => {
    if (byte === OPEN_OBJECT) open(true);
    else if (byte === OPEN_ARRAY) open(false);
    else if (byte === QUOTE) startString(false);
    else if (startsLiteral(byte)) {
      literal = String.fromCharCode(byte);
      mode = 'literal';
    } else fail();
  };

  const afterValue = (byte: number): void => {
    if (byte === COMMA) {
      if (objects[objects.length - 1] === true) {
        mode = 'key';
        return;
      }
      path[path.length - 1] = Number(path[path.length - 1]) + 1;
      mode = 'value';
      return;
    }
    if (byte === CLOSE_OBJECT) close(true);
    else if (byte === CLOSE_ARRAY) close(false);
    else fail();
  };

  const structural = (byte: number): void => {
    if (SPACE.includes(byte)) return;
    switch (mode) {
      case 'first':
        if (byte === CLOSE_ARRAY) {
          close(false);
          return;
        }
        begin(byte);
        return;
      case 'value':
        begin(byte);
        return;
      case 'firstKey':
        if (byte === CLOSE_OBJECT) {
          close(true);
          return;
        }
        if (byte === QUOTE) startString(true);
        else fail();
        return;
      case 'key':
        if (byte === QUOTE) startString(true);
        else fail();
        return;
      case 'colon':
        if (byte === COLON) mode = 'value';
        else fail();
        return;
      case 'after':
        afterValue(byte);
        return;
      default:
        fail();
    }
  };

  return {
    feed(chunk) {
      let at = 0;
      while (at < chunk.length && mode !== 'failed') {
        if (mode === 'string') {
          at = scanString(chunk, at);
        } else if (mode === 'literal') {
          at = scanLiteral(chunk, at);
        } else {
          structural(chunk[at] ?? 0);
          at += 1;
        }
      }
    },
    finish() {
      if (mode === 'literal') endLiteral();
    },
    get failed() {
      return mode === 'failed';
    },
  };
}
