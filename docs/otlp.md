# OpenTelemetry (OTLP)

A program that already uses OpenTelemetry reports its errors to the desk when you change three settings. The desk
treats them like errors from every other source: privacy profile, fingerprint, ignore rules, tickets and AI agent.

## Set it up

1. Open **Settings**, your project, **Error sources**. Choose **Add error source**, then **My program uses
   OpenTelemetry**, then **Add error source**. Name and environment are filled in; the environment is `production`.
2. The desk shows the token of the source once, with three lines ready to copy.
3. Set the three variables and start your program. In a shell, write `export` before each of the three lines.
   **Send test error** tries the way in without your program.

<!-- example: otlp-variables -->
```sh
export OTEL_EXPORTER_OTLP_ENDPOINT=https://desk.example.com/otlp
export OTEL_EXPORTER_OTLP_HEADERS=authorization=Bearer%20dsp_...
export OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf
```

`%20` is the space between `Bearer` and the token. This variable is written that way.

The desk takes OTLP over HTTP, as protobuf or JSON, plain or gzip. It does not take gRPC. Some SDKs and agents send
gRPC unless told otherwise, which is why the third line names the protocol.

Three more variables help. Without a service name, errors carry the key of the source. Without an environment, they
carry the one of the source.

<!-- example: otlp-names -->
```sh
export OTEL_SERVICE_NAME=shop-api
export OTEL_RESOURCE_ATTRIBUTES=service.version=2.4.1,deployment.environment.name=staging
export OTEL_EXPORTER_OTLP_COMPRESSION=gzip
```

