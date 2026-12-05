// Carregado ANTES de qualquer outro módulo: OpenTelemetry e Sentry precisam
// instrumentar http/express/pg antes que sejam importados.
import { loadEnvFile } from '@aiops/config';
import { initTelemetry } from '@aiops/observability';
import * as Sentry from '@sentry/node';

loadEnvFile();

export const telemetry = initTelemetry('demo-api');

export const sentryEnabled = Boolean(process.env.SENTRY_DSN);
if (sentryEnabled) {
  Sentry.init({
    dsn: process.env.SENTRY_DSN,
    environment: 'lab',
    release: 'demo-api',
    tracesSampleRate: 0.2,
  });
}
