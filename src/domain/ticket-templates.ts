import { type TicketSeverity, type TicketType, ticketTypeEnum } from '@desk/database/schemas/tickets.ts';

export const TEMPLATE_FIELDS = [
  'summary',
  'reproduction',
  'expectedResult',
  'acceptanceCriteria',
  'environments',
  'component',
  'severity',
] as const;

export type TemplateField = (typeof TEMPLATE_FIELDS)[number];

export type TemplateValues = {
  summary?: string | null | undefined;
  reproduction?: string | null | undefined;
  expectedResult?: string | null | undefined;
  acceptanceCriteria?: string | null | undefined;
  component?: string | null | undefined;
  environments?: readonly string[] | null | undefined;
  severity?: TicketSeverity | null | undefined;
};

export type SectionValue = string | readonly string[] | null;

export type SectionInput = 'text' | 'line' | 'list' | 'severity';

export type TemplateSection = {
  id: string;
  field: TemplateField;
  label: string;
  required: boolean;
  input: SectionInput;
  help: string;
  placeholder: string;
};

export type TicketTemplate = {
  type: TicketType;
  label: string;
  description: string;
  sections: readonly TemplateSection[];
};

const component: TemplateSection = {
  id: 'component',
  field: 'component',
  label: 'Component',
  required: false,
  input: 'line',
  help: 'The part of the product this is about.',
  placeholder: 'For example: billing, login, scheduler',
};

export const TICKET_TITLE = {
  help: 'Write 1 line, without names. Capitalise only the first word.',
} as const;

export function ticketTitleHelp(): string {
  return TICKET_TITLE.help;
}

export const TICKET_TEMPLATES = {
  bug: {
    type: 'bug',
    label: 'Bug',
    description: 'Something does not work as expected.',
    sections: [
      {
        id: 'current_situation',
        field: 'summary',
        label: 'Current situation',
        required: true,
        input: 'text',
        help: 'What happens now, in plain words.',
        placeholder: 'What do you see, and where?',
      },
      {
        id: 'steps_to_reproduce',
        field: 'reproduction',
        label: 'Steps to reproduce',
        required: true,
        input: 'text',
        help: 'Numbered steps to the problem. Use test data.',
        placeholder: '1. Open the page\n2. Press the button',
      },
      {
        id: 'expected_result',
        field: 'expectedResult',
        label: 'Expected result',
        required: true,
        input: 'text',
        help: 'What should happen instead.',
        placeholder: 'What did you expect to see?',
      },
      {
        id: 'environments',
        field: 'environments',
        label: 'Environments',
        required: false,
        input: 'list',
        help: 'Where it happens.',
        placeholder: 'dev, staging, production',
      },
      component,
      {
        id: 'severity',
        field: 'severity',
        label: 'Severity',
        required: false,
        input: 'severity',
        help: 'S1 is the most severe, S4 the least.',
        placeholder: 'S3',
      },
    ],
  },
  feature: {
    type: 'feature',
    label: 'Feature',
    description: 'Something new, or a change to the product.',
    sections: [
      {
        id: 'problem',
        field: 'summary',
        label: 'Problem or need',
        required: true,
        input: 'text',
        help: 'Who needs this and why.',
        placeholder: 'What is hard or missing today?',
      },
      {
        id: 'desired_outcome',
        field: 'expectedResult',
        label: 'Desired outcome',
        required: true,
        input: 'text',
        help: 'What the product should do then.',
        placeholder: 'What should be possible afterwards?',
      },
      {
        id: 'acceptance_criteria',
        field: 'acceptanceCriteria',
        label: 'Acceptance criteria',
        required: true,
        input: 'text',
        help: 'Checks that show it is done. 1 per line.',
        placeholder: '- The list can be exported\n- The export has all rows',
      },
      component,
    ],
  },
  task: {
    type: 'task',
    label: 'Task',
    description: 'Work that is no bug and no feature.',
    sections: [
      {
        id: 'what_to_do',
        field: 'summary',
        label: 'What to do',
        required: true,
        input: 'text',
        help: 'The work to be done.',
        placeholder: 'Describe the work.',
      },
      {
        id: 'definition_of_done',
        field: 'acceptanceCriteria',
        label: 'Definition of done',
        required: true,
        input: 'text',
        help: 'How to know it is done. 1 per line.',
        placeholder: '- The change is merged\n- The runbook is updated',
      },
      component,
    ],
  },
} as const satisfies Record<TicketType, TicketTemplate>;

export const TICKET_TEMPLATE_LIST: readonly TicketTemplate[] = ticketTypeEnum.enumValues.map(
  (type) => TICKET_TEMPLATES[type],
);

export function templateFor(type: TicketType): TicketTemplate {
  return TICKET_TEMPLATES[type];
}

export function sectionValue(values: TemplateValues, field: TemplateField): SectionValue {
  if (field === 'environments') {
    const items = (values.environments ?? []).map((item) => item.trim()).filter((item) => item !== '');
    return items.length === 0 ? null : items;
  }
  if (field === 'severity') return values.severity ?? null;
  const text = values[field]?.trim() ?? '';
  return text === '' ? null : text;
}

export function templateSection(type: TicketType, field: TemplateField): TemplateSection | null {
  return templateFor(type).sections.find((section) => section.field === field) ?? null;
}
