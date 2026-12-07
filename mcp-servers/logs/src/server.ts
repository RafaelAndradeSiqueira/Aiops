import { assertServiceAllowed, defineTool, httpJson, McpServer, NotConfiguredError, windowFrom, z } from '@aiops/mcp-common';

export interface LogLine {
  timestamp: string;
  level: string;
  message: string;
  labels: Record<string, string>;
  fields: Record<string, unknown>;
}

export interface LogQuery {
  service: string;
  contains?: string;
  level?: string;
  start: Date;
  end: Date;
  limit: number;
  direction?: 'backward' | 'forward';
}

export interface LogsProvider {
  readonly name: string;
  readonly baseUrl: string;
  query(filter: LogQuery): Promise<LogLine[]>;
}

const LEVELS: Record<string, string> = { '10': 'trace', '20': 'debug', '30': 'info', '40': 'warn', '50': 'error', '60': 'fatal' };
const MAX_FIELD = 1500;

export class LokiProvider implements LogsProvider {
  readonly name = 'loki';
  constructor(
    readonly baseUrl: string,
    private readonly tenant?: string,
  ) {}

  async query(filter: LogQuery) {
    const selector = [`service="${escape(filter.service)}"`];

    if (filter.level) selector.push(`level="${escape(filter.level)}"`);
    let logql = `{${selector.join(',')}}`;

    if (filter.contains) logql += ` |= "${escape(filter.contains)}"`;
    const url = new URL('/loki/api/v1/query_range', this.baseUrl);

    url.searchParams.set('query', logql);
    url.searchParams.set('start', `${filter.start.getTime()}000000`);
    url.searchParams.set('end', `${filter.end.getTime()}000000`);
    url.searchParams.set('limit', String(filter.limit));
    url.searchParams.set('direction', filter.direction ?? 'backward');
    const response = await httpJson<{ data: { result: Array<{ stream: Record<string, string>; values: Array<[string, string]> }> } }>(url.toString(), {
      headers: this.tenant ? { 'X-Scope-OrgID': this.tenant } : undefined,
    });
    const lines: LogLine[] = [];

    for (const streamResult of response.data.result) {
      for (const [timestampNs, raw] of streamResult.values) lines.push(parseLine(timestampNs, raw, streamResult.stream));
    }

    lines.sort((left, right) => (left.timestamp < right.timestamp ? 1 : -1));

    return lines.slice(0, filter.limit);
  }
}

function escape(value: string) {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

function clip(value: unknown): unknown {
  if (typeof value === 'string') return value.length > MAX_FIELD ? `${value.slice(0, MAX_FIELD)}…` : value;
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, nested]) => [key, clip(nested)]));

  return value;
}

export function parseLine(timestampNs: string, raw: string, stream: Record<string, string>): LogLine {
  const timestamp = new Date(Number(BigInt(timestampNs) / 1_000_000n)).toISOString();
  let fields: Record<string, unknown> = {};
  let message = raw;

  try {
    const payload = JSON.parse(raw) as Record<string, unknown>;

    message = typeof payload.msg === 'string' ? payload.msg : raw;
    const { msg: _m, time: _t, level: _l, ...rest } = payload;

    fields = clip(rest) as Record<string, unknown>;
  } catch {}

  const level = stream.level ?? stream.detected_level ?? 'unknown';

  return {
    timestamp,
    level: LEVELS[level] ?? level,
    message: String(clip(message)),
    labels: { service: stream.service ?? '', environment: stream.environment ?? '' },
    fields,
  };
}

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

  const exploreRef = (logSource: LogsProvider, service: string, start: Date, end: Date) =>
    `${logSource.baseUrl.replace(/\/$/, '')}/loki/api/v1/query_range?query=${encodeURIComponent(`{service="${service}"}`)}&start=${start.toISOString()}&end=${end.toISOString()}`;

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
    handler: async (input) => {
      assertServiceAllowed(input.service);
      const logSource = getProvider();
      const { start, end } = windowFrom(input, 30);
      const lines = await logSource.query({ service: input.service, contains: input.contains, level: input.level, start, end, limit: input.limit });

      return {
        provider: logSource.name,
        resource: `logs:${input.service}`,
        sourceReference: exploreRef(logSource, input.service, start, end),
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
    handler: async (input) => {
      assertServiceAllowed(input.service);
      const logSource = getProvider();
      const targetTime = new Date(input.timestamp).getTime();
      const start = new Date(targetTime - input.beforeSeconds * 1000);
      const end = new Date(targetTime + Math.max(input.afterSeconds, 1) * 1000);
      const lines = await logSource.query({ service: input.service, start, end, limit: input.limit, direction: 'forward' });

      lines.sort((left, right) => (left.timestamp < right.timestamp ? -1 : 1));

      return {
        provider: logSource.name,
        resource: `logs:${input.service}`,
        sourceReference: exploreRef(logSource, input.service, start, end),
        data: { around: input.timestamp, lines },
      };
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
      const logSource = getProvider();
      const end = new Date();
      const start = new Date(end.getTime() - windowMinutes * 60_000);
      const previousStart = new Date(start.getTime() - windowMinutes * 60_000);
      const [current, previous] = await Promise.all([
        logSource.query({ service, level: 'error', start, end, limit: 1000 }),
        logSource.query({ service, level: 'error', start: previousStart, end: start, limit: 1000 }),
      ]);
      const previousCounts = new Map<string, number>();

      for (const line of previous) previousCounts.set(fingerprint(line.message), (previousCounts.get(fingerprint(line.message)) ?? 0) + 1);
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

      for (const line of current) {
        const messageFingerprint = fingerprint(line.message);
        const group = groups.get(messageFingerprint) ?? {
          fingerprint: messageFingerprint,
          count: 0,
          firstSeen: line.timestamp,
          lastSeen: line.timestamp,
          sampleMessage: line.message,
          routes: new Set<string>(),
        };

        group.count += 1;
        if (line.timestamp < group.firstSeen) group.firstSeen = line.timestamp;
        if (line.timestamp > group.lastSeen) group.lastSeen = line.timestamp;
        const http = line.fields.http as { route?: string } | undefined;

        if (http?.route) group.routes.add(http.route);
        const error = line.fields.error as { stack?: string; type?: string; code?: string } | undefined;

        if (error?.stack && !group.sampleStack) group.sampleStack = String(error.stack).split('\n').slice(0, 8).join('\n');
        if (error?.type) group.errorType = error.type;
        if (error?.code) group.errorCode = error.code;
        groups.set(messageFingerprint, group);
      }

      const result = [...groups.values()]
        .sort((left, right) => right.count - left.count)
        .slice(0, 15)
        .map((group) => ({ ...group, routes: [...group.routes], previousWindowCount: previousCounts.get(group.fingerprint) ?? 0 }));

      return {
        provider: logSource.name,
        resource: `errors:${service}`,
        sourceReference: exploreRef(logSource, service, start, end),
        data: {
          window: { start: start.toISOString(), end: end.toISOString() },
          totalErrors: current.length,
          previousWindowTotalErrors: previous.length,
          groups: result,
        },
      };
    },
  });

  return server;
}
