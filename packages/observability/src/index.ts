import { getNodeAutoInstrumentations } from '@opentelemetry/auto-instrumentations-node';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import { NodeSDK } from '@opentelemetry/sdk-node';
import { trace, type Span } from '@opentelemetry/api';

export interface TelemetryHandle {
  enabled: boolean;
  shutdown: () => Promise<void>;
}

export function initTelemetry(serviceName: string, endpoint = process.env.OTEL_EXPORTER_OTLP_ENDPOINT): TelemetryHandle {
  if (!endpoint) return { enabled: false, shutdown: async () => {} };
  process.env.OTEL_SERVICE_NAME ??= serviceName;
  const sdk = new NodeSDK({
    serviceName,
    traceExporter: new OTLPTraceExporter({ url: `${endpoint.replace(/\/$/, '')}/v1/traces` }),
    instrumentations: [
      getNodeAutoInstrumentations({
        '@opentelemetry/instrumentation-fs': { enabled: false },
        '@opentelemetry/instrumentation-dns': { enabled: false },
      }),
    ],
  });

  sdk.start();

  return { enabled: true, shutdown: () => sdk.shutdown() };
}

export function currentTraceId(): string | undefined {
  const span: Span | undefined = trace.getActiveSpan();
  const id = span?.spanContext().traceId;

  return id && id !== '00000000000000000000000000000000' ? id : undefined;
}
