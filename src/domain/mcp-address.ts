import { TYPED_PROJECT_KEY_PATTERN } from '@desk/domain/ticket-key.ts';

export const TOOLSETS = [
  'core',
  'errors',
  'attachments',
  'workflow',
  'triage',
  'releases',
  'telemetry',
  'admin',
] as const;

export type Toolset = (typeof TOOLSETS)[number];

export const DEFAULT_TOOLSETS: readonly Toolset[] = ['core', 'errors', 'attachments'];

export type McpAddress = { project: string | null; toolsets: readonly Toolset[]; readOnly: boolean };

export type McpAddressResult = { status: 'ok'; address: McpAddress } | { status: 'refused'; message: string };

const EVERY_TOOLSET = 'all';
const PARAMETERS = ['project', 'toolsets', 'read_only'];
const PROJECT_FORM = '?project=<key>';
const TOOLSETS_FORM = `toolsets takes ${EVERY_TOOLSET} alone, or names from ${TOOLSETS.join(', ')}, each once and separated by commas`;
const READ_ONLY_FORM = 'read_only takes true or false';

const refused = (message: string): McpAddressResult => ({ status: 'refused', message });

function chosenToolsets(value: string | null): readonly Toolset[] | null {
  if (value === null) return DEFAULT_TOOLSETS;
  if (value === EVERY_TOOLSET) return TOOLSETS;
  const names = value.split(',');
  const known = TOOLSETS.filter((toolset) => names.includes(toolset));
  return known.length === names.length ? known : null;
}

export function parseMcpAddress(search: string): McpAddressResult {
  const parameters = new URLSearchParams(search);
  if ([...parameters.keys()].some((name) => !PARAMETERS.includes(name))) {
    return refused(
      `Unknown parameter in the address; the MCP address takes only project=<key>, toolsets=<sets> and read_only=true or false.`,
    );
  }
  if (parameters.getAll('project').length > 1) {
    return refused(`The address names more than one project; name one: ${PROJECT_FORM}.`);
  }
  if (parameters.getAll('toolsets').length > 1) {
    return refused(`The address sends toolsets twice; send it once: ${TOOLSETS_FORM}.`);
  }
  if (parameters.getAll('read_only').length > 1) {
    return refused(`The address sends read_only twice; send it once: ${READ_ONLY_FORM}.`);
  }
  const project = parameters.get('project');
  if (project === '') return refused(`The address names no project: ${PROJECT_FORM}.`);
  const toolsets = chosenToolsets(parameters.get('toolsets'));
  if (toolsets === null) return refused(`Unknown or repeated tool set in the address; ${TOOLSETS_FORM}.`);
  const readOnly = parameters.get('read_only');
  if (readOnly !== null && readOnly !== 'true' && readOnly !== 'false') {
    return refused(`Unknown value of read_only in the address; ${READ_ONLY_FORM}.`);
  }
  return { status: 'ok', address: { project, toolsets, readOnly: readOnly === 'true' } };
}

export function mcpQuery(search: string): string {
  const parsed = parseMcpAddress(search);
  if (parsed.status === 'refused') return '';
  const { project } = parsed.address;
  return project === null || TYPED_PROJECT_KEY_PATTERN.test(project) ? search : '';
}
