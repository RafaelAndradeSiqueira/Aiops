import { pino, type Logger, type LoggerOptions } from 'pino';

/** Caminhos que nunca devem aparecer em logs. */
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

export function createLogger(opts: CreateLoggerOptions): Logger {
  return pino({
    name: opts.name,
    level: opts.level ?? process.env.LOG_LEVEL ?? 'info',
    base: { service: opts.name, ...opts.base },
    timestamp: pino.stdTimeFunctions.isoTime,
    redact: { paths: REDACT_PATHS, censor: '[REDACTED]' },
    ...(opts.transport ? { transport: opts.transport } : {}),
  });
}

/** Remove valores com aparência de segredo de textos livres antes de logar/armazenar. */
export function scrubSecrets(text: string): string {
  return text
    .replace(/(sk-or-[A-Za-z0-9-_]{8,})/g, '[REDACTED]')
    .replace(/(lsv2_[A-Za-z0-9_]{8,})/g, '[REDACTED]')
    .replace(/(gh[pousr]_[A-Za-z0-9]{20,})/g, '[REDACTED]')
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/-]+=*/gi, '$1[REDACTED]')
    .replace(/(postgres(?:ql)?:\/\/[^:\s]+:)[^@\s]+@/gi, '$1[REDACTED]@');
}

export type { Logger };
