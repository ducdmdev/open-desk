import { ErrorSourceInputSchema, ErrorSourcePatchSchema } from '@desk/domain/error-sources.ts';
import { openSource } from '@desk/domain/source-kinds.ts';
import { SOURCE_KINDS } from '@desk/scan/adapters/kinds.ts';
import { brokenVoice } from '@tests/fixtures/voice-rules.ts';
import type { ErrorSource, SourceKindView } from '@web/api.ts';
import {
  brokenValues,
  changedValues,
  createRequest,
  environmentHint,
  foldedSet,
  foldTitle,
  nextWords,
  offeredKinds,
  patchOfValues,
  refusedValues,
  suggestedValues,
  valueNames,
  valuesOfSource,
  withEnvironment,
} from '@web/source-form-model.ts';
import { describe, expect, test } from 'vitest';

const KINDS: SourceKindView[] = SOURCE_KINDS.map(({ fields, open: _open, ...kind }) => ({
  ...kind,
  offer: kind.offer ?? null,
  offerHint: kind.offerHint ?? null,
  fields: fields.map(({ choices, ...field }) => ({ ...field, choices: choices === undefined ? null : [...choices] })),
}));

function kindView(name: string): SourceKindView {
  const found = KINDS.find((candidate) => candidate.kind === name);
  if (found === undefined) throw new Error(`no kind ${name}`);
  return found;
}

const VICTORIA = kindView('victoria');
const COLLECTOR = kindView('collector');
const HTTP = kindView('http');
const OTLP = kindView('otlp');

const SHOP = { key: 'SHOP', name: 'Online shop' };

const SOURCE: ErrorSource = {
  key: 'shop-production',
  project: 'SHOP',
  displayName: 'Shop production',
  kind: 'victoria',
  environment: 'production',
  services: ['shop-web'],
  settings: {
    environmentTag: 'production',
    logsUrl: 'http://victoria-logs:9428',
    grafana: { url: 'https://grafana.example.test', logsDatasourceUid: 'logs', tracesDatasourceUid: 'traces' },
  },
  enabled: true,
  revision: 3,
};

