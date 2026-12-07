import { pino, type Logger, type LoggerOptions } from 'pino';

export const REDACT_PATHS = [
  'password',
  'passwordHash',
  'token',
  'accessToken',
  'apiKey',
  'secret',
  'secrets',
  'credentials',
  'authorization',
  '*.password',
  '*.passwordHash',
  '*.token',
  '*.accessToken',
  '*.apiKey',
  '*.secret',
  '*.secrets',
  '*.credentials',
  'req.headers.authorization',
  'req.headers.cookie',
  'headers.authorization',
  'config.secrets',
];

export interface CreateLoggerOptions {
  name: string;
  level?: string;
  base?: Record<string, unknown>;
  transport?: LoggerOptions['transport'];
}

export function createLogger(options: CreateLoggerOptions): Logger {
  return pino({
    name: options.name,
    level: options.level ?? process.env.LOG_LEVEL ?? 'info',
    base: { service: options.name, ...options.base },
    timestamp: pino.stdTimeFunctions.isoTime,
    redact: { paths: REDACT_PATHS, censor: '[REDACTED]' },
    ...(options.transport ? { transport: options.transport } : {}),
  });
}

export function scrubSecrets(text: string): string {
  return text
    .replace(/(sk-or-[A-Za-z0-9-_]{8,})/g, '[REDACTED]')
    .replace(/(lsv2_[A-Za-z0-9_]{8,})/g, '[REDACTED]')
    .replace(/(gh[pousr]_[A-Za-z0-9]{20,})/g, '[REDACTED]')
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/-]+=*/gi, '$1[REDACTED]')
    .replace(/(postgres(?:ql)?:\/\/[^:\s]+:)[^@\s]+@/gi, '$1[REDACTED]@');
}

export type { Logger };
