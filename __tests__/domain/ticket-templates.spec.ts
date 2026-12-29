import { ticketTypeEnum } from '@desk/database/schemas/tickets.ts';
import {
  sectionValue,
  TEMPLATE_FIELDS,
  TICKET_TEMPLATE_LIST,
  TICKET_TITLE,
  templateFor,
  templateSection,
} from '@desk/domain/ticket-templates.ts';
import { brokenVoice } from '@tests/fixtures/voice-rules.ts';
import { describe, expect, test } from 'vitest';

function requiredFields(type: 'bug' | 'feature' | 'task'): string[] {
  return templateFor(type)
    .sections.filter((section) => section.required)
    .map((section) => section.field);
}

describe('ticket templates', () => {
  test.concurrent('there is one template per ticket type, in the order of the database enum', () => {
    expect(TICKET_TEMPLATE_LIST.map((template) => template.type)).toEqual([...ticketTypeEnum.enumValues]);
  });

  test.concurrent('each type requires the sections the plan names and no other', () => {
    expect(requiredFields('bug')).toEqual(['summary', 'reproduction', 'expectedResult']);
    expect(requiredFields('feature')).toEqual(['summary', 'expectedResult', 'acceptanceCriteria']);
    expect(requiredFields('task')).toEqual(['summary', 'acceptanceCriteria']);
  });

  test.concurrent(
    'inside one template a section id and a ticket field each appear once, and every field is a known one',
    () => {
      for (const template of TICKET_TEMPLATE_LIST) {
        const ids = template.sections.map((section) => section.id);
        const fields = template.sections.map((section) => section.field);
        expect(new Set(ids).size).toBe(ids.length);
        expect(new Set(fields).size).toBe(fields.length);
        for (const field of fields) expect(TEMPLATE_FIELDS).toContain(field);
      }
    },
  );

  test.concurrent('the title help tells a person to write 1 line in lower case with no names', () => {
    expect(TICKET_TITLE.help).toBe('Write 1 line, without names. Capitalise only the first word.');
  });

  test.concurrent('every description and help keeps the voice of the desk', () => {
    const said = TICKET_TEMPLATE_LIST.flatMap((template) => [
      template.description,
      ...template.sections.flatMap((section) => [section.help]),
    ]);

    expect([TICKET_TITLE.help, ...said].flatMap(brokenVoice)).toEqual([]);
  });

  test.concurrent(
    'templateSection finds a section of the type and answers null for a field the type does not have',
    () => {
      expect(templateSection('bug', 'reproduction')?.id).toBe('steps_to_reproduce');
      expect(templateSection('task', 'reproduction')).toBeNull();
      expect(templateSection('feature', 'severity')).toBeNull();
    },
  );

  test.concurrent('sectionValue trims text, reads a blank as absent and drops blank environments', () => {
    expect(sectionValue({ summary: '  Something fails  ' }, 'summary')).toBe('Something fails');
    expect(sectionValue({ summary: '   ' }, 'summary')).toBeNull();
    expect(sectionValue({}, 'reproduction')).toBeNull();
    expect(sectionValue({ environments: [' dev ', '', 'staging'] }, 'environments')).toEqual(['dev', 'staging']);
    expect(sectionValue({ environments: ['  '] }, 'environments')).toBeNull();
    expect(sectionValue({ severity: 'S2' }, 'severity')).toBe('S2');
    expect(sectionValue({ severity: null }, 'severity')).toBeNull();
  });
});
