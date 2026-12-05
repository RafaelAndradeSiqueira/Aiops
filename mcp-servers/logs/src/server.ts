import { assertServiceAllowed, defineTool, httpJson, McpServer, NotConfiguredError, windowFrom, z } from '@aiops/mcp-common';

export interface LogLine {
  timestamp: string;
  level: string;
  message: string;
  labels: Record<string, string>;
  fields: Record<string, unknown>;
}

/** Adaptador de logs: isola os agentes do Loki. */
export interface LogsProvider {
  readonly name: string;
  readonly baseUrl: string;
  query(params: {
    service: string;
    contains?: string;
    level?: string;
    start: Date;
    end: Date;
    limit: number;
    direction?: 'backward' | 'forward';
  }): Promise<LogLine[]>;
}

const LEVELS: Record<string, string> = { '10': 'trace', '20': 'debug', '30': 'info', '40': 'warn', '50': 'error', '60': 'fatal' };
const MAX_FIELD = 1500;

export class LokiProvider implements LogsProvider {
  readonly name = 'loki';
  constructor(
    readonly baseUrl: string,
    private readonly tenant?: string,
  ) {}

  async query(p: { service: string; contains?: string; level?: string; start: Date; end: Date; limit: number; direction?: 'backward' | 'forward' }) {
    const selector = [`service="${escape(p.service)}"`];
    if (p.level) selector.push(`level="${escape(p.level)}"`);
    let logql = `{${selector.join(',')}}`;
    if (p.contains) logql += ` |= "${escape(p.contains)}"`;
    const url = new URL('/loki/api/v1/query_range', this.baseUrl);
    url.searchParams.set('query', logql);
    url.searchParams.set('start', `${p.start.getTime()}000000`);
    url.searchParams.set('end', `${p.end.getTime()}000000`);
    url.searchParams.set('limit', String(p.limit));
    url.searchParams.set('direction', p.direction ?? 'backward');
    const res = await httpJson<{ data: { result: Array<{ stream: Record<string, string>; values: Array<[string, string]> }> } }>(url.toString(), {
      headers: this.tenant ? { 'X-Scope-OrgID': this.tenant } : undefined,
    });
    const lines: LogLine[] = [];
    for (const s of res.data.result) {
      for (const [ns, raw] of s.values) lines.push(parseLine(ns, raw, s.stream));
    }
    lines.sort((a, b) => (a.timestamp < b.timestamp ? 1 : -1));
    return lines.slice(0, p.limit);
  }
}

function escape(v: string) {
  return v.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

function clip(v: unknown): unknown {
  if (typeof v === 'string') return v.length > MAX_FIELD ? `${v.slice(0, MAX_FIELD)}…` : v;
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, clip(x)]));
  return v;
}

export function parseLine(ns: string, raw: string, stream: Record<string, string>): LogLine {
  const timestamp = new Date(Number(BigInt(ns) / 1_000_000n)).toISOString();
  let fields: Record<string, unknown> = {};
  let message = raw;
  try {
    const obj = JSON.parse(raw) as Record<string, unknown>;
    message = typeof obj.msg === 'string' ? obj.msg : raw;
    const { msg: _m, time: _t, level: _l, ...rest } = obj;
    fields = clip(rest) as Record<string, unknown>;
  } catch {
    /* linha não-JSON */
  }
  const level = stream.level ?? stream.detected_level ?? 'unknown';
  return {
    timestamp,
    level: LEVELS[level] ?? level,
    message: String(clip(message)),
    labels: { service: stream.service ?? '', environment: stream.environment ?? '' },
    fields,
  };
}

/** Normaliza mensagens para agrupamento (remove números, ids, durações). */
export function fingerprint(message: string): string {
  return message
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '<uuid>')
    .replace(/\b\d+(\.\d+)?(ms|s)?\b/g, '<n>')
    .slice(0, 200);
}

