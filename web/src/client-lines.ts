const MCP_SERVER_NAME = 'desk';
const TOKEN_ENV_VAR = 'DESK_MCP_TOKEN';

const MCP_REMOTE_PACKAGE = 'mcp-remote@0.15.2';
const PLAIN_WORD = /^[A-Za-z0-9_@%+=:,./~-]+$/;
const DOUBLE_QUOTE_UNSAFE = /["\\$`!]/;

export type ClientId = 'claude-code' | 'codex' | 'claude-desktop' | 'other';
export type BrowserClientId = Exclude<ClientId, 'claude-desktop'>;

type AiClient = { id: ClientId; name: string; browser: boolean };

export const CLIENTS: readonly AiClient[] = [
  { id: 'claude-code', name: 'Claude Code', browser: true },
  { id: 'codex', name: 'Codex', browser: true },
  { id: 'claude-desktop', name: 'Claude Desktop', browser: false },
  { id: 'other', name: 'Another one', browser: true },
];

export type ClientAccess = 'work' | 'all' | 'read';

export type Limits = { project: string | null; access: ClientAccess; everywhere: boolean };

export type Script = { text: string; file: boolean };

const ACCESS_PARAMETERS: Record<ClientAccess, readonly string[]> = {
  work: [],
  all: ['toolsets=all'],
  read: ['read_only=true'],
};

export function signsInByBrowser(client: ClientId): client is BrowserClientId {
  return client !== 'claude-desktop';
}

export function mcpUrl(origin: string, { project, access }: Pick<Limits, 'project' | 'access'>): string {
  const address = `${origin.replace(/\/+$/, '')}/mcp`;
  const query = [...(project === null ? [] : [`project=${project}`]), ...ACCESS_PARAMETERS[access]].join('&');
  return query === '' ? address : `${address}?${query}`;
}

export function shellWord(text: string): string {
  if (PLAIN_WORD.test(text)) return text;
  if (!DOUBLE_QUOTE_UNSAFE.test(text)) return `"${text}"`;
  return `'${text.replaceAll("'", `'\\''`)}'`;
}

export function exportLine(token: string): string {
  return `export ${TOKEN_ENV_VAR}=${token}`;
}

const lines = (...parts: string[]): Script => ({ file: false, text: parts.join('\n') });

function addToClaude(url: string, { everywhere }: Limits): string {
  const scope = everywhere ? '--scope user ' : '';
  return `claude mcp add --transport http ${scope}${MCP_SERVER_NAME} ${shellWord(url)}`;
}

const addToCodex = (url: string): string => `codex mcp add ${MCP_SERVER_NAME} --url ${shellWord(url)}`;

function serverFile(entry: readonly string[]): Script {
  const text = ['{', '  "mcpServers": {', `    "${MCP_SERVER_NAME}": {`, ...entry, '    }', '  }', '}'].join('\n');
  return { file: true, text };
}

export function signInScript(client: BrowserClientId, origin: string, limits: Limits): Script {
  const url = mcpUrl(origin, limits);
  switch (client) {
    case 'claude-code':
      return lines(addToClaude(url, limits), `claude mcp login ${MCP_SERVER_NAME}`);
    case 'codex':
      return lines(addToCodex(url));
    case 'other':
      return lines(url);
    default:
      return client satisfies never;
  }
}

export function tokenScript(client: ClientId, origin: string, limits: Limits, token: string): Script {
  const url = mcpUrl(origin, limits);
  switch (client) {
    case 'claude-code':
      return lines(
        exportLine(token),
        `${addToClaude(url, limits)} --header "Authorization: Bearer \${${TOKEN_ENV_VAR}}"`,
      );
    case 'codex':
      return lines(exportLine(token), `${addToCodex(url)} --bearer-token-env-var ${TOKEN_ENV_VAR}`);
    case 'claude-desktop':
      return serverFile([
        '      "command": "npx",',
        '      "args": [',
        `        "-y", "${MCP_REMOTE_PACKAGE}", ${JSON.stringify(url)},`,
        `        "--header", "Authorization:\${AUTH_HEADER}"`,
        '      ],',
        `      "env": { "AUTH_HEADER": ${JSON.stringify(`Bearer ${token}`)} }`,
      ]);
    case 'other':
      return lines(url, `Authorization: Bearer ${token}`);
    default:
      return client satisfies never;
  }
}

export function repositoryFile(origin: string, limits: Limits): string {
  return serverFile([
    '      "type": "http",',
    `      "url": ${JSON.stringify(mcpUrl(origin, limits))},`,
    `      "headers": { "Authorization": "Bearer \${${TOKEN_ENV_VAR}}" }`,
  ]).text;
}

const OWN_SERVER_SUFFIX = ` (${MCP_SERVER_NAME})`;

export function shownClientName(name: string): string {
  if (!name.endsWith(OWN_SERVER_SUFFIX)) return name;
  const shown = name.slice(0, -OWN_SERVER_SUFFIX.length);
  return shown === '' ? name : shown;
}

export function clientOfName(name: string): ClientId {
  if (/^claude code/i.test(name)) return 'claude-code';
  if (/^codex/i.test(name)) return 'codex';
  return 'other';
}

export function loginLine(name: string): string | null {
  switch (clientOfName(name)) {
    case 'claude-code':
      return `claude mcp login ${MCP_SERVER_NAME}`;
    case 'codex':
      return `codex mcp login ${MCP_SERVER_NAME}`;
    default:
      return null;
  }
}
