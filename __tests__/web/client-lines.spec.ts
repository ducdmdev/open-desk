import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  CLIENTS,
  type ClientAccess,
  type ClientId,
  exportLine,
  type Limits,
  loginLine,
  mcpUrl,
  repositoryFile,
  shellWord,
  shownClientName,
  signInScript,
  signsInByBrowser,
  tokenScript,
} from '@web/client-lines.ts';
import { describe, expect, test } from 'vitest';
import { z } from 'zod';

const DESK = 'https://desk.example.com';
const TOKEN_PLACEHOLDER = 'dsk_...';
const TOKEN = `dsk_${'a'.repeat(43)}`;

const limits = (project: string | null = null, access: ClientAccess = 'work', everywhere = false): Limits => ({
  project,
  access,
  everywhere,
});

const EVERY_LIMIT: readonly Limits[] = [null, 'SHOP'].flatMap((project) =>
  (['work', 'all', 'read'] as const).flatMap((access) =>
    [false, true].map((everywhere) => limits(project, access, everywhere)),
  ),
);

const QUERY: Record<ClientAccess, string[]> = { work: [], all: ['toolsets=all'], read: ['read_only=true'] };

function addressOf({ project, access }: Limits): string {
  const query = [...(project === null ? [] : [`project=${project}`]), ...QUERY[access]].join('&');
  return query === '' ? `${DESK}/mcp` : `${DESK}/mcp?${query}`;
}

function shellArguments(command: string): string[] {
  const printed = execFileSync('sh', ['-c', `printf '%s\\0' ${command}`], {
    encoding: 'utf8',
    env: { PATH: process.env.PATH ?? '', DESK_MCP_TOKEN: TOKEN },
  });
  return printed.split('\0').slice(0, -1);
}

const commandsOf = (text: string): string[] => text.split('\n').filter((line) => /^(claude|codex) /.test(line));

function scripts(client: ClientId, origin: string, chosen: Limits): string[] {
  const signIn = signsInByBrowser(client) ? [signInScript(client, origin, chosen).text] : [];
  return [...signIn, tokenScript(client, origin, chosen, TOKEN).text];
}

