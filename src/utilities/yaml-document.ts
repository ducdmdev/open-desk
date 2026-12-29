import { Document, isMap, isNode, isScalar, isSeq, LineCounter, parseAllDocuments, visit } from 'yaml';

export type DocumentPath = readonly (string | number)[];

export type YamlProblem = { line: number | null; message: string };

export type YamlDocument = { value: unknown; lineOf(path: DocumentPath): number | null };

export type ReadYamlResult = { status: 'ok'; parsed: YamlDocument } | { status: 'invalid'; problems: YamlProblem[] };

const MAX_ALIASES = 50;
const YAML_VERSION = '1.2';

const MESSAGES = new Map<string, string>([
  ['DUPLICATE_KEY', 'the same key appears twice in one block; keep one of them'],
  ['TAB_AS_INDENT', 'a tab is used to indent; YAML indents with spaces'],
  ['BAD_INDENT', 'the indentation does not fit here, or a bracket or quote above is not closed'],
  ['BLOCK_AS_IMPLICIT_KEY', 'a value that holds ": " must be in quotes, or the line below is indented too far'],
  ['MULTILINE_IMPLICIT_KEY', 'a colon is missing here, or the indentation does not fit'],
  ['MISSING_CHAR', 'something is missing here: a closing quote or bracket, a comma or a colon'],
  ['BAD_SCALAR_START', 'a value cannot start with this character; put it in quotes'],
  ['TAG_RESOLVE_FAILED', 'a value that starts with ! must be in quotes'],
  ['BAD_DQ_ESCAPE', 'a \\ starts an escape inside double quotes; write the value in single quotes'],
]);

const NOT_YAML = 'this is not valid YAML; check the quotes, colons and indentation here';
const UNQUOTED_STAR = /(?::|^\s*-)\s+\*/;
const STAR_NEEDS_QUOTES =
  'a value that starts with * is read as a reference (&name / *name); put it in quotes, like "*timeout*"';

function syntaxProblems(text: string, found: readonly { line: number; code: string }[]): YamlProblem[] {
  const written = text.split('\n');
  const byLine = new Map<number, string>();
  for (const { line, code } of found) {
    if (byLine.has(line)) continue;
    const star = UNQUOTED_STAR.test(written[line - 1] ?? '');
    byLine.set(line, star ? STAR_NEEDS_QUOTES : (MESSAGES.get(code) ?? NOT_YAML));
  }
  return [...byLine].map(([line, message]) => ({ line, message }));
}

function missingAnchors(parsed: Document.Parsed, lines: LineCounter): YamlProblem[] {
  const problems: YamlProblem[] = [];
  visit(parsed, {
    Alias: (_, alias) => {
      if (alias.resolve(parsed) !== undefined) return;
      const offset = offsetOf(alias);
      problems.push({ line: offset === null ? null : lines.linePos(offset).line, message: STAR_NEEDS_QUOTES });
    },
  });
  return problems;
}

function refused(message: string, line: number | null = null): ReadYamlResult {
  return { status: 'invalid', problems: [{ line, message }] };
}

function childOf(node: unknown, part: string | number): { node: unknown; at: unknown } | null {
  if (isMap(node)) {
    const pair = node.items.find((item) => isScalar(item.key) && String(item.key.value) === String(part));
    return pair === undefined ? null : { node: pair.value, at: pair.key };
  }
  if (isSeq(node) && typeof part === 'number') {
    const item = node.items[part];
    return item === undefined ? null : { node: item, at: item };
  }
  return null;
}

function offsetOf(node: unknown): number | null {
  return isNode(node) ? (node.range?.[0] ?? null) : null;
}

export type YamlComment = { path: DocumentPath; text: string };

function commented(text: string): string {
  return text
    .split('\n')
    .map((line) => ` ${line}`)
    .join('\n');
}

export function writeYaml(value: unknown, header: string, comments: readonly YamlComment[]): string {
  const written = new Document(value, { version: YAML_VERSION, schema: 'core', aliasDuplicateObjects: false });
  for (const comment of comments) {
    let node: unknown = written.contents;
    let target: unknown = null;
    for (const part of comment.path) {
      const child = childOf(node, part);
      if (child === null) {
        target = null;
        break;
      }
      target = child.at;
      node = child.node;
    }
    if (isNode(target)) target.commentBefore = commented(comment.text);
  }
  written.commentBefore = commented(header);
  return written.toString({ lineWidth: 0 });
}

export function readYaml(text: string, maxBytes: number): ReadYamlResult {
  const bytes = new TextEncoder().encode(text).length;
  if (bytes > maxBytes) return refused(`the file has ${bytes} bytes; at most ${maxBytes} are read`);
  const lines = new LineCounter();
  try {
    const parsed = parseAllDocuments(text, {
      lineCounter: lines,
      prettyErrors: false,
      uniqueKeys: true,
      version: YAML_VERSION,
      schema: 'core',
      merge: false,
    });
    const all = Array.isArray(parsed) ? parsed : [];
    const [first] = all;
    if (first === undefined) return refused('the file is empty');
    if (all.length > 1) return refused('the file holds several documents (---); one file is one project');
    const found = [...first.errors, ...first.warnings].map((error) => ({
      line: lines.linePos(error.pos[0]).line,
      code: error.code,
    }));
    if (found.length > 0) return { status: 'invalid', problems: syntaxProblems(text, found) };
    if (first.directives.yaml.version !== YAML_VERSION) return refused('only YAML 1.2 is read', 1);
    const unresolved = missingAnchors(first, lines);
    if (unresolved.length > 0) return { status: 'invalid', problems: unresolved };
    const value: unknown = first.toJS({ maxAliasCount: MAX_ALIASES });
    const lineOf = (path: DocumentPath): number | null => {
      let node: unknown = first.contents;
      let offset = offsetOf(node);
      for (const part of path) {
        const child = childOf(node, part);
        if (child === null) break;
        offset = offsetOf(child.at) ?? offset;
        node = child.node;
      }
      return offset === null ? null : lines.linePos(offset).line;
    };
    return { status: 'ok', parsed: { value, lineOf } };
  } catch (error) {
    if (error instanceof ReferenceError) return refused('the file repeats anchors (&name / *name) too often to read');
    if (error instanceof RangeError) return refused('the file is nested too deeply to read');
    throw error;
  }
}
