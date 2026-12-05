import { REDACT_PATHS } from '@aiops/logger';
import { pino, type Logger } from 'pino';

/**
 * Logs estruturados (JSON) para stdout e, quando LOKI_URL estiver definido, enviados
 * ao Loki com labels de baixa cardinalidade (service, environment, level).
 */
export function createLabLogger(): Logger {
  const lokiUrl = process.env.LOKI_URL;
  const targets: pino.TransportTargetOptions[] = [{ target: 'pino/file', options: { destination: 1 }, level: 'info' }];
  if (lokiUrl) {
    targets.push({
      target: 'pino-loki',
      level: 'info',
      options: {
        host: lokiUrl,
        batching: { interval: 1 },
        labels: { service: 'demo-api', environment: 'lab' },
        propsToLabels: [],
        replaceTimestamp: true,
        silenceErrors: false,
      },
    });
  }
  return pino({
    level: process.env.LOG_LEVEL ?? 'info',
    base: { service: 'demo-api', environment: 'lab' },
    timestamp: pino.stdTimeFunctions.isoTime,
    redact: { paths: REDACT_PATHS, censor: '[REDACTED]' },
    transport: { targets },
  });
}

export const logger = createLabLogger();
