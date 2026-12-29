import type { Mode, Neutrals } from '@web/theme/neutrals.ts';

export const MARK_VIEW = '0 0 26 26';

export const MARK_GROUND =
  'M7 2h12a5 5 0 0 1 5 5v9a5 5 0 0 1-5 5h-6.2L7.6 24.6c-.7.5-1.6 0-1.6-.8V21a4.6 4.6 0 0 1-4-4.8V7a5 5 0 0 1 5-5Z';

export const MARK_LINES = 'M7.5 9h11M7.5 14h6.5';

export function faviconSvg(neutrals: Record<Mode, Neutrals>): string {
  const { light, dark } = neutrals;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${MARK_VIEW}">
  <style>
    .ground { fill: ${light.deep}; }
    .line { fill: none; stroke: ${light['deep-paper']}; stroke-width: 2.6; stroke-linecap: round; }
    @media (prefers-color-scheme: dark) {
      .ground { fill: ${dark['deep-paper']}; }
      .line { stroke: ${dark['deep-ink']}; }
    }
  </style>
  <path class="ground" d="${MARK_GROUND}" />
  <path class="line" d="${MARK_LINES}" />
</svg>
`;
}