describe('the lines for each client', () => {
  test.concurrent('names the 4 clients in the order they are offered', ({ expect }) => {
    expect(CLIENTS.map((client) => [client.name, client.browser])).toEqual([
      ['Claude Code', true],
      ['Codex', true],
      ['Claude Desktop', false],
      ['Another one', true],
    ]);
  });

  test.concurrent.each(EVERY_LIMIT)('carry one address for %o', (chosen) => {
    const address = addressOf(chosen);

    expect(mcpUrl(DESK, chosen)).toBe(address);
    for (const client of CLIENTS) {
      for (const text of scripts(client.id, DESK, chosen)) expect(text).toContain(address);
    }
    expect(repositoryFile(DESK, chosen)).toContain(address);
  });

  test.concurrent.each(EVERY_LIMIT)('are read by a shell as they are meant for %o', (chosen) => {
    const address = addressOf(chosen);
    const commands = CLIENTS.flatMap((client) => scripts(client.id, DESK, chosen).flatMap(commandsOf));

    expect(commands.length).toBeGreaterThan(0);
    for (const command of commands.filter((line) => !line.startsWith('claude mcp login'))) {
      const words = shellArguments(command);
      expect(words).toContain(address);
      expect(words.includes('--scope') && words.includes('user')).toBe(
        command.startsWith('claude') && chosen.everywhere,
      );
    }
  });

  test.concurrent('sign in through the browser, with no token and no header', ({ expect }) => {
    expect(signInScript('claude-code', DESK, limits())).toEqual({
      file: false,
      text: `claude mcp add --transport http desk ${DESK}/mcp\nclaude mcp login desk`,
    });
    expect(signInScript('claude-code', DESK, limits('SHOP', 'read', true)).text).toBe(
      `claude mcp add --transport http --scope user desk "${DESK}/mcp?project=SHOP&read_only=true"\nclaude mcp login desk`,
    );
    expect(signInScript('codex', DESK, limits('SHOP', 'all', true))).toEqual({
      file: false,
      text: `codex mcp add desk --url "${DESK}/mcp?project=SHOP&toolsets=all"`,
    });
    expect(signInScript('other', DESK, limits('SHOP'))).toEqual({ file: false, text: `${DESK}/mcp?project=SHOP` });
    for (const client of ['claude-code', 'codex', 'other'] as const) {
      expect(signInScript(client, `${DESK}//`, limits()).text).not.toMatch(/--header|--bearer|Authorization|dsk_/);
    }
  });

  test.concurrent('with a token keep it in a variable, except where only a file works', ({ expect }) => {
    expect(tokenScript('claude-code', DESK, limits(), TOKEN).text).toBe(
      `export DESK_MCP_TOKEN=${TOKEN}\nclaude mcp add --transport http desk ${DESK}/mcp --header "Authorization: Bearer \${DESK_MCP_TOKEN}"`,
    );
    expect(tokenScript('codex', DESK, limits(), TOKEN).text).toBe(
      `export DESK_MCP_TOKEN=${TOKEN}\ncodex mcp add desk --url ${DESK}/mcp --bearer-token-env-var DESK_MCP_TOKEN`,
    );
    expect(tokenScript('other', DESK, limits('SHOP'), TOKEN)).toEqual({
      file: false,
      text: `${DESK}/mcp?project=SHOP\nAuthorization: Bearer ${TOKEN}`,
    });
    expect(exportLine(TOKEN)).toBe(`export DESK_MCP_TOKEN=${TOKEN}`);
  });

  test.concurrent('give Claude Desktop a config that bridges through the pinned mcp-remote', ({ expect }) => {
    const script = tokenScript('claude-desktop', DESK, limits('SHOP', 'read'), TOKEN);

    expect(script.file).toBe(true);
    expect(JSON.parse(script.text)).toEqual({
      mcpServers: {
        desk: {
          command: 'npx',
          args: [
            '-y',
            'mcp-remote@0.15.2',
            `${DESK}/mcp?project=SHOP&read_only=true`,
            '--header',
            `Authorization:\${AUTH_HEADER}`,
          ],
          env: { AUTH_HEADER: `Bearer ${TOKEN}` },
        },
      },
    });
  });

  test.concurrent('give a repository a file without a secret', ({ expect }) => {
    const text = repositoryFile(DESK, limits('SHOP'));

    expect(JSON.parse(text)).toEqual({
      mcpServers: {
        desk: {
          type: 'http',
          url: `${DESK}/mcp?project=SHOP`,
          headers: { Authorization: `Bearer \${DESK_MCP_TOKEN}` },
        },
      },
    });
  });

  test.concurrent.each([
    'http://localhost:3600',
    'http://[::1]:3600',
    'https://desk.example.com/a desk',
    'https://desk.example.com/"quoted"',
    "https://desk.example.com/it's",
    'https://desk.example.com/$HOME',
    'https://desk.example.com/`id`',
    'https://desk.example.com/!now',
    'https://desk.example.com/a\\b',
  ])('keep the address %s one word in every command and value in every file', (origin) => {
    const chosen = limits('SHOP', 'read');
    const address = `${origin}/mcp?project=SHOP&read_only=true`;
    const commands = (['claude-code', 'codex'] as const).flatMap((client) =>
      scripts(client, origin, chosen).flatMap(commandsOf),
    );
    const desktop = tokenScript('claude-desktop', origin, chosen, TOKEN).text;

    for (const command of commands.filter((line) => !line.startsWith('claude mcp login'))) {
      expect(shellArguments(command)).toContain(address);
    }
    expect(JSON.parse(desktop).mcpServers.desk.args).toContain(address);
    expect(JSON.parse(repositoryFile(origin, chosen)).mcpServers.desk.url).toBe(address);
  });

  test.concurrent('leave a word without special characters bare', ({ expect }) => {
    expect(shellWord(`${DESK}/mcp`)).toBe(`${DESK}/mcp`);
    expect(shellWord(`${DESK}/mcp?toolsets=all`)).toBe(`"${DESK}/mcp?toolsets=all"`);
    expect(shellWord('a "b"')).toBe(`'a "b"'`);
  });

  test.concurrent('bring a client back with one line, when it can sign in by itself', ({ expect }) => {
    expect(loginLine('Claude Code')).toBe('claude mcp login desk');
    expect(loginLine('claude code (desk)')).toBe('claude mcp login desk');
    expect(loginLine('Codex')).toBe('codex mcp login desk');
    expect(loginLine('Claude Desktop')).toBeNull();
    expect(loginLine('Acme agents')).toBeNull();
  });
});

