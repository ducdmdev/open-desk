import type { FreeTextRule } from '@desk/utilities/free-text-gate.ts';

export type GateCase = readonly [name: string, text: string, rule: FreeTextRule];

export const ZERO_WIDTH_SPACE = '\u200b';
export const NO_BREAK_SPACE = '\u00a0';
export const SOFT_HYPHEN = '\u00ad';
export const NEXT_LINE = '\u0085';
export const LINE_SEPARATOR = '\u2028';

export const GATE_BYPASSES_F01: readonly GateCase[] = [
  ['a written date, day month year', 'Started on 12 April 1980', 'date'],
  ['a written date, month and ordinal day', 'Started April 12th', 'date'],
  ['a written date, ordinal day of a month', 'It began on the 12th of April', 'date'],
  ['a German written date', 'Geboren am 12. Dezember 1980', 'date'],
  ['a month with a year', 'Seen first in April 1980', 'date'],
  ['a lower-case written date', 'started on 3rd march 1980', 'date'],
  ['an abbreviated month', 'Started on 12 Apr 1980', 'date'],
  ['a numeric date split by a zero-width space', `Started on 12.04.${ZERO_WIDTH_SPACE}1980`, 'date'],
  ['a digit run split by a zero-width space', `Record 123${ZERO_WIDTH_SPACE}4567 fails`, 'digit_run'],
  ['a digit run split by a soft hyphen', `Record 123${SOFT_HYPHEN}4567 fails`, 'digit_run'],
  ['a digit run written in full-width digits', 'Record １２３４５６７ fails', 'digit_run'],
  ['digit groups separated by spaces', 'Record 123 456 789 fails', 'digit_run'],
  [
    'digit groups separated by no-break spaces',
    `Record 123${NO_BREAK_SPACE}456${NO_BREAK_SPACE}789 fails`,
    'digit_run',
  ],
  ['a phone number written in groups', 'Call 0171 123 45 67 for it', 'digit_run'],
  ['an e-mail address with a full-width at sign', 'Mail erika＠web.de please', 'email'],
  ['a mention split by a zero-width space', `Ping @${ZERO_WIDTH_SPACE}ducdosilen about it`, 'mention'],
  [
    'a trace id split into short pieces by zero-width spaces',
    `Trace ${['6bf92f35', '77b34da6', 'a3ce929d', '0e0e4738'].join(ZERO_WIDTH_SPACE)} fails`,
    'hex_id',
  ],
];

export const GATE_BYPASSES_R02: readonly GateCase[] = [
  ['digit groups split by line feeds', 'Record 123\n456\n789 fails', 'digit_run'],
  ['digit groups split by carriage return and line feed', 'Record 123\r\n456\r\n789 fails', 'digit_run'],
  ['digit groups split by a next-line character', `Record 123${NEXT_LINE}456${NEXT_LINE}789 fails`, 'digit_run'],
  ['digit groups split by a line separator', `Record 123${LINE_SEPARATOR}456${LINE_SEPARATOR}789 fails`, 'digit_run'],
  ['digit groups split by a blank line and a space', 'Record 12\n\n34 56 fails', 'digit_run'],
  ['a name in typographic double quotes', 'he said \u201Cmax mustermann was here\u201D again', 'quoted'],
  ['a name in typographic single quotes', 'he said \u2018max mustermann was here\u2019 again', 'quoted'],
  ['a name in German single low quotes', 'he said \u201Amax mustermann was here\u2018 again', 'quoted'],
  ['a name in German double low and high quotes', 'he said \u201Emax mustermann war hier\u201D again', 'quoted'],
  ['a name in closing double quotes on both sides', 'he said \u201Dmax mustermann was here\u201D again', 'quoted'],
  ['a name in single angle quotes', 'he said \u2039max mustermann was here\u203A again', 'quoted'],
  ['a written date with the day in words around it', 'It began on the 12th day of April', 'date'],
  ['a written date with the article', 'It began on April the 12th', 'date'],
  ['a Spanish written date', 'Nacido el 12 de abril de 1980', 'date'],
  ['a Spanish month and day', 'Nacido en abril 12', 'date'],
  ['a French written date', 'Né le 12 avril 1980', 'date'],
  ['a French first of the month', 'le 1er mars', 'date'],
  ['an ISO year and month', 'Seen first in 1980-04', 'date'],
];

export const GATE_ALLOWED_CORPUS: readonly (readonly [name: string, text: string])[] = [
  ['a pull request reference', 'Fixed by PR 1301 (retry in the realtime read path).'],
  ['two pull request references', 'Fixed in v1.130.0 and v1.129.1, see PR 1301 and 1302.'],
  ['a version with a three-digit part', 'It first shows in 1.130.10 and stays until 1.131.0.'],
  ['an error code and a bare month', 'The code AUTH-LOGIN_SESSION_EXPIRED returns after 3 retries in March.'],
  ['a lower-case may after a number', 'Up to 3 may fail while the cache warms.'],
  ['a capitalised May without a day or a year', 'The deploy in May stays green.'],
  ['a count next to month words', 'The 12 jobs run in March and April.'],
  ['a few short numbers', 'Retried 3 of 5 times, then 12 34 ms later it passed.'],
];

export const GATE_RESIDUAL_LIMITS: readonly (readonly [name: string, text: string])[] = [
  ['digit groups separated by commas', 'Fixed in PR 1301, 1302 and 123, 456, 789'],
  ['digit groups separated by pipes', 'Record | 123 | 456 | 789 | fails'],
  ['a day and month with no year', 'Started 12/04 on the cache'],
  ['digits grouped by dashes', 'Record 123-456-789 fails'],
  ['a year before the month', 'Seen first in 1980 April'],
  ['a lower-case name without a cue', 'reported by max mustermann'],
  ['a lower-case title before a name', 'dr schmidt saw it'],
  ['an e-mail address spelled out in words', 'max at example dot com'],
  ['a name written in CJK characters', 'reported by 山田太郎'],
  ['an external URL with a path and no query', 'See https://example.test/patients/some-name for it.'],
  ['an html tag, which the render escapes', 'The <b>export</b> button fails.'],
];