describe('what a new source starts with', () => {
  test.each(KINDS)('$kind gets a free key, a name and production, nobody has to think of', (kind) => {
    const values = suggestedValues(kind, SHOP, [
      { key: 'shop-production', displayName: 'Online shop production' },
      { key: 'shop-production-2', displayName: 'Online shop production 2' },
    ]);
    const tagged = kind.fields.some((field) => field.name === 'environmentTag');

    expect(values).toMatchObject({
      key: 'shop-production-3',
      displayName: 'Online shop production 3',
      environment: 'production',
      services: '',
    });
    expect(values['settings.environmentTag'] ?? '').toBe(tagged ? 'production' : '');
  });

  test('skips a key that is never free again, and numbers the name only by the names there are', () => {
    const gone = ['shop-production', 'shop-production-2'];
    const named = (key: string, displayName: string) => [{ key, displayName }];

    expect(suggestedValues(HTTP, SHOP, [], gone)).toMatchObject({
      key: 'shop-production-3',
      displayName: 'Online shop production',
    });
    expect(suggestedValues(HTTP, SHOP, named('shop-web', 'Shop web'), gone)).toMatchObject({
      displayName: 'Online shop production',
    });
    expect(suggestedValues(HTTP, SHOP, named('shop-production-2', 'Online shop production'), gone)).toMatchObject({
      key: 'shop-production-3',
      displayName: 'Online shop production 2',
    });
    expect(suggestedValues(HTTP, SHOP, named('web', ' online  SHOP production '), []).displayName).toBe(
      'Online shop production 2',
    );
    expect(suggestedValues(HTTP, SHOP, [], ['kiosk-production']).key).toBe('shop-production');
  });

  test('picks the first choice of a field', () => {
    expect(suggestedValues(COLLECTOR, SHOP, [])['settings.payload']).toBe('redacted');
  });

  test('sends trimmed values, leaves empty settings out and names each service once', () => {
    const values = {
      ...suggestedValues(VICTORIA, SHOP, []),
      key: ' shop-dev ',
      displayName: ' Shop dev ',
      environment: ' dev ',
      services: 'shop-web, shop-backend, shop-web',
      'settings.environmentTag': ' development ',
      'settings.logsUrl': ' http://victoria-logs:9428 ',
      'settings.tracesUrl': '  ',
    };
    const request = createRequest(values, VICTORIA);

    expect(request).toEqual({
      key: 'shop-dev',
      displayName: 'Shop dev',
      kind: 'victoria',
      environment: 'dev',
      services: ['shop-web', 'shop-backend'],
      settings: { environmentTag: 'development', logsUrl: 'http://victoria-logs:9428' },
      enabled: true,
    });
    expect(ErrorSourceInputSchema.safeParse(request).error).toBeUndefined();
    expect(openSource(SOURCE_KINDS, request).status).toBe('ok');
  });

  test('keeps the environment tag with the environment until it says something else', () => {
    const values = suggestedValues(VICTORIA, SHOP, []);
    const moved = { ...values, ...withEnvironment(values, 'staging') };
    const named = { ...values, 'settings.environmentTag': 'prod' };

    expect(moved['settings.environmentTag']).toBe('staging');
    expect({ ...named, ...withEnvironment(named, 'staging') }['settings.environmentTag']).toBe('prod');
    expect(withEnvironment(suggestedValues(HTTP, SHOP, []), 'staging')).toEqual({ environment: 'staging' });
  });

  test('offers the kinds by what the person has, sending kinds first', () => {
    expect(offeredKinds(KINDS).map((kind) => kind.kind)).toEqual(['http', 'otlp', 'victoria', 'collector']);
  });

  test('says what comes next, by what the kind does', () => {
    expect([HTTP, OTLP, VICTORIA, COLLECTOR].map(nextWords)).toEqual([
      'Next: its token and a line to paste.',
      'Next: its token and 3 variables.',
      'Next: the desk tries to read it.',
      'Next: its token and its settings.',
    ]);
  });
});

describe('the form of a source', () => {
  const base = valuesOfSource(SOURCE, VICTORIA);

  test('holds every field of its kind, nested settings included', () => {
    expect(base).toMatchObject({
      displayName: 'Shop production',
      environment: 'production',
      services: 'shop-web',
      'settings.logsUrl': 'http://victoria-logs:9428',
      'settings.tracesUrl': '',
      'settings.grafana.url': 'https://grafana.example.test',
    });
  });

  test('writes web pages as one text, and sends them as a list', () => {
    const source = {
      ...SOURCE,
      kind: 'http',
      services: [],
      settings: { origins: ['https://a.example', 'https://b.example'] },
    };
    const values = valuesOfSource(source, HTTP);
    const typed = { ...values, 'settings.origins': 'https://shop.example.com/, https://m.shop.example.com' };
    const opened = openSource(SOURCE_KINDS, createRequest({ ...typed, key: 'shop-web' }, HTTP));

    expect(values['settings.origins']).toBe('https://a.example, https://b.example');
    if (opened.status !== 'ok') throw new Error('the request did not open');
    expect(opened.source.settings).toEqual({ origins: ['https://shop.example.com', 'https://m.shop.example.com'] });
  });

  test('counts only what would be stored differently as changed', () => {
    expect(changedValues(base, { ...base, displayName: ' Shop production ', services: 'shop-web, shop-web' })).toEqual(
      [],
    );
    expect(changedValues(base, { ...base, environment: 'staging', 'settings.logsUrl': '' })).toEqual([
      'environment',
      'settings.logsUrl',
    ]);
  });

  test('sends only what changed, with the revision it was read at, and all settings when one changed', () => {
    const values = { ...base, displayName: ' Shop ', 'settings.tracesUrl': 'http://victoria-traces:10428' };

    expect(patchOfValues(values, ['displayName'], VICTORIA, 3)).toEqual({ revision: 3, displayName: 'Shop' });
    const patch = patchOfValues(values, ['settings.tracesUrl'], VICTORIA, 3);
    expect(patch).toEqual({
      revision: 3,
      settings: {
        environmentTag: 'production',
        logsUrl: 'http://victoria-logs:9428',
        tracesUrl: 'http://victoria-traces:10428',
        grafana: { url: 'https://grafana.example.test', logsDatasourceUid: 'logs', tracesDatasourceUid: 'traces' },
      },
    });
    expect(ErrorSourcePatchSchema.safeParse(patch).error).toBeUndefined();
  });

  test('names each value as its field does, for the bar', () => {
    expect(valueNames(VICTORIA)).toMatchObject({
      displayName: 'Name',
      environment: 'Environment',
      services: 'Services',
      'settings.logsUrl': 'VictoriaLogs address',
    });
  });
});