const DOCUMENT = fileURLToPath(new URL('../../docs/mcp.md', import.meta.url));
const ADOPT = fileURLToPath(new URL('../../docs/adopt.md', import.meta.url));

function examples(path: string): Map<string, string> {
  const found = readFileSync(path, 'utf8').matchAll(/<!-- example: ([a-z-]+) -->\n```[a-z]*\n([\s\S]*?)\n```/g);
  return new Map([...found].map(([, name = '', body = '']) => [name, body]));
}

const ServerFile = z.object({ mcpServers: z.record(z.string(), z.unknown()) });

describe('the guide to MCP', () => {
  const written = examples(DOCUMENT);
  const block = (name: string): string => {
    const body = written.get(name);
    if (body === undefined) throw new Error(`docs/mcp.md has no example ${name}`);
    return body;
  };
  const lines = (...parts: string[]) => parts.join('\n');

  test.concurrent('shows the lines the page gives, for every client', ({ expect }) => {
    expect(block('mcp-signin')).toBe(
      lines(signInScript('claude-code', DESK, limits()).text, signInScript('codex', DESK, limits()).text),
    );
    expect(block('mcp-everywhere')).toBe(signInScript('claude-code', DESK, limits(null, 'work', true)).text);
    expect(block('mcp-claude')).toBe(tokenScript('claude-code', DESK, limits(), TOKEN_PLACEHOLDER).text);
    expect(block('mcp-codex')).toBe(tokenScript('codex', DESK, limits(), TOKEN_PLACEHOLDER).text);
    expect(block('mcp-desktop')).toBe(tokenScript('claude-desktop', DESK, limits(), TOKEN_PLACEHOLDER).text);
    expect(block('mcp-other')).toBe(tokenScript('other', DESK, limits(), TOKEN_PLACEHOLDER).text);
    expect(block('mcp-json')).toBe(repositoryFile(DESK, limits()));
    expect(ServerFile.parse(JSON.parse(block('mcp-json'))).mcpServers).toHaveProperty('desk');
  });

  test.concurrent('shows the address as the page writes it', ({ expect }) => {
    expect(block('mcp-project')).toBe(mcpUrl(DESK, limits('SHOP')));
    const [all, , readOnly] = block('mcp-toolsets').split('\n');
    expect([all, readOnly]).toEqual([mcpUrl(DESK, limits(null, 'all')), mcpUrl(DESK, limits(null, 'read'))]);
  });

  test.concurrent('holds no example of a client that the page does not write', ({ expect }) => {
    const checked = new Set([
      'mcp-signin',
      'mcp-everywhere',
      'mcp-claude',
      'mcp-codex',
      'mcp-desktop',
      'mcp-other',
      'mcp-json',
      'mcp-project',
      'mcp-toolsets',
      'mcp-mint',
      'mcp-curl',
    ]);

    expect([...written.keys()].filter((name) => !checked.has(name))).toEqual([]);
  });

  test.concurrent('gives a repository the same file in the guide for teams', ({ expect }) => {
    expect(examples(ADOPT).get('adopt-mcp-json')).toBe(repositoryFile(DESK, limits('SHOP')));
  });
});

describe('the name of a client where the desk names it', () => {
  test.concurrent('leaves out a last " (desk)", the name of this server in the list of the client', ({ expect }) => {
    const given = ['Claude Code (desk)', 'Codex', 'Acme (desk) agents', 'Claude Code (work)', '(desk)', ' (desk)'];

    expect(given.map(shownClientName)).toEqual([
      'Claude Code',
      'Codex',
      'Acme (desk) agents',
      'Claude Code (work)',
      '(desk)',
      ' (desk)',
    ]);
  });
});