export function createLogsServer(env: NodeJS.ProcessEnv = process.env, provider?: LogsProvider): McpServer {
  const server = new McpServer({ name: 'aiops-logs', version: '0.1.0' });
  const getProvider = (): LogsProvider => {
    if (provider) return provider;
    if (!env.LOKI_URL) throw new NotConfiguredError('Integração Loki não configurada (LOKI_URL ausente)');
    return new LokiProvider(env.LOKI_URL, env.LOKI_TENANT);
  };
  const exploreRef = (p: LogsProvider, service: string, start: Date, end: Date) =>
    `${p.baseUrl.replace(/\/$/, '')}/loki/api/v1/query_range?query=${encodeURIComponent(`{service="${service}"}`)}&start=${start.toISOString()}&end=${end.toISOString()}`;

  defineTool(server, 'logs', 'loki', {
    name: 'search_logs',
    title: 'Pesquisar logs',
    description: 'Pesquisa logs estruturados do serviço por texto e/ou nível em uma janela de tempo. Retorna as linhas mais recentes primeiro.',
    input: {
      service: z.string().min(1).max(100),
      contains: z.string().max(200).optional(),
      level: z.enum(['error', 'warn', 'info', 'debug', 'fatal']).optional(),
      minutesAgo: z.number().int().min(1).max(10080).optional(),
      start: z.string().datetime().optional(),
      end: z.string().datetime().optional(),
      limit: z.number().int().min(1).max(200).default(50),
    },
    handler: async (a) => {
      assertServiceAllowed(a.service);
      const p = getProvider();
      const { start, end } = windowFrom(a, 30);
      const lines = await p.query({ service: a.service, contains: a.contains, level: a.level, start, end, limit: a.limit });
      return {
        provider: p.name,
        resource: `logs:${a.service}`,
        sourceReference: exploreRef(p, a.service, start, end),
        data: { window: { start: start.toISOString(), end: end.toISOString() }, count: lines.length, lines },
      };
    },
  });

  defineTool(server, 'logs', 'loki', {
    name: 'get_log_context',
    title: 'Contexto ao redor de um instante',
    description: 'Retorna logs do serviço em torno de um timestamp (antes e depois), para entender a sequência de eventos.',
    input: {
      service: z.string().min(1).max(100),
      timestamp: z.string().datetime(),
      beforeSeconds: z.number().int().min(1).max(3600).default(60),
      afterSeconds: z.number().int().min(0).max(3600).default(30),
      limit: z.number().int().min(1).max(200).default(60),
    },
    handler: async (a) => {
      assertServiceAllowed(a.service);
      const p = getProvider();
      const t = new Date(a.timestamp).getTime();
      const start = new Date(t - a.beforeSeconds * 1000);
      const end = new Date(t + Math.max(a.afterSeconds, 1) * 1000);
      const lines = await p.query({ service: a.service, start, end, limit: a.limit, direction: 'forward' });
      lines.sort((x, y) => (x.timestamp < y.timestamp ? -1 : 1));
      return { provider: p.name, resource: `logs:${a.service}`, sourceReference: exploreRef(p, a.service, start, end), data: { around: a.timestamp, lines } };
    },
  });

  defineTool(server, 'logs', 'loki', {
    name: 'aggregate_errors',
    title: 'Agrupar erros',
    description:
      'Agrupa logs de erro do serviço por mensagem normalizada: contagem, primeira/última ocorrência, rota e uma stack trace de exemplo. Também compara com a janela anterior de mesmo tamanho.',
    input: { service: z.string().min(1).max(100), windowMinutes: z.number().int().min(1).max(1440).default(15) },
    timeoutMs: 20_000,
    handler: async ({ service, windowMinutes }) => {
      assertServiceAllowed(service);
      const p = getProvider();
      const end = new Date();
      const start = new Date(end.getTime() - windowMinutes * 60_000);
      const prevStart = new Date(start.getTime() - windowMinutes * 60_000);
      const [cur, prev] = await Promise.all([
        p.query({ service, level: 'error', start, end, limit: 1000 }),
        p.query({ service, level: 'error', start: prevStart, end: start, limit: 1000 }),
      ]);
      const prevCounts = new Map<string, number>();
      for (const l of prev) prevCounts.set(fingerprint(l.message), (prevCounts.get(fingerprint(l.message)) ?? 0) + 1);
      const groups = new Map<
        string,
        {
          fingerprint: string;
          count: number;
          firstSeen: string;
          lastSeen: string;
          sampleMessage: string;
          routes: Set<string>;
          sampleStack?: string;
          errorType?: string;
          errorCode?: string;
        }
      >();
      for (const l of cur) {
        const fp = fingerprint(l.message);
        const g = groups.get(fp) ?? {
          fingerprint: fp,
          count: 0,
          firstSeen: l.timestamp,
          lastSeen: l.timestamp,
          sampleMessage: l.message,
          routes: new Set<string>(),
        };
        g.count += 1;
        if (l.timestamp < g.firstSeen) g.firstSeen = l.timestamp;
        if (l.timestamp > g.lastSeen) g.lastSeen = l.timestamp;
        const http = l.fields.http as { route?: string } | undefined;
        if (http?.route) g.routes.add(http.route);
        const error = l.fields.error as { stack?: string; type?: string; code?: string } | undefined;
        if (error?.stack && !g.sampleStack) g.sampleStack = String(error.stack).split('\n').slice(0, 8).join('\n');
        if (error?.type) g.errorType = error.type;
        if (error?.code) g.errorCode = error.code;
        groups.set(fp, g);
      }
      const result = [...groups.values()]
        .sort((a, b) => b.count - a.count)
        .slice(0, 15)
        .map((g) => ({ ...g, routes: [...g.routes], previousWindowCount: prevCounts.get(g.fingerprint) ?? 0 }));
      return {
        provider: p.name,
        resource: `errors:${service}`,
        sourceReference: exploreRef(p, service, start, end),
        data: {
          window: { start: start.toISOString(), end: end.toISOString() },
          totalErrors: cur.length,
          previousWindowTotalErrors: prev.length,
          groups: result,
        },
      };
    },
  });

  return server;
}
