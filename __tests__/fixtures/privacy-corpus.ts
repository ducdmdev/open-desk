export const ORDINARY_MESSAGES: readonly string[] = [
  "Unexpected token: '}'",
  'token: expired',
  'password: required',
  'Invalid token = null',
  'connect ECONNREFUSED 10.0.0.12:5432',
  'order 1734856123456 not found',
  "TypeError: Cannot read properties of undefined (reading 'items')",
  'ReferenceError: basketTotal is not defined',
  'SyntaxError: Unexpected token u in JSON at position 0',
  'RangeError: Maximum call stack size exceeded',
  'AxiosError: Request failed with status code 502',
  "Error: ENOENT: no such file or directory, open '/var/lib/shop/exports/orders-2026-11-13.csv'",
  'Error: listen EADDRINUSE: address already in use :::3000',
  'getaddrinfo ENOTFOUND payments.acme.internal',
  'read ECONNRESET at 192.168.10.4:6379',
  'duplicate key value violates unique constraint "orders_number_key"',
  'ERROR:  relation "shop.orders" does not exist (SQLSTATE 42P01)',
  'deadlock detected: process 48213 waits for ShareLock on transaction 9981124',
  'QueryFailedError: column "total_cents" of relation "baskets" does not exist',
  "ValueError: invalid literal for int() with base 10: 'twelve'",
  "KeyError: 'shipping_address_id'",
  'django.db.utils.OperationalError: could not connect to server: Connection refused',
  "ModuleNotFoundError: No module named 'shop.payments'",
  'java.lang.NullPointerException: Cannot invoke "Order.getTotal()" because "order" is null',
  'java.util.concurrent.TimeoutException: Did not observe any item within 30000ms',
  'org.postgresql.util.PSQLException: FATAL: remaining connection slots are reserved',
  'panic: runtime error: invalid memory address or nil pointer dereference',
  'context deadline exceeded (Client.Timeout exceeded while awaiting headers)',
  'dial tcp 10.1.4.22:443: i/o timeout',
  'System.InvalidOperationException: Sequence contains no elements',
  'Npgsql.PostgresException (0x80004005): 23503: insert or update on table violates foreign key constraint',
  'request 0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b failed after 3 retries',
  'trace 4bf92f3577b34da6a3ce929d0e0e4736 has no root span',
  'deploy of commit 9f86d081884c7d659a2feaa0c55ad0153b7c1e2a failed',
  'image digest sha256:e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855 not found',
  'npm ERR! code EINTEGRITY sha512-z4PhNX7vuL3xVChQ1m2AB9Yg5AULVxXcg/SpIdNs6c5H0NE8XYXysP+DGNKHfuwvY7kxvUdBeoGlODJ6+SfaPg==',
  'peer dependency react@18.2.0 is not satisfied by react-dom@19.2.4',
  'go: module github.com/acme/shop@v1.4.2-0.20261101120000-abcdef123456 not found',
  'API version 2026-11-01 is not supported, use 2025-01-15',
  'job nightly-report started at 2026-11-13T02:00:00.000Z and ran for 7200000 ms',
  'rate limit exceeded: 429 Too Many Requests, retry after 60 seconds',
  'max_tokens: 8192 exceeds the limit of 4096 for this model',
  'token_type: bearer is not accepted by this endpoint',
  'refresh token has expired, sign in again',
  'password must be at least 12 characters',
  'secret "shop/db-credentials" was not found in the vault',
  'API_KEY is not set',
  'environment variable DATABASE_PASSWORD is missing',
  'Invalid API key: undefined',
  'apiKey: null is not a string',
  'Basic authentication required',
  'Bearer authentication is not enabled for this realm',
  'authorization failed for role "order-manager" on resource orders:write',
  'fatal: Could not read from remote repository git@github.com:acme/shop.git',
  'webhook https://hooks.acme.test/v2/orders answered 500 in 1200 ms',
  'file /home/deploy/releases/20261113-4/shop/server.js is not readable',
  'user "Max Mustermann" has no open basket',
  'customer Anna Schmidt not found',
  'invoice 2026-000123 for order 4711 was already sent',
  'EAN 4006381333931 is not in the catalogue',
  'IMEI 490154203237518 is already registered',
  'snowflake id 1192837465012345678 is out of range',
  'sequence number 9007199254740993 lost precision',
  'metrics: p99=1843.22ms p50=12.5ms count=100000',
  'status 0 while loading chunk 4821 from /assets/index-4f9a.js:1:285',
  'bind: cannot assign requested address [fe80::1ff:fe23:4567:890a]:8080',
  'TLS handshake failed: x509 certificate expired on 2026-12-01',
  'semver 10.2.33 does not match range ^11.0.0',
  'ERR_HTTP_HEADERS_SENT: Cannot set headers after they are sent to the client',
  'Failed to fetch dynamically imported module: https://shop.acme.test/assets/checkout-9d2.js',
  'MongoServerError: E11000 duplicate key error collection: shop.products index: sku_1 dup key: { sku: "TSHIRT-XL-RED" }',
  'kafka: offset 1048576 of partition 3 is out of range',
  'the publishable key pk_live_51H8xYzAbCdEfGhIjKlMnOp is used in the browser',
  'ReferenceError: sk_test_helper_name is not defined',
  'the webhook secret whsec_ is not configured',
  'POST https://hooks.slack.com/services returned 404',
  'GET https://discord.com/api/webhooks is not reachable',
  'template SG.Product.Code is not known',
  'SKU0001234567890 is sold out',
  'Twilio account ACa1b2c3d4a1b2c3d4a1b2c3d4a1b2c3d4 is suspended',
  'GOCSPX is not a known prefix, ya29 is not a token',
  'the shop acme-store sends shpat_ without a token',
  'ImportError: cannot import name hf_hub_download from huggingface_hub',
  'pypi-release-job failed for version 2.4.1',
  'do_v1_migration did not finish',
  'gl-runner-helper-x86_64-v16.5.0 exited with code 1',
  'worker 1734856123:Abort requested',
  'GET /download?signature=missing returned 403',
  'the request had no X-Amz-Signature',
  'GET /search?sig=short&design=compact returned 500',
];