describe('the fold of the rare fields', () => {
  test('names what is inside, with the key while adding', () => {
    expect([HTTP, OTLP, VICTORIA, COLLECTOR].map((kind) => foldTitle(kind, false))).toEqual([
      'Services and web pages',
      'Services and web pages',
      'Tag, services and links',
      'Tag, services and links',
    ]);
    expect(foldTitle(HTTP, true)).toBe('Key, services and web pages');
    expect(foldTitle(VICTORIA, true)).toBe('Key, tag, services and links');
    expect(foldTitle({ ...HTTP, fields: [{ name: 'queue', label: 'Queue', advanced: true }] }, false)).toBe(
      'Services and more',
    );
  });

  test('opens when something in it is set that is not the usual', () => {
    const values = suggestedValues(VICTORIA, SHOP, []);

    expect(foldedSet(values, VICTORIA)).toBe(false);
    expect(foldedSet({ ...values, 'settings.environmentTag': 'prod' }, VICTORIA)).toBe(true);
    expect(foldedSet({ ...values, services: 'shop-web' }, VICTORIA)).toBe(true);
    expect(foldedSet({ ...values, 'settings.tracesUiUrl': 'https://traces.example.com' }, VICTORIA)).toBe(true);
  });
});

describe('the environment of a source', () => {
  const values = suggestedValues(VICTORIA, SHOP, []);

  test('says that no environment of the project has its name', () => {
    expect(environmentHint(values, VICTORIA, ['staging'])).toEqual({
      text: 'No environment is called production. Fixes are not followed there.',
      warning: true,
    });
    expect(environmentHint(values, VICTORIA, [])).toEqual({
      text: 'As deployment.environment says in your logs.',
      warning: false,
    });
  });

  test('says what it stands for', () => {
    expect(environmentHint({ ...values, 'settings.environmentTag': 'prod' }, VICTORIA, ['production'])).toEqual({
      text: 'Your logs call it prod.',
      warning: false,
    });
    expect(environmentHint(suggestedValues(HTTP, SHOP, []), HTTP, ['production'])).toEqual({
      text: 'For errors that name none.',
      warning: false,
    });
  });
});

describe('the names the bar gives a change', () => {
  test('are short, where the label of a field is long', () => {
    const named = (kind: SourceKindView, ...fields: string[]) =>
      fields.map((field) => valueNames(kind)[field]).join(', ');

    expect(named(HTTP, 'settings.origins')).toBe('Web pages');
    expect(named(VICTORIA, 'settings.grafana.url', 'settings.grafana.logsDatasourceUid')).toBe('Grafana, Grafana');
    expect(named(VICTORIA, 'settings.grafana.tracesDatasourceUid')).toBe('Grafana');
    expect(named(VICTORIA, 'settings.tracesUiUrl', 'settings.logsUrl')).toBe('Trace viewer, VictoriaLogs address');
    expect(named(VICTORIA, 'displayName', 'services')).toBe('Name, Services');
  });
});

