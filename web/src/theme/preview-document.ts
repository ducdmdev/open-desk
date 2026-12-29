import { deriveAccent } from '@web/theme/accent.ts';
import type { ColorScheme } from '@web/theme/choice.ts';
import { deriveNeutrals, type NeutralName } from '@web/theme/neutrals.ts';

export function markdownStyle(scheme: ColorScheme, accent: string): string {
  const derived = deriveAccent(accent);
  const neutrals = deriveNeutrals(accent);
  const pair = (name: NeutralName) => `light-dark(${neutrals.light[name]},${neutrals.dark[name]})`;
  const link = `light-dark(${derived.light.colors.ink},${derived.dark.colors.ink})`;
  return [
    `:root{color-scheme:${scheme}}`,
    `html{background:${pair('surface-raised')}}`,
    `body{font:15px/1.55 system-ui,-apple-system,"Segoe UI",sans-serif;color:${pair('ink')};margin:12px 16px;overflow-wrap:anywhere}`,
    'h1,h2,h3,h4{line-height:1.25;margin:1.2em 0 .5em}',
    `a{color:${link}}`,
    `pre{background:${pair('surface-sunken')};padding:12px 14px;border-radius:10px;overflow:auto}`,
    `code{font:13px/1.5 ui-monospace,SFMono-Regular,Menlo,monospace;background:${pair('surface-sunken')};padding:1px 4px;border-radius:6px}`,
    'pre code{padding:0;background:none}',
    'table{border-collapse:collapse}',
    `th,td{border:1px solid ${pair('line')};padding:4px 8px;text-align:left}`,
    `blockquote{margin:0;padding-left:12px;border-left:1px solid ${pair('line')};color:${pair('ink-quiet')}}`,
    'img{max-width:100%}',
  ].join('');
}