export type HiddenFixture = { input: string; expected: string };

const join = (...parts: string[]): string => parts.join('');

const GITHUB_TOKEN = join('ghp_', 'a1B2c3D4'.repeat(5));
const MODEL_KEY = join('sk-ant-api03-', 'Zx9'.repeat(12));
const CLOUD_KEY = join('AKIA', 'IOSFODNN7EXAMPLE');
const SIGNED = join('eyJhbGciOiJIUzI1NiJ9', '.eyJzdWIiOiIxMjM0NSJ9', '.dBjftJeZ4CVPmB92K27uhbUJU1p1r');
const DESK_KEY = join('dsk_', 'abcdEFGH12345678');
const MIXED_KEY = 'aB3dE6gH9jK2mN5pQ8sT1vW4yZ7cF0hJ3lO6rU9x';
const EIGHT = 'a1b2c3d4';
const STRIPE_SECRET = join('sk_live_', '4eC39HqLyjWDarjtT1zdp7dc');
const STRIPE_RESTRICTED = join('rk_test_', '51H8xYzAbCdEfGhIjKlMnOp');
const STRIPE_SIGNING = join('whsec_', 'aB3dE6gH'.repeat(4));
const SLACK_BOT = join('xoxb-', '1234567890-abcdefghij');
const SLACK_APP = join('xapp-1-', 'A0123456789-1234567890123-', EIGHT);
const SLACK_PATH = join('T0000/B0000/', 'XXXXyyyyZZZZ1111aaaa2222');
const DISCORD_PATH = join('123456789012345678/', 'aB3dE6gH'.repeat(8));
const SENDGRID = join('SG.', 'Ab1_'.repeat(5), 'Cd.', 'Ef2-'.repeat(10), 'Gh3');
const TWILIO = join('SK', EIGHT.repeat(4));
const GOOGLE_CLIENT = join('GOCSPX-', 'aB3dE6gH9jK2mN5pQ8sT1vW4yZ7c');
const GOOGLE_ACCESS = join('ya29.', 'a0AfB_byC'.repeat(4));
const GOOGLE_REFRESH = join('1//0', 'gLkTzQw9'.repeat(5));
const SHOPIFY = join('shpat_', EIGHT.repeat(4));
const HUGGING_FACE = join('hf_', 'AbCdEfGhIj'.repeat(3), 'KlMn');
const PYPI = join('pypi-', 'AgEIcHlwaS5vcmc', 'a1B2c3D4'.repeat(6));
const DIGITAL_OCEAN = join('dop_v1_', EIGHT.repeat(8));
const GITLAB_PERSONAL = join('glpat-', 'aB3dE6gH9jK2mN5pQ8sT');
const GITLAB_TRIGGER = join('glptt-', EIGHT.repeat(5));
const TELEGRAM = join('110201543:', 'AAHdqTcvCH1vGWJx', 'fSeofSAs0K5PALDsaw');
const URL_SIGNATURE = EIGHT.repeat(8);
const AZURE_SIGNATURE = join('dGhpcyBpcyBh%2B', 'c2lnbmF0dXJl%3D');

