export type RedactedFrame = { file: string; line: number | null; function: string | null; foreign?: true };

const MAX_OWN_FRAMES = 5;
const MAX_FOREIGN_FRAMES = 3;
const MAX_FRAME_FILE = 300;

type RawFrame = {
  location: string;
  line: number | null;
  column: number | null;
  function: string | null;
  dependency: boolean;
};

type Judged = { own: boolean; frame: RedactedFrame };

const JAVA_FRAME =
  /^\s*at\s+(?:[\w.$@-]*\/{1,2}){0,2}([\w$]+(?:\.[\w$]+)*)\.([\w$<>-]+)\((?:([\w$-]+\.(?:java|kt|kts|scala|groovy|clj))(?::(\d+))?|Native Method|Unknown Source)\)/;
const DOTNET_FRAME =
  /^\s*(?:at|bei)\s+((?=[^\s()]*\.[^\s()])[^\s()]+)\(([^()]*)\)(?:\s+in\s+(?=\S)(.+?):(?:line|Zeile)\s+(\d+))?\s*$/;
const PYTHON_FRAME = /^\s*File "([^"]+)", line (\d+)(?:, in (.*\S)?)?\s*$/;
const GO_FILE = /^\s*((?:[A-Za-z]:)?[^\s:]+\.go):(\d+)(?:\s+\+0x[0-9a-f]+)?\s*$/;
const GO_GOROUTINE = /(?<!\s)\s+in goroutine \d+$/;
const V8_START = /^\s*at\s+/;
const V8_POSITION = /:(\d+)(?::(\d+))?\)?$/;
const V8_CALL = /^(.+?)(?<!\s)\s+\(/;
const GECKO_FRAME = /^\s*([^@\s]*)@(.+?):(\d+)(?::(\d+))?\s*$/;

const URL_ORIGIN = /^[a-z][a-z0-9+.-]+:\/\/[^/]*/i;
const HOME_FOLDER = /^\/(?:Users|home)\/([^/]+)\//;
const CI_CHECKOUT = /^work\/([^/]+)\/\1\//;
const CONTAINER_ROOT =
  /^\/(?:usr\/src\/app|usr\/src|usr\/local\/app|app|workspace|github\/workspace|var\/www|var\/task|opt\/app|srv|code|project|root|builds\/[^/]+\/[^/]+|go\/src\/[^/]+\/[^/]+\/[^/]+)\//;
const RUNTIME_SCHEME = /^(?:node|bun):/;
const RUNTIME_PATH = /^(?:node|bun):[\w./-]+$/;
const DEPENDENCY =
  /(?:^|\/)(?:node_modules|site-packages|dist-packages|vendor|\.nuget|gems|\.vite)\/|(?:^|\/)pkg\/mod\/|@v\d+\.\d+\.\d+|(?:^|\/)local\/go\/src\/|(?:^|\/)lib\/python\d[\d.]*\/|^\/usr\/lib\/|^\/_\/|\/rustc\/|(?:^|\/)webpack\/(?:runtime|bootstrap)|\/hostedtoolcache\//;
const DEPENDENCY_TAIL = /(?:node_modules|site-packages|dist-packages|vendor|pkg\/mod|lib\/python\d[\d.]*|go\/src)\/.*$/;
const JVM_FILE = /\.(?:java|kt|kts|scala|groovy|clj)$/;
const JVM_DEPENDENCY =
  /^(?:java|javax|jakarta|jdk|sun|com\/sun|kotlin|kotlinx|scala|android|androidx|dalvik|okhttp3|reactor|ch\/qos|software\/amazon|org\/(?:springframework|apache|hibernate|jboss|eclipse|postgresql|slf4j|junit|glassfish)|io\/(?:netty|ktor|micrometer|grpc|undertow)|com\/(?:fasterxml|zaxxer|google|mysql|amazonaws))\//;
const DOTNET_DEPENDENCY =
  /^(?:System|Microsoft|Newtonsoft|Npgsql|Serilog|MediatR|AutoMapper|Dapper|Polly|Grpc|StackExchange|MongoDB|RabbitMQ|FluentValidation|Hangfire|NLog|Castle|Amazon|Azure|Swashbuckle)[./]/;
const GO_STANDARD_LIBRARY =
  /^(runtime|net|reflect|testing|database|encoding|sync|os|io|syscall|time|context|strconv|strings|bufio|fmt|log|crypto|math|sort|bytes|errors|unicode|path|regexp|html|text|mime|compress|archive|container|flag|hash|image|go|iter|maps|slices)\//;
const SAFE_PATH = /^[\w.@+~$()[\]/-]+$/;
const SOURCE_FILE =
  /\.(?:[cm]?[jt]sx?|vue|svelte|astro|py|pyw|java|kt|kts|scala|groovy|clj|go|cs|fs|vb|rb|php|rs|swift|exs?|erl|mm?|cc?|cpp|cxx|hh?|hpp|dart|lua|pl)$/i;
const FUNCTION_NAME = /^[\w$.<>[\]-]{1,120}$/;

const SCRIPT_FILE = /\.[cm]?js$/;
const MINIFIED_PATH =
  /\.min\.[cm]?js$|(?:^|\/)(?:assets|static\/js|static\/chunks)\/|[.-](?=[A-Za-z_]*\d)[A-Za-z0-9_]{8,}\.[cm]?js$/;
const MINIFIED_COLUMN = 100;

type Clean = (value: string) => boolean;

function numberOrNull(value: string | undefined): number | null {
  if (value === undefined) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

function raw(
  location: string,
  line: number | null,
  name: string | null,
  options: { column?: number | null; dependency?: boolean } = {},
): RawFrame {
  return {
    location,
    line,
    column: options.column ?? null,
    function: name,
    dependency: options.dependency ?? false,
  };
}

function javaFrame(match: RegExpExecArray): RawFrame {
  const [, type = '', method = '', file, line] = match;
  const segments = type.split('.');
  const simple = segments.at(-1) ?? type;
  const source = file ?? `${simple.split('$')[0] ?? simple}.java`;
  return raw([...segments.slice(0, -1), source].join('/'), numberOrNull(line), `${simple}.${method}`);
}

function withoutTypeArguments(segment: string): string {
  const open = segment.indexOf('[');
  const close = segment.lastIndexOf(']');
  return open !== -1 && close > open ? segment.slice(0, open) + segment.slice(close + 1) : segment;
}

function dotnetType(segment: string): string {
  return withoutTypeArguments(segment.replace(/`\d+/g, '')).split('+')[0] ?? segment;
}

function dotnetFrame(match: RegExpExecArray): RawFrame {
  const [, full = '', , file, line] = match;
  const segments = full.split('.').filter((segment) => segment !== '');
  const generated = segments.findIndex((segment) => segment.startsWith('<'));
  const types = (generated > 0 ? segments.slice(0, generated) : segments.slice(0, -1)).map(dotnetType);
  const inner = generated > 0 ? /<([A-Za-z_]\w*)/.exec(segments.slice(generated).join('.'))?.[1] : undefined;
  const method = inner ?? segments.at(-1) ?? full;
  return raw(file ?? `${types.join('/')}.cs`, numberOrNull(line), `${types.at(-1) ?? ''}.${method}`, {
    dependency: DOTNET_DEPENDENCY.test(full),
  });
}

function withoutArguments(call: string): string {
  if (!call.endsWith(')')) return call;
  let depth = 0;
  for (let index = call.length - 1; index >= 0 && depth <= 2; index -= 1) {
    const character = call.charAt(index);
    if (character === ')') depth += 1;
    else if (character === '(') {
      depth -= 1;
      if (depth === 0) return call.slice(0, index);
    }
  }
  return call;
}

function goName(line: string): string | null {
  const full = withoutArguments(
    line
      .trim()
      .replace(/^created by /, '')
      .replace(GO_GOROUTINE, ''),
  );
  return full === '' || /\s/.test(full) ? null : full;
}

function goFrame(match: RegExpExecArray, previous: string): RawFrame {
  const [, location = '', line] = match;
  const name = goName(previous);
  const library = GO_STANDARD_LIBRARY.exec(location)?.[1];
  const standard = library !== undefined && name !== null && new RegExp(`^${library}[./]`).test(name);
  const short = name === null ? null : (name.split('/').at(-1) ?? name).replace(/\(\*?|\)/g, '');
  return raw(location, numberOrNull(line), short, { dependency: standard });
}

function scriptFrame(match: RegExpExecArray): RawFrame {
  const [, name, location = '', line, column] = match;
  return raw(location, numberOrNull(line), name ?? null, { column: numberOrNull(column) });
}

function v8Frame(line: string): RawFrame | null {
  const start = V8_START.exec(line);
  if (start === null) return null;
  const rest = line.slice(start[0].length).trimEnd();
  const position = V8_POSITION.exec(rest.slice(1));
  if (position === null) return null;
  const head = rest.slice(0, position.index + 1);
  const call = V8_CALL.exec(head);
  const named = call !== null && call[0].length < head.length ? call : null;
  const location = named === null ? head : head.slice(named[0].length);
  return raw(location, numberOrNull(position[1]), named?.[1] ?? null, { column: numberOrNull(position[2]) });
}

function parse(stacktrace: string): RawFrame[] {
  const frames: RawFrame[] = [];
  const python: RawFrame[] = [];
  let previous = '';
  for (const line of stacktrace.split('\n')) {
    const text = line.replace(/\r$/, '');
    const java = JAVA_FRAME.exec(text);
    const dotnet = java === null ? DOTNET_FRAME.exec(text) : null;
    const traceback = PYTHON_FRAME.exec(text);
    const go = GO_FILE.exec(text);
    if (java !== null) frames.push(javaFrame(java));
    else if (dotnet !== null) frames.push(dotnetFrame(dotnet));
    else if (traceback !== null) {
      python.push(raw(traceback[1] ?? '', numberOrNull(traceback[2]), traceback[3] ?? null));
    } else if (go !== null) frames.push(goFrame(go, previous));
    else {
      const v8 = v8Frame(text);
      const gecko = v8 === null ? GECKO_FRAME.exec(text) : null;
      if (v8 !== null) frames.push(v8);
      else if (gecko !== null) frames.push(scriptFrame(gecko));
    }
    if (text.trim() !== '') previous = text;
  }
  return [...python.reverse(), ...frames];
}

type ProjectPath = { path: string; looseInHome: boolean };

function projectPath(location: string): ProjectPath {
  let path = location.replace(/[?#].*$/, '');
  const origin = URL_ORIGIN.exec(path)?.[0] ?? null;
  const served = origin !== null && !origin.toLowerCase().startsWith('file:');
  if (origin !== null) path = path.slice(origin.length);
  path = path
    .replace(/^\/\([\w-]+\)(?=\/)/, '')
    .replace(/^\/@fs(?=\/)/, '')
    .replace(/^\/?[A-Za-z]:(?=\/)/, '');
  const home = HOME_FOLDER.exec(path);
  const user = home?.[1] ?? null;
  if (home !== null) path = path.slice(home[0].length).replace(CI_CHECKOUT, '');
  else if (!served) path = path.replace(CONTAINER_ROOT, '');
  const segments = path.split('/').filter((segment) => !['', '.', '..', user].includes(segment));
  return { path: segments.join('/'), looseInHome: home !== null && segments.length < 2 };
}

function minified(path: string, frame: RawFrame): boolean {
  if (!SCRIPT_FILE.test(path)) return false;
  return MINIFIED_PATH.test(path) || (frame.line === 1 && (frame.column ?? 0) >= MINIFIED_COLUMN);
}

function functionName(value: string | null, isClean: Clean): string | null {
  const name = (value ?? '').replace(/^async\s+/, '').trim();
  return name !== '' && FUNCTION_NAME.test(name) && isClean(name) ? name : null;
}

function judge(frame: RawFrame, isClean: Clean, wantsForeign: boolean): Judged | null {
  const location = frame.location.replace(/\\/g, '/');
  const runtime = RUNTIME_SCHEME.test(location);
  const project = runtime ? { path: location.replace(/[?#].*$/, ''), looseInHome: false } : projectPath(location);
  const { path } = project;
  if (path === '' || path.length > MAX_FRAME_FILE) return null;
  if (runtime ? !RUNTIME_PATH.test(path) : !SAFE_PATH.test(path) || minified(path, frame)) return null;
  const foreign =
    frame.dependency ||
    runtime ||
    DEPENDENCY.test(location) ||
    (JVM_FILE.test(path) && JVM_DEPENDENCY.test(path)) ||
    (path.endsWith('.cs') && DOTNET_DEPENDENCY.test(path));
  if (foreign ? !wantsForeign : !SOURCE_FILE.test(path) || project.looseInHome) return null;
  const file = foreign ? (DEPENDENCY_TAIL.exec(path)?.[0] ?? path) : path;
  if (!isClean(file)) return null;
  const line = frame.line !== null && frame.line >= 0 ? frame.line : null;
  const view: RedactedFrame = { file, line, function: functionName(frame.function, isClean) };
  return { own: !foreign, frame: foreign ? { ...view, foreign: true } : view };
}

function select(frames: readonly RawFrame[], isClean: Clean): RedactedFrame[] {
  const foreign: RedactedFrame[] = [];
  const own: RedactedFrame[] = [];
  for (const frame of frames) {
    if (own.length >= MAX_OWN_FRAMES) break;
    const judged = judge(frame, isClean, own.length === 0 && foreign.length < MAX_FOREIGN_FRAMES);
    if (judged === null) continue;
    if (judged.own) own.push(judged.frame);
    else foreign.push(judged.frame);
  }
  return own.length > 0 ? own : foreign;
}

export function extractFrames(stacktrace: string, isClean: Clean): RedactedFrame[] {
  return select(parse(stacktrace), isClean);
}

export function filterFrames(frames: readonly RedactedFrame[], isClean: Clean): RedactedFrame[] {
  return select(
    frames.map((frame) =>
      raw(frame.file, frame.line !== null && Number.isSafeInteger(frame.line) ? frame.line : null, frame.function, {
        dependency: frame.foreign === true,
      }),
    ),
    isClean,
  );
}
