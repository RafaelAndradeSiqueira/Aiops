import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

export { McpServer, z };

export type ToolStatus = 'ok' | 'not_configured' | 'error';

export interface Envelope<T = unknown> {
  status: ToolStatus;
  provider: string;
  resource: string;
  sourceReference: string;
  data: T | null;
  message?: string;
}

export const envelopeShape = {
  status: z.enum(['ok', 'not_configured', 'error']),
  provider: z.string(),
  resource: z.string(),
  sourceReference: z.string(),
  data: z.unknown(),
  message: z.string().optional(),
};

export class NotConfiguredError extends Error {}
export class ScopeError extends Error {}

const MAX_TEXT = 14_000;

export function audit(server: string, event: Record<string, unknown>) {
  process.stderr.write(`${JSON.stringify({ audit: true, mcp: server, at: new Date().toISOString(), ...event })}\n`);
}

export interface ToolDefinition<S extends z.ZodRawShape> {
  name: string;
  title: string;
  description: string;
  input: S;
  timeoutMs?: number;
  handler: (input: z.infer<z.ZodObject<S>>) => Promise<Omit<Envelope, 'status'> & { status?: ToolStatus }>;
}

export function defineTool<S extends z.ZodRawShape>(server: McpServer, serverName: string, provider: string, definition: ToolDefinition<S>) {
  const timeoutMs = definition.timeoutMs ?? 15_000;
  const register = server.registerTool.bind(server) as unknown as (
    name: string,
    config: Record<string, unknown>,
    callback: (toolArguments: Record<string, unknown>) => Promise<unknown>,
  ) => void;

  register(
    definition.name,
    { title: definition.title, description: definition.description, inputSchema: definition.input, outputSchema: envelopeShape },
    async (rawArgs: Record<string, unknown>) => {
      const startedAt = Date.now();
      let envelope: Envelope;
      const parsed = z.object(definition.input).safeParse(rawArgs);

      if (!parsed.success) {
        envelope = errorEnvelope(
          provider,
          definition.name,
          `Argumentos inválidos: ${parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; ')}`,
        );
      } else {
        try {
          const result = await withTimeout(definition.handler(parsed.data as z.infer<z.ZodObject<S>>), timeoutMs, definition.name);

          envelope = { status: 'ok', ...result } as Envelope;
        } catch (handlerError) {
          if (handlerError instanceof NotConfiguredError) {
            envelope = { status: 'not_configured', provider, resource: definition.name, sourceReference: '', data: null, message: handlerError.message };
          } else {
            envelope = errorEnvelope(provider, definition.name, sanitizeError(handlerError));
          }
        }
      }

      audit(serverName, { tool: definition.name, status: envelope.status, durationMs: Date.now() - startedAt });

      return toResult(envelope);
    },
  );
}

function errorEnvelope(provider: string, resource: string, message: string): Envelope {
  return { status: 'error', provider, resource, sourceReference: '', data: null, message };
}

function toResult(envelope: Envelope) {
  let text = JSON.stringify(envelope);

  if (text.length > MAX_TEXT) {
    text = JSON.stringify({ ...envelope, data: truncateData(envelope.data), message: 'resultado truncado por tamanho' });
  }

  const structured = JSON.parse(text) as Envelope;

  return {
    content: [{ type: 'text' as const, text }],
    structuredContent: structured as unknown as Record<string, unknown>,
    isError: envelope.status === 'error',
  };
}

function truncateData(data: unknown): unknown {
  const serialized = JSON.stringify(data);

  if (serialized.length <= MAX_TEXT - 500) return data;

  if (Array.isArray(data)) {
    const truncated: unknown[] = [];
    let size = 2;

    for (const item of data) {
      const len = JSON.stringify(item).length + 1;

      if (size + len > MAX_TEXT - 800) break;
      truncated.push(item);
      size += len;
    }

    return { items: truncated, truncated: true, originalCount: data.length };
  }

  if (data && typeof data === 'object') {
    const truncated: Record<string, unknown> = {};

    for (const [key, value] of Object.entries(data)) truncated[key] = truncateData(value);
    const again = JSON.stringify(truncated);

    if (again.length <= MAX_TEXT - 500) return truncated;
  }

  return { preview: serialized.slice(0, MAX_TEXT - 800), truncated: true };
}

function sanitizeError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);

  return message
    .replace(/(Bearer\s+)[^\s"]+/gi, '$1[REDACTED]')
    .replace(/(postgres(?:ql)?:\/\/[^:\s]+:)[^@\s]+@/gi, '$1[REDACTED]@')
    .slice(0, 500);
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;

  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Timeout de ${timeoutMs}ms em ${label}`)), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function httpJson<T = unknown>(
  url: string,
  options: { method?: string; headers?: Record<string, string>; body?: unknown; timeoutMs?: number } = {},
): Promise<T> {
  const response = await fetch(url, {
    method: options.method ?? 'GET',
    headers: { accept: 'application/json', ...(options.body ? { 'content-type': 'application/json' } : {}), ...options.headers },
    body: options.body ? JSON.stringify(options.body) : undefined,
    signal: AbortSignal.timeout(options.timeoutMs ?? 10_000),
  });
  const text = await response.text();

  if (!response.ok) throw new Error(`HTTP ${response.status} de ${new URL(url).host}: ${text.slice(0, 300)}`);

  return (text ? JSON.parse(text) : null) as T;
}

export function allowedServices(): Set<string> | null {
  const configured = process.env.ALLOWED_SERVICES;

  if (!configured) return null;

  return new Set(
    configured
      .split(',')
      .map((service) => service.trim())
      .filter(Boolean),
  );
}

export function assertServiceAllowed(service: string) {
  const allowed = allowedServices();

  if (allowed && !allowed.has(service)) throw new ScopeError(`Serviço "${service}" fora do escopo desta organização`);
}

export function windowFrom(range: { minutesAgo?: number | undefined; start?: string | undefined; end?: string | undefined }, defaultMinutes = 30) {
  const end = range.end ? new Date(range.end) : new Date();
  const start = range.start ? new Date(range.start) : new Date(end.getTime() - (range.minutesAgo ?? defaultMinutes) * 60_000);

  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) throw new Error('Datas inválidas (use ISO-8601)');
  if (end.getTime() - start.getTime() > 7 * 24 * 3600_000) throw new Error('Janela máxima é de 7 dias');
  if (start >= end) throw new Error('start deve ser anterior a end');

  return { start, end };
}

export async function runStdio(server: McpServer, name: string) {
  const transport = new StdioServerTransport();

  await server.connect(transport);
  audit(name, { event: 'started' });
}