Tokens work as for [HTTP push](http-push.md#tokens). A token of an `otlp` source does not open `/api/ingest/errors`, and
a token of an `http` source does not open `/otlp`.

## Node.js

Node 18.19 or newer (tried with 18.20). An exporter that is made without options reads the variables above.

<!-- example: otlp-node-install -->
```sh
npm install @opentelemetry/api @opentelemetry/api-logs @opentelemetry/resources @opentelemetry/sdk-trace \
  @opentelemetry/sdk-logs @opentelemetry/exporter-trace-otlp-proto @opentelemetry/exporter-logs-otlp-proto
```

Save as `shop.mjs` and run `node shop.mjs`. It takes the service name, the version and the environment from the variables
above:

<!-- example: otlp-node -->
```js
import { context, diag, DiagConsoleLogger, DiagLogLevel, SpanStatusCode, trace } from '@opentelemetry/api';
import { SeverityNumber } from '@opentelemetry/api-logs';
import { OTLPLogExporter } from '@opentelemetry/exporter-logs-otlp-proto';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-proto';
import { defaultResource, detectResources, envDetector } from '@opentelemetry/resources';
import { BatchLogRecordProcessor, LoggerProvider } from '@opentelemetry/sdk-logs';
import { BatchSpanProcessor, TracerProvider } from '@opentelemetry/sdk-trace';

diag.setLogger(new DiagConsoleLogger(), DiagLogLevel.WARN);
const resource = defaultResource().merge(detectResources({ detectors: [envDetector] }));
const traces = new TracerProvider({
  resource,
  spanProcessors: [new BatchSpanProcessor({ exporter: new OTLPTraceExporter() })],
});
const logs = new LoggerProvider({
  resource,
  processors: [new BatchLogRecordProcessor({ exporter: new OTLPLogExporter() })],
});

function loadOrder() {
  throw new TypeError('order has no lines');
}

const span = traces.getTracer('shop').startSpan('GET /orders/:id');
try {
  loadOrder();
} catch (error) {
  span.recordException(error);
  span.setStatus({ code: SpanStatusCode.ERROR, message: error.message });
  logs.getLogger('shop').emit({
    context: trace.setSpan(context.active(), span),
    severityNumber: SeverityNumber.ERROR,
    body: 'Order could not be loaded',
    attributes: {
      'exception.type': error.name,
      'exception.message': error.message,
      'exception.stacktrace': error.stack,
    },
  });
} finally {
  span.end();
}

await traces.shutdown();
await logs.shutdown();
console.log('Sent.');
```

It ends with `Sent.`. A wrong token or address stops it with an error such as `Unauthorized`; a line that starts with
`Received Partial Success response` says what the desk did not take. You see that it worked when a ticket "order has
no lines" is on the board and the source under **Error sources** says **Last error** with a time.

A program that is instrumented without code changes
(`node --require @opentelemetry/auto-instrumentations-node/register app.js`) reads the same variables.

## Python

Python 3.10 or newer (tried with 3.10). Set the three variables of the source first, then:

<!-- example: otlp-python -->
```sh
pip install opentelemetry-distro opentelemetry-exporter-otlp-proto-http
opentelemetry-bootstrap -a install

export OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf
export OTEL_SERVICE_NAME=shop-api
opentelemetry-instrument python app.py
```

`opentelemetry-bootstrap` also installs the logging instrumentation. It sends what the program logs with
`logging.error` or `logger.exception`. Other guides name `OTEL_PYTHON_LOGGING_AUTO_INSTRUMENTATION_ENABLED`: do not
set it. With it, current packages sent no log in our test.

## Java

Set the three variables of the source first. Take `opentelemetry-javaagent.jar` from the releases of
`open-telemetry/opentelemetry-java-instrumentation`, then:

<!-- example: otlp-java -->
```sh
export OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf
export OTEL_SERVICE_NAME=shop-api
java -javaagent:opentelemetry-javaagent.jar -jar shop.jar
```

The agent sends the exceptions of its spans and what the program logs at `ERROR`. We tried agent 2.34.0 on Java 21.

## OpenTelemetry Collector

Add one exporter next to the one you have, and name it in the pipelines. Metrics need not be sent.

<!-- example: otlp-collector -->
```yaml
receivers:
  otlp:
    protocols:
      http:
        endpoint: 0.0.0.0:4318

processors:
  batch:
    send_batch_size: 1000
    send_batch_max_size: 2000

exporters:
  otlphttp/open-desk:
    endpoint: https://desk.example.com/otlp
    headers:
      authorization: Bearer ${env:DESK_SOURCE_TOKEN}

service:
  pipelines:
    logs:
      receivers: [otlp]
      processors: [batch]
      exporters: [otlphttp/open-desk]
    traces:
      receivers: [otlp]
      processors: [batch]
      exporters: [otlphttp/open-desk]
```

Here the header has a space, not `%20`. All programs behind this Collector report into one source, so into one project.
Keep `send_batch_max_size` at 2,000 or less: the desk refuses a body over 4 MB. We tried this with Collector 0.167. It
warns that the names `otlphttp` and `batch` are old; the configuration works.

## Endpoints

| Path | What happens |
| --- | --- |
| `POST /otlp/v1/logs` | Log records that report an error are stored. |
| `POST /otlp/v1/traces` | Spans that report an error are stored. |
| `POST /otlp/v1/metrics` | Answered with success; nothing is kept. |

`Content-Type` is `application/x-protobuf` or `application/json`, and the answer has the same. `Content-Encoding` is
absent, `identity` or `gzip`.

## What is kept

- Log records with severity ERROR or higher: number 17 and up, or without a number a text such as `error` or `fatal`.
- Spans with status ERROR, and their `exception` events.

Everything else is dropped. Only these attributes are read, because attributes can hold personal data:

| Where | Attributes |
| --- | --- |
| Resource | `service.name`, `service.version`, `deployment.environment.name`, `deployment.environment` |
| Span, log record, exception event | `exception.type`, `exception.message`, `exception.stacktrace`, `error.type`, `error.code`, `http.route`, `rpc.method`, `code.function.name`, `code.function`, `code.namespace` |

Also read: the body of a log record (a text, or the `message` or `msg` field of a map), the name and status message of a
span, the time, the trace id and the span id. Messages and stack traces pass the [privacy profile](privacy.md).

- **Service** is `service.name`. When it is missing, `unknown_service…` or not a name, the key of the source.
- **Environment** is `deployment.environment.name` (letters, digits, `_ . : -`, at most 64), else the source's.
- **Time.** A record older than 7 days, or more than 5 minutes ahead, is refused.

### Stack frames

A stack trace, from OTLP or [HTTP push](http-push.md), becomes at most five frames of your own code: file, line and
function. Frames of dependencies and of the runtime show only when none of your own is there. A path is shortened; it
is not made relative to your project:

- Left out: the scheme and host of a URL, a drive letter, a query.
- `/Users/<name>/` and `/home/<name>/` are cut, the name included. A file directly in a home folder gives no frame.
- Else one of these starts is cut: `/app/`, `/srv/`, `/usr/src/app/`, `/usr/src/`, `/usr/local/app/`, `/opt/app/`,
  `/var/www/`, `/var/task/`, `/workspace/`, `/github/workspace/`, `/code/`, `/project/`, `/root/`,
  `/builds/<group>/<project>/`, `/go/src/<host>/<owner>/<repository>/`.
- Every other path keeps its folders, without the first `/`: `/tmp/build/shop.mjs` shows as `tmp/build/shop.mjs`, so
  folder names of that machine are on the ticket.

## One failure, one ticket

One failure often reports several times: a log record, the span where it was thrown, and the spans above it. The desk
makes one ticket of them and counts it once. It compares only reports of one trace and one service, at most ten minutes
apart.

- A span joins a span above or below it that tells the same failure.
- A log record joins a span with the same exception and message.
- A report that names its exception type or error code never goes into the ticket of a failure with another name.
- Reports are counted by kind: 5 items of one batch job that fail alike count 5.

What it cannot do:

- A program that wraps an exception in another type on the way up gets one ticket per type.
- The same failure logged twice in the same words, without a span, counts twice.
- When the parts arrive in separate requests, a second ticket can appear for a moment. The desk groups it under the
  first when the link arrives. A record can then move and leave a ticket with 0 occurrences.
- A log record without a type or code, whose span never arrives, counts on a failure of its trace with the same message,
  even if it was a different one.
- Only the first 500 reports of a trace are compared. In larger traces the count can be too high.

## Answers and retries

| Status | Meaning | Sent again |
| --- | --- | --- |
| `200` | Read. `partial_success` counts refused records: broken, too old, over a limit or impossible to store. | No |
| `400` | The body cannot be decoded. | No |
| `401` | No token, or one that is unknown, revoked or ended. | No |
| `403` | The source is switched off, the token is of another kind of source, or the web origin is not allowed. | No |
| `409` | The settings of the source do not fit. | No |
| `413` | The body is over a limit. | No |
| `415` | Another `Content-Type` or `Content-Encoding`. | No |
| `429` | Too many requests or errors this minute, or too many new tickets this hour. `Retry-After` says when. | Yes |
| `503` | Some records could not be stored for now. `Retry-After` says when. | Yes |

When an [ignore rule](troubleshooting.md#no-ticket-comes) drops records, `partial_success` says how many in its
message and rejects none. What is dropped for its level or status is not in the answer; **Error sources** counts the
log records among it.

Sending again counts nothing twice. An SDK gives up after a few tries: at the limit of new tickets it drops the new
kinds of error. A Collector keeps trying longer.

## Limits

| What | Limit |
| --- | --- |
| Body | 4 MB; 20 MB after unpacking |
| Records in one request | 100,000 |
| Errors in one request | 6,000; the rest is counted in `partial_success` |
| Requests | 600 a minute for each source |
| Errors | 6,000 a minute for each source |
| New tickets | 60 an hour for each source |

All programs with one token share these limits, and an SDK also sends the spans that succeeded. With many instances,
give them a source each, or put a Collector in front.

## Behind a reverse proxy

`/otlp` is served by the desk server, not by the web server. Allow a body of 4 MB (nginx allows 1 MB unless told
otherwise). Pass `Authorization` and `Content-Encoding` on unchanged.

<!-- example: otlp-nginx -->
```nginx
location /otlp/ {
    proxy_pass http://desk:3600;
    client_max_body_size 5m;
}
```

[Install](install.md#your-own-proxy) has a whole nginx configuration.

## Errors from browsers

As for [HTTP push](http-push.md#errors-from-browsers): web pages may send only when their address stands under
**Web pages that may send**.