export const HIDDEN_MESSAGES: readonly HiddenFixture[] = [
  { input: 'login failed for anna.schmidt@example.com', expected: 'login failed for <email>' },
  { input: 'no basket for jo+shop@mail.acme.test', expected: 'no basket for <email>' },
  { input: 'Key (email)=(erika@web.de) already exists.', expected: 'Key (email)=(<email>) already exists.' },
  { input: '{"email":"o.brien@acme.test","plan":"pro"}', expected: '{"email":"<email>","plan":"pro"}' },
  { input: 'mail to Jürgen Groß <juergen@groß.de> bounced', expected: 'mail to Jürgen Groß <<email>> bounced' },
  { input: 'SMS to +49 176 12345678 failed', expected: 'SMS to <phone> failed' },
  { input: 'could not call +1-555-123-4567', expected: 'could not call <phone>' },
  { input: 'callback to (415) 555-2671 refused', expected: 'callback to <phone> refused' },
  { input: 'no answer at 030/1234567', expected: 'no answer at <phone>' },
  { input: 'retry to (030) 123 456 78 later', expected: 'retry to <phone> later' },
  { input: 'number 0176 1234567 is blocked', expected: 'number <phone> is blocked' },
  { input: 'push to 017612345678 failed', expected: 'push to <phone> failed' },
  { input: 'dial 0044 20 7946 0958 failed', expected: 'dial <phone> failed' },
  { input: 'invalid value phone=4155552671', expected: 'invalid value phone=<phone>' },
  { input: '{"telephone":"0301234567"}', expected: '{"telephone":"<phone>"}' },
  { input: 'payout to DE89 3704 0044 0532 0130 00 rejected', expected: 'payout to <iban> rejected' },
  { input: 'payout to DE89370400440532013000 rejected', expected: 'payout to <iban> rejected' },
  { input: 'account GB29 NWBK 6016 1331 9268 19 is closed', expected: 'account <iban> is closed' },
  { input: 'mandate FR1420041010050500013M02606 EXPIRED', expected: 'mandate <iban> EXPIRED' },
  { input: 'charge of card 4111111111111111 declined', expected: 'charge of card <card> declined' },
  { input: 'charge of card 4111 1111 1111 1111 declined', expected: 'charge of card <card> declined' },
  { input: 'card 5555-5555-5555-4444 is blocked', expected: 'card <card> is blocked' },
  { input: 'amex 3782 822463 10005 not accepted', expected: 'amex <card> not accepted' },
  { input: 'refund to 6011111111111117 failed', expected: 'refund to <card> failed' },
  { input: 'token 2221000000000009 is invalid', expected: 'token <card> is invalid' },
  { input: `clone failed with ${GITHUB_TOKEN}`, expected: 'clone failed with <secret>' },
  { input: `401 from the model with key ${MODEL_KEY}`, expected: '401 from the model with key <secret>' },
  { input: `access denied for ${CLOUD_KEY}`, expected: 'access denied for <secret>' },
  { input: `session ${SIGNED} rejected`, expected: 'session <secret> rejected' },
  { input: `unknown desk token ${DESK_KEY}`, expected: 'unknown desk token <secret>' },
  { input: `signature ${MIXED_KEY} does not match`, expected: 'signature <secret> does not match' },
  { input: 'Authorization: Bearer abc123DEF456ghi789', expected: 'Authorization: Bearer <secret>' },
  {
    input: 'cannot connect to postgres://shop:S3cretPw@db.acme.test:5432/shop',
    expected: 'cannot connect to postgres://<secret>@db.acme.test:5432/shop',
  },
  { input: 'login failed: password=hunter2', expected: 'login failed: password=<secret>' },
  { input: 'login failed for pwd="geheim"', expected: 'login failed for pwd="<secret>"' },
  {
    input: 'bad request: {"password":"geheim","remember":true}',
    expected: 'bad request: {"password":"<secret>","remember":true}',
  },
  { input: "config error: apiKey: 'k3y-9f8e7d6c'", expected: "config error: apiKey: '<secret>'" },
  { input: 'retry with client_secret=Qz8!vLm2#pT', expected: 'retry with client_secret=<secret>' },
  { input: 'env dump DB_PASSWORD=letmein', expected: 'env dump DB_PASSWORD=<secret>' },
  { input: 'GET /reset?token=9f8e7d6c5b4a&lang=de failed', expected: 'GET /reset?token=<secret>&lang=de failed' },
  { input: 'Server=db;User Id=shop;Password=Sup3rS3cret;', expected: 'Server=db;User Id=shop;Password=<secret>;' },
  { input: 'pin rejected: secret=482913', expected: 'pin rejected: secret=<secret>' },
  {
    input: '-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBg\n-----END PRIVATE KEY-----',
    expected: '<secret>',
  },
  { input: `stripe key ${STRIPE_SECRET} rejected`, expected: 'stripe key <secret> rejected' },
  { input: `stripe key ${STRIPE_RESTRICTED} rejected`, expected: 'stripe key <secret> rejected' },
  { input: `signature check with ${STRIPE_SIGNING} failed`, expected: 'signature check with <secret> failed' },
  { input: `slack refused ${SLACK_BOT}`, expected: 'slack refused <secret>' },
  { input: `socket mode refused ${SLACK_APP}`, expected: 'socket mode refused <secret>' },
  {
    input: `webhook https://hooks.slack.com/services/${SLACK_PATH} failed`,
    expected: 'webhook https://hooks.slack.com/services/<secret> failed',
  },
  {
    input: `webhook https://discord.com/api/webhooks/${DISCORD_PATH} failed`,
    expected: 'webhook https://discord.com/api/webhooks/<secret> failed',
  },
  { input: `mail refused for ${SENDGRID}`, expected: 'mail refused for <secret>' },
  { input: `sms refused for ${TWILIO}`, expected: 'sms refused for <secret>' },
  { input: `oauth client refused ${GOOGLE_CLIENT}`, expected: 'oauth client refused <secret>' },
  { input: `calendar rejected ${GOOGLE_ACCESS}`, expected: 'calendar rejected <secret>' },
  { input: `calendar could not refresh ${GOOGLE_REFRESH}`, expected: 'calendar could not refresh <secret>' },
  { input: `shop sync refused ${SHOPIFY}`, expected: 'shop sync refused <secret>' },
  { input: `model download refused ${HUGGING_FACE}`, expected: 'model download refused <secret>' },
  { input: `upload refused for ${PYPI}`, expected: 'upload refused for <secret>' },
  { input: `droplet list refused for ${DIGITAL_OCEAN}`, expected: 'droplet list refused for <secret>' },
  { input: `clone refused for ${GITLAB_PERSONAL}`, expected: 'clone refused for <secret>' },
  { input: `pipeline trigger refused ${GITLAB_TRIGGER}`, expected: 'pipeline trigger refused <secret>' },
  {
    input: `POST https://api.telegram.org/bot${TELEGRAM}/sendMessage failed`,
    expected: 'POST https://api.telegram.org/bot<secret>/sendMessage failed',
  },
  {
    input: `GET https://files.acme.test/a.pdf?X-Amz-Expires=900&X-Amz-Signature=${URL_SIGNATURE} returned 403`,
    expected: 'GET https://files.acme.test/a.pdf?X-Amz-Expires=900&X-Amz-Signature=<secret> returned 403',
  },
  {
    input: `GET https://storage.googleapis.com/acme/a.pdf?X-Goog-Signature=${URL_SIGNATURE} returned 403`,
    expected: 'GET https://storage.googleapis.com/acme/a.pdf?X-Goog-Signature=<secret> returned 403',
  },
  {
    input: `PUT https://acme.blob.core.windows.net/exports/a.csv?sp=w&sig=${AZURE_SIGNATURE} returned 403`,
    expected: 'PUT https://acme.blob.core.windows.net/exports/a.csv?sp=w&sig=<secret> returned 403',
  },
  {
    input: 'order 4711 for anna@acme.test paid with 4111 1111 1111 1111 to DE89370400440532013000',
    expected: 'order 4711 for <email> paid with <card> to <iban>',
  },
];
