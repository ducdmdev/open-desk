import {
  type Context,
  DiagConsoleLogger,
  DiagLogLevel,
  diag,
  ROOT_CONTEXT,
  SpanStatusCode,
  type Tracer,
  trace,
} from '@opentelemetry/api';
import { SeverityNumber } from '@opentelemetry/api-logs';
import { OTLPLogExporter as JsonLogExporter } from '@opentelemetry/exporter-logs-otlp-http';
import { OTLPLogExporter as ProtoLogExporter } from '@opentelemetry/exporter-logs-otlp-proto';
import { OTLPTraceExporter as JsonTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import { OTLPTraceExporter as ProtoTraceExporter } from '@opentelemetry/exporter-trace-otlp-proto';
import { resourceFromAttributes } from '@opentelemetry/resources';
import { BatchLogRecordProcessor, LoggerProvider } from '@opentelemetry/sdk-logs';
import { BatchSpanProcessor, TracerProvider } from '@opentelemetry/sdk-trace';

class OrderLookupError extends Error {
  override name = 'OrderLookupError';
}

function queryOrders(order: number): never {
  throw new OrderLookupError(`relation "orders" does not exist for order ${order}`);
}

function inSpan<T>(tracer: Tracer, name: string, parent: Context, run: (inside: Context) => T): T {
  const span = tracer.startSpan(name, {}, parent);
  try {
    return run(trace.setSpan(parent, span));
  } catch (error) {
    if (error instanceof Error) {
      span.recordException(error);
      span.setStatus({ code: SpanStatusCode.ERROR, message: error.message });
    }
    throw error;
  } finally {
    span.end();
  }
}

diag.setLogger(new DiagConsoleLogger(), DiagLogLevel.WARN);

const [protocol = 'http/protobuf', times = '1'] = process.argv.slice(2);
const asJson = protocol === 'http/json';

const patience = { exportTimeoutMillis: 120_000 };

const resource = resourceFromAttributes({
  'service.name': 'shop-api',
  'service.version': '2.4.1',
  'deployment.environment.name': 'staging',
});
const tracerProvider = new TracerProvider({
  resource,
  spanProcessors: [
    new BatchSpanProcessor({ ...patience, exporter: asJson ? new JsonTraceExporter() : new ProtoTraceExporter() }),
  ],
});
const loggerProvider = new LoggerProvider({
  resource,
  processors: [
    new BatchLogRecordProcessor({ ...patience, exporter: asJson ? new JsonLogExporter() : new ProtoLogExporter() }),
  ],
});
const tracer = tracerProvider.getTracer('shop');
const logger = loggerProvider.getLogger('shop');

for (let order = 1; order <= Number(times); order += 1) {
  logger.emit({ severityNumber: SeverityNumber.INFO, severityText: 'INFO', body: `loading order ${order}` });
  let route = ROOT_CONTEXT;
  try {
    inSpan(tracer, 'GET /orders/:id', ROOT_CONTEXT, (inRoute) => {
      route = inRoute;
      inSpan(tracer, 'OrderService.load', inRoute, (inService) =>
        inSpan(tracer, 'SELECT orders', inService, () => queryOrders(order)),
      );
    });
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    logger.emit({
      context: route,
      severityNumber: SeverityNumber.ERROR,
      severityText: 'ERROR',
      body: 'Order could not be loaded',
      attributes: {
        'exception.type': error.name,
        'exception.message': error.message,
        'exception.stacktrace': error.stack ?? '',
      },
    });
  }
}

await tracerProvider.shutdown();
await loggerProvider.shutdown();
process.stdout.write('sent\n');
