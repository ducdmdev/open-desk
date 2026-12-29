import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, test } from 'vitest';

const ROOT = new URL('../../web/src/', import.meta.url);
const WRAPPER = 'components/blanks.tsx';
const FORM = /<(form|Blanks)\b[\s\S]*?<\/\1>/g;
const IMPORTED = /import \{([^}]*)\} from '@web\/(components\/[^']+)';/g;
const SUBMIT = /type="submit"/g;

const files = readdirSync(ROOT, { recursive: true, encoding: 'utf8' }).filter((file) => file.endsWith('.tsx'));
const sourceOf = (file: string) => readFileSync(new URL(file, ROOT), 'utf8');
const submitsOf = (text: string) => text.match(SUBMIT)?.length ?? 0;

function submitsIn(source: string, form: string): number {
  const used = [...source.matchAll(IMPORTED)].filter(([, names = '']) =>
    names.split(',').some((name) => new RegExp(`<${name.trim()}\\b`).test(form)),
  );
  return submitsOf(form) + used.reduce((sum, [, , path = '']) => sum + submitsOf(sourceOf(path)), 0);
}

describe('the forms of the web', () => {
  test('each name their one submit, so no other button and no missing one sends them', () => {
    const forms = files
      .filter((file) => file !== WRAPPER)
      .flatMap((file) => {
        const source = sourceOf(file);
        return [...source.matchAll(FORM)].map(([form]) => ({ file, submits: submitsIn(source, form) }));
      });

    expect(forms.length).toBeGreaterThan(20);
    expect(forms.filter((form) => form.submits !== 1)).toEqual([]);
  });
});
