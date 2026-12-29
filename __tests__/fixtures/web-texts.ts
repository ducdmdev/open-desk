import { readdirSync, readFileSync } from 'node:fs';
import { parseAst, transformWithEsbuild } from 'vite';

export type Written = { file: string; text: string };

const ROOT = new URL('../../web/src/', import.meta.url);

const CLASS_CALLS = new Set(['cn', 'cva', 'clsx', 'twMerge']);

const COMPARISONS = new Set(['===', '!==', '==', '!=', 'in', 'instanceof']);

const UNREAD_PROPS = new Set([
  'accept',
  'as',
  'autoComplete',
  'className',
  'd',
  'fill',
  'form',
  'href',
  'htmlFor',
  'id',
  'inputMode',
  'key',
  'method',
  'pattern',
  'referrerPolicy',
  'rel',
  'role',
  'sandbox',
  'side',
  'size',
  'src',
  'stroke',
  'strokeLinecap',
  'strokeLinejoin',
  'style',
  'target',
  'to',
  'tone',
  'type',
  'variant',
  'viewBox',
  'xmlns',
  'align',
]);

const INLINE_TAGS = new Set(['a', 'b', 'code', 'em', 'q', 'span', 'strong', 'time', 'Button', 'Link', 'Scope', 'Word']);

type Node = Readonly<Record<string, unknown>> & { type: string };

function isNode(value: unknown): value is Node {
  return typeof value === 'object' && value !== null && 'type' in value && typeof value.type === 'string';
}

function nameIn(node: unknown): string | null {
  if (!isNode(node)) return null;
  const name = node.type === 'Literal' ? node.value : node.name;
  return typeof name === 'string' ? name : null;
}

function templateText(node: Node): string {
  const quasis = Array.isArray(node.quasis) ? node.quasis : [];
  return quasis
    .map((quasi) => {
      const value: unknown = isNode(quasi) ? quasi.value : null;
      const cooked = typeof value === 'object' && value !== null && 'cooked' in value ? value.cooked : null;
      return typeof cooked === 'string' ? cooked : '';
    })
    .join('{}');
}

function isElement(node: unknown): boolean {
  if (!isNode(node) || node.type !== 'CallExpression') return false;
  return /^(jsx|jsxs)$/.test(nameIn(node.callee) ?? '');
}

function argumentsOf(node: Node): unknown[] {
  return Array.isArray(node.arguments) ? node.arguments : [];
}

function tagOf(element: Node): string {
  const [tag] = argumentsOf(element);
  if (!isNode(tag)) return '';
  return nameIn(tag.type === 'MemberExpression' ? tag.property : tag) ?? '';
}

function childrenOf(element: Node): unknown {
  const [, props] = argumentsOf(element);
  const properties = isNode(props) && Array.isArray(props.properties) ? props.properties : [];
  const found = properties.find((property) => isNode(property) && nameIn(property.key) === 'children');
  return isNode(found) ? found.value : null;
}

function sentenceOf(node: unknown): string {
  if (!isNode(node)) return '';
  if (node.type === 'Literal') return typeof node.value === 'string' ? node.value : '{}';
  if (node.type === 'TemplateLiteral') return templateText(node);
  if (node.type === 'ArrayExpression')
    return (Array.isArray(node.elements) ? node.elements : []).map(sentenceOf).join('');
  if (!isElement(node)) return '{}';
  return INLINE_TAGS.has(tagOf(node)) ? sentenceOf(childrenOf(node)) || '{}' : '\n';
}

function joinedChildren(element: Node): string[] {
  const children = childrenOf(element);
  if (!isNode(children) || children.type !== 'ArrayExpression') return [];
  return sentenceOf(children)
    .split('\n')
    .map((part) => part.trim());
}

function walkCall(node: Node, out: string[]): void {
  const callee = nameIn(node.callee);
  if (callee !== null && CLASS_CALLS.has(callee)) return;
  if (isElement(node)) {
    out.push(...joinedChildren(node));
    walk(argumentsOf(node)[1], out);
    return;
  }
  walk(node.callee, out);
  walk(node.arguments, out);
}

function walkProperty(node: Node, out: string[]): void {
  const name = nameIn(node.key) ?? '';
  if (UNREAD_PROPS.has(name) || name.startsWith('data-')) return;
  walk(node.value, out);
}

function walk(node: unknown, out: string[]): void {
  if (Array.isArray(node)) {
    for (const item of node) walk(item, out);
    return;
  }
  if (!isNode(node)) return;
  switch (node.type) {
    case 'ImportDeclaration':
    case 'ExportAllDeclaration':
    case 'ImportExpression':
      return;
    case 'Literal':
      if (typeof node.value === 'string') out.push(node.value);
      return;
    case 'TemplateLiteral':
      out.push(templateText(node));
      walk(node.expressions, out);
      return;
    case 'ExportNamedDeclaration':
      walk(node.declaration, out);
      return;
    case 'Property':
      walkProperty(node, out);
      return;
    case 'CallExpression':
      walkCall(node, out);
      return;
    case 'SwitchCase':
      walk(node.consequent, out);
      return;
    case 'BinaryExpression':
      if (typeof node.operator === 'string' && COMPARISONS.has(node.operator)) return;
      walk([node.left, node.right], out);
      return;
    default:
      for (const value of Object.values(node)) if (typeof value === 'object') walk(value, out);
  }
}

export async function textsOfSource(source: string, file: string): Promise<string[]> {
  const loader = file.endsWith('.tsx') ? 'tsx' : 'ts';
  const { code } = await transformWithEsbuild(source, file, { loader, jsx: 'automatic', charset: 'utf8' });
  const out: string[] = [];
  walk(parseAst(code), out);
  return out.filter((text) => /\p{L}{2}/u.test(text));
}

export async function webTexts(): Promise<Written[]> {
  const files = readdirSync(ROOT, { recursive: true, encoding: 'utf8' })
    .filter((file) => /\.tsx?$/.test(file) && !file.endsWith('.d.ts'))
    .sort();
  const read = await Promise.all(
    files.map(async (file) => {
      const texts = await textsOfSource(readFileSync(new URL(file, ROOT), 'utf8'), file);
      return texts.map((text) => ({ file, text }));
    }),
  );
  return read.flat();
}