describe('what the desk does not accept', () => {
  const refused = (fields: string[], codes: Record<string, string> = {}) =>
    refusedValues(
      { kind: 'request_failed', status: 400, code: 'invalid_request', detail: { fields, codes } },
      VICTORIA,
    );

  test('stands at its field, in short sentences', () => {
    expect(refused(['settings.logsUrl'], { 'settings.logsUrl': 'needs_logs_or_traces_url' })).toEqual({
      errors: { 'settings.logsUrl': 'Give VictoriaLogs, VictoriaTraces, or both.' },
      problem: null,
    });
    expect(Object.keys(refused(['key', 'displayName', 'environment', 'services', 'settings.grafana']).errors)).toEqual([
      'key',
      'displayName',
      'environment',
      'services',
      'settings.grafana.url',
    ]);
    expect(refusedValues({ kind: 'request_failed', status: 409, code: 'error_source_key_taken' }, VICTORIA)).toEqual({
      errors: { key: 'This key is already used by an error source. A key is unique in the whole desk.' },
      problem: null,
    });
  });

  test('gives one reason for 2 empty Grafana fields, and says of a wrong one only what is wrong', () => {
    const answered = (grafana: Record<string, string>) => {
      const opened = openSource(SOURCE_KINDS, {
        kind: 'victoria',
        settings: { environmentTag: 'production', logsUrl: 'http://logs.example', grafana },
      });
      if (opened.status === 'ok') throw new Error('the kind took these settings');
      const fields = opened.issues.map((issue) => issue.path.join('.'));
      const codes = Object.fromEntries(opened.issues.map((issue) => [issue.path.join('.'), issue.code]));
      return refused(fields, codes).errors;
    };

    expect(answered({ url: 'https://grafana.example' })).toEqual({
      'settings.grafana.logsDatasourceUid': 'Grafana needs all 3 fields, or none.',
    });
    expect(answered({ logsDatasourceUid: 'logs', tracesDatasourceUid: 'traces' })).toEqual({
      'settings.grafana.url': 'Grafana needs all 3 fields, or none.',
    });
    expect(answered({ url: 'http://grafana.example', logsDatasourceUid: 'logs', tracesDatasourceUid: 'a b' })).toEqual({
      'settings.grafana.url': 'Start with https://, without a password.',
      'settings.grafana.tracesDatasourceUid': 'Use letters, digits, dots, dashes, underscores.',
    });
  });

  test('is said by itself when no field fits', () => {
    expect(refused(['settings'])).toEqual({ errors: {}, problem: 'The desk refused this change.' });
    expect(refusedValues({ kind: 'network' }, VICTORIA)).toEqual({ errors: {}, problem: 'The desk does not answer.' });
  });

  test('marks the settings of a broken source', () => {
    const issues = [{ path: ['settings', 'logsUrl'], code: 'needs_logs_or_traces_url' }];

    expect(brokenValues({ ...SOURCE, issues }, VICTORIA)).toEqual({
      'settings.logsUrl': 'Give VictoriaLogs, VictoriaTraces, or both.',
    });
    expect(brokenValues({ ...SOURCE, issues: null }, VICTORIA)).toEqual({});
  });

  const BAD: [string, string, Record<string, unknown>][] = [
    ['settings.logsUrl', 'victoria', { environmentTag: 'production' }],
    ['settings.logsUrl', 'victoria', { environmentTag: 'production', logsUrl: 'victoria-logs:9428' }],
    ['settings.logsUrl', 'victoria', { environmentTag: 'production', logsUrl: 'http://user:pw@logs.example' }],
    ['settings.logsUrl', 'victoria', { environmentTag: 'production', logsUrl: 'http://logs.example?tenant=1' }],
    ['settings.tracesUrl', 'victoria', { environmentTag: 'production', tracesUrl: 'ftp://traces.example' }],
    ['settings.environmentTag', 'victoria', { environmentTag: 'has space', logsUrl: 'http://logs.example' }],
    ['settings.tracesUiUrl', 'victoria', { environmentTag: 'p', logsUrl: 'http://l.example', tracesUiUrl: 'nowhere' }],
    [
      'settings.grafana.url',
      'victoria',
      {
        environmentTag: 'production',
        logsUrl: 'http://logs.example',
        grafana: { url: 'http://grafana.example', logsDatasourceUid: 'logs', tracesDatasourceUid: 'traces' },
      },
    ],
    [
      'settings.grafana.logsDatasourceUid',
      'victoria',
      { environmentTag: 'production', logsUrl: 'http://logs.example', grafana: { url: 'https://g.example' } },
    ],
    [
      'settings.grafana.tracesDatasourceUid',
      'victoria',
      {
        environmentTag: 'production',
        logsUrl: 'http://logs.example',
        grafana: { url: 'https://g.example', logsDatasourceUid: 'logs', tracesDatasourceUid: 'a b' },
      },
    ],
    ['settings.origins', 'http', { origins: 'https://shop.example.com/basket' }],
    ['settings.origins', 'otlp', { origins: Array.from({ length: 21 }, (_, at) => `https://s${at}.example`) }],
    ['settings.environmentTag', 'collector', { environmentTag: '', payload: 'redacted' }],
  ];

  test.each(BAD)('puts the refusal of %s at its field (%s)', (field, kind, settings) => {
    const opened = openSource(SOURCE_KINDS, { kind, settings });
    if (opened.status === 'ok') throw new Error('the kind took these settings');
    const paths = opened.issues.map((issue) => issue.path.join('.'));
    const codes = Object.fromEntries(opened.issues.map((issue) => [issue.path.join('.'), issue.code]));
    const refusal = refusedValues(
      { kind: 'request_failed', status: 400, code: 'invalid_request', detail: { fields: paths, codes } },
      kindView(kind),
    );

    expect(Object.keys(refusal.errors)).toContain(field);
    expect(refusal.problem).toBeNull();
    expect(Object.values(refusal.errors).flatMap((said) => brokenVoice(said ?? ''))).toEqual([]);
  });

  test('puts the refusals of the columns at their fields', () => {
    const bad = { key: 'Shop Web', displayName: '', kind: 'http', environment: 'a b', services: ['x y'], settings: {} };
    const paths = ErrorSourceInputSchema.safeParse(bad).error?.issues.map((issue) => issue.path.map(String).join('.'));
    const refusal = refusedValues(
      { kind: 'request_failed', status: 400, code: 'invalid_request', detail: { fields: paths ?? [] } },
      HTTP,
    );

    expect(Object.keys(refusal.errors)).toEqual(['key', 'displayName', 'environment', 'services']);
    expect(refusal.problem).toBeNull();
  });

  test('keeps the voice of the desk', () => {
    const fields = [
      'key',
      'displayName',
      'environment',
      'services',
      'settings.environmentTag',
      'settings.origins',
      'settings.logsUrl',
      'settings.tracesUiUrl',
      'settings.grafana.url',
      'settings.grafana.logsDatasourceUid',
      'expiresAt',
      'settings.somethingNew',
    ];
    const sentences = fields.flatMap((field) => {
      const kind = field === 'settings.origins' ? HTTP : VICTORIA;
      const found = refusedValues(
        { kind: 'request_failed', status: 400, code: 'invalid_request', detail: { fields: [field] } },
        kind,
      );
      return [...Object.values(found.errors), ...(found.problem === null ? [] : [found.problem])];
    });

    expect(sentences.length).toBeGreaterThanOrEqual(fields.length);
    expect(sentences.flatMap(brokenVoice)).toEqual([]);
  });
});
