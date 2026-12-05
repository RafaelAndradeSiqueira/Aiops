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

/** Erro de configuração (integração não conectada). */
export class NotConfiguredError extends Error {}
/** Erro de autorização de escopo (ex.: serviço fora da allowlist da organização). */
export class ScopeError extends Error {}

const MAX_TEXT = 14_000;

/** Auditoria em stderr (stdout é reservado ao protocolo MCP). */
export function audit(server: string, event: Record<string, unknown>) {
  process.stderr.write(`${JSON.stringify({ audit: true, mcp: server, at: new Date().toISOString(), ...event })}\n`);
}

export interface ToolDefinition<S extends z.ZodRawShape> {
  name: string;
  title: string;
  description: string;
  input: S;
  timeoutMs?: number;
  handler: (args: z.infer<z.ZodObject<S>>) => Promise<Omit<Envelope, 'status'> & { status?: ToolStatus }>;
}

/**
 * Registra uma ferramenta com: validação de entrada (Zod), timeout, envelope de
 * saída consistente, tratamento de erros e auditoria. Erros nunca vazam stack/segredos.
 */
export function defineTool<S extends z.ZodRawShape>(server: McpServer, serverName: string, provider: string, def: ToolDefinition<S>) {
  const timeoutMs = def.timeoutMs ?? 15_000;
  // A tipagem genérica do SDK com shapes dinâmicos é complexa; validamos por conta própria abaixo.
  const register = server.registerTool.bind(server) as unknown as (
    name: string,
    config: Record<string, unknown>,
    cb: (args: Record<string, unknown>) => Promise<unknown>,
  ) => void;
  register(
    def.name,
    { title: def.title, description: def.description, inputSchema: def.input, outputSchema: envelopeShape },
    async (rawArgs: Record<string, unknown>) => {
      const started = Date.now();
      let envelope: Envelope;
      const parsed = z.object(def.input).safeParse(rawArgs);
      if (!parsed.success) {
        envelope = errorEnvelope(provider, def.name, `Argumentos inválidos: ${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`);
      } else {
        try {
          const result = await withTimeout(def.handler(parsed.data as z.infer<z.ZodObject<S>>), timeoutMs, def.name);
          envelope = { status: 'ok', ...result } as Envelope;
        } catch (err) {
          if (err instanceof NotConfiguredError) {
            envelope = { status: 'not_configured', provider, resource: def.name, sourceReference: '', data: null, message: err.message };
          } else {
            envelope = errorEnvelope(provider, def.name, sanitizeError(err));
          }
        }
      }
      audit(serverName, { tool: def.name, status: envelope.status, durationMs: Date.now() - started });
      return toResult(envelope);
    },
  );
}

function errorEnvelope(provider: string, resource: string, message: string): Envelope {
  return { status: 'error', provider, resource, sourceReference: '', data: null, message };
}

export function toResult(envelope: Envelope) {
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
  const s = JSON.stringify(data);
  if (s.length <= MAX_TEXT - 500) return data;
  if (Array.isArray(data)) {
    const out: unknown[] = [];
    let size = 2;
    for (const item of data) {
      const len = JSON.stringify(item).length + 1;
      if (size + len > MAX_TEXT - 800) break;
      out.push(item);
      size += len;
    }
    return { items: out, truncated: true, originalCount: data.length };
  }
  if (data && typeof data === 'object') {
    const obj: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(data)) obj[k] = truncateData(v);
    const again = JSON.stringify(obj);
    if (again.length <= MAX_TEXT - 500) return obj;
  }
  return { preview: s.slice(0, MAX_TEXT - 800), truncated: true };
}

export function sanitizeError(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err);
  return msg
    .replace(/(Bearer\s+)[^\s"]+/gi, '$1[REDACTED]')
    .replace(/(postgres(?:ql)?:\/\/[^:\s]+:)[^@\s]+@/gi, '$1[REDACTED]@')
    .slice(0, 500);
}

export async function withTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      p,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Timeout de ${ms}ms em ${label}`)), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function httpJson<T = unknown>(
  url: string,
  opts: { method?: string; headers?: Record<string, string>; body?: unknown; timeoutMs?: number } = {},
): Promise<T> {
  const res = await fetch(url, {
    method: opts.method ?? 'GET',
    headers: { accept: 'application/json', ...(opts.body ? { 'content-type': 'application/json' } : {}), ...opts.headers },
    body: opts.body ? JSON.stringify(opts.body) : undefined,
    signal: AbortSignal.timeout(opts.timeoutMs ?? 10_000),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} de ${new URL(url).host}: ${text.slice(0, 300)}`);
  return (text ? JSON.parse(text) : null) as T;
}

/** Lista de serviços permitidos para a organização desta sessão (isolamento multi-tenant). */
export function allowedServices(): Set<string> | null {
  const raw = process.env.ALLOWED_SERVICES;
  if (!raw) return null;
  return new Set(
    raw
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
  );
}

export function assertServiceAllowed(service: string) {
  const allowed = allowedServices();
  if (allowed && !allowed.has(service)) throw new ScopeError(`Serviço "${service}" fora do escopo desta organização`);
}

export function windowFrom(args: { minutesAgo?: number | undefined; start?: string | undefined; end?: string | undefined }, defaultMinutes = 30) {
  const end = args.end ? new Date(args.end) : new Date();
  const start = args.start ? new Date(args.start) : new Date(end.getTime() - (args.minutesAgo ?? defaultMinutes) * 60_000);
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
