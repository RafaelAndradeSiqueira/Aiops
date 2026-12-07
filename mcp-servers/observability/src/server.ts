import { assertServiceAllowed, allowedServices, defineTool, httpJson, McpServer, NotConfiguredError, ScopeError, windowFrom, z } from '@aiops/mcp-common';

export interface MetricsProvider {
  readonly name: string;
  instant(query: string, at?: Date): Promise<Array<{ labels: Record<string, string>; value: number }>>;
  range(query: string, start: Date, end: Date, stepSeconds: number): Promise<Array<{ labels: Record<string, string>; points: Array<[string, number]> }>>;
  parse(query: string): Promise<unknown>;
  baseUrl: string;
}

interface PromData<T> {
  resultType: string;
  result: T[];
}

export class PrometheusProvider implements MetricsProvider {
  readonly name = 'prometheus';
  constructor(
    readonly baseUrl: string,
    private readonly token?: string,
  ) {}

  private async request<T>(path: string, params: Record<string, string>, failure: string): Promise<T> {
    const url = new URL(path, this.baseUrl);

    for (const [name, value] of Object.entries(params)) url.searchParams.set(name, value);
    const response = await httpJson<{ status: string; data: T; error?: string }>(url.toString(), {
      headers: this.token ? { authorization: `Bearer ${this.token}` } : undefined,
    });

    if (response.status !== 'success') throw new Error(response.error ?? failure);

    return response.data;
  }

  async instant(query: string, at?: Date) {
    const data = await this.request<PromData<{ metric: Record<string, string>; value: [number, string] }>>(
      '/api/v1/query',
      { query, ...(at ? { time: toUnixSeconds(at) } : {}) },
      'Falha na consulta ao Prometheus',
    );

    return data.result.map((sample) => ({ labels: sample.metric, value: Number(sample.value[1]) }));
  }

  parse(query: string) {
    return this.request<unknown>('/api/v1/parse_query', { query }, 'Consulta PromQL inválida');
  }

  async range(query: string, start: Date, end: Date, stepSeconds: number) {
    const data = await this.request<PromData<{ metric: Record<string, string>; values: Array<[number, string]> }>>(
      '/api/v1/query_range',
      { query, start: toUnixSeconds(start), end: toUnixSeconds(end), step: `${stepSeconds}s` },
      'Falha na consulta ao Prometheus',
    );

    return data.result.map((series) => ({
      labels: series.metric,
      points: series.values.map(([timestamp, value]) => [new Date(timestamp * 1000).toISOString(), round(Number(value))] as [string, number]),
    }));
  }
}

const toUnixSeconds = (date: Date) => (date.getTime() / 1000).toString();
const round = (value: number) => (Number.isFinite(value) ? Math.round(value * 10_000) / 10_000 : value);

interface Matcher {
  name: string;
  type: string;
  value: string;
}

export function collectSelectors(node: unknown, selectors: Matcher[][] = []): Matcher[][] {
  if (Array.isArray(node)) {
    for (const child of node) collectSelectors(child, selectors);
  } else if (node && typeof node === 'object') {
    const record = node as Record<string, unknown>;

    if (Array.isArray(record.matchers)) selectors.push(record.matchers as Matcher[]);
    for (const [key, value] of Object.entries(record)) if (key !== 'matchers') collectSelectors(value, selectors);
  }

  return selectors;
}

export async function assertQueryScope(promql: string, provider: MetricsProvider) {
  const allowed = allowedServices();

  if (!allowed) return;
  const selectors = collectSelectors(await provider.parse(promql));

  if (selectors.length === 0) throw new ScopeError('A consulta deve conter ao menos um seletor de métrica filtrado por serviço');

  for (const matchers of selectors) {
    const scoped = matchers.some((matcher) => (matcher.name === 'job' || matcher.name === 'service') && matcher.type === '=' && allowed.has(matcher.value));

    if (!scoped) throw new ScopeError('Todo seletor deve filtrar por job="<serviço>" ou service="<serviço>" (igualdade exata) de um serviço desta organização');
  }
}

function summarize(points: Array<[string, number]>) {
  const values = points.map((point) => point[1]).filter((value) => Number.isFinite(value));

  if (values.length === 0) return { avg: null, max: null, min: null, last: null, samples: 0 };
  const sum = values.reduce((total, value) => total + value, 0);

  return {
    avg: round(sum / values.length),
    max: round(Math.max(...values)),
    min: round(Math.min(...values)),
    last: round(values[values.length - 1]!),
    samples: values.length,
  };
}

export function serviceQueries(job: string) {
  const selector = `job="${job}"`;

  return {
    request_rate_rps: `sum(rate(http_requests_total{${selector}}[1m]))`,
    error_rate_ratio: `sum(rate(http_requests_total{${selector},status=~"5.."}[1m])) / clamp_min(sum(rate(http_requests_total{${selector}}[1m])), 0.001)`,
    p95_latency_seconds: `histogram_quantile(0.95, sum by (le) (rate(http_request_duration_seconds_bucket{${selector}}[1m])))`,
    cpu_cores: `sum(rate(process_cpu_seconds_total{${selector}}[1m]))`,
    memory_rss_bytes: `sum(process_resident_memory_bytes{${selector}})`,
    event_loop_lag_p99_seconds: `max(nodejs_eventloop_lag_p99_seconds{${selector}})`,
  };
}

export function createObservabilityServer(env: NodeJS.ProcessEnv = process.env, provider?: MetricsProvider): McpServer {
  const server = new McpServer({ name: 'aiops-observability', version: '0.1.0' });

  const getProvider = (): MetricsProvider => {
    if (provider) return provider;
    if (!env.PROMETHEUS_URL) throw new NotConfiguredError('Integração Prometheus não configurada (PROMETHEUS_URL ausente)');

    return new PrometheusProvider(env.PROMETHEUS_URL, env.PROMETHEUS_TOKEN);
  };

  const ref = (metrics: MetricsProvider, query: string) => `${metrics.baseUrl.replace(/\/$/, '')}/graph?g0.expr=${encodeURIComponent(query)}`;

  defineTool(server, 'observability', 'prometheus', {
    name: 'query_metrics',
    title: 'Consultar métricas (PromQL)',
    description:
      'Executa uma consulta PromQL somente leitura. Com rangeMinutes retorna série temporal resumida; sem, retorna valor instantâneo. A consulta deve filtrar por job="<serviço>".',
    input: {
      promql: z.string().min(3).max(1000),
      rangeMinutes: z.number().int().min(1).max(1440).optional(),
      stepSeconds: z.number().int().min(5).max(3600).optional(),
      end: z.string().datetime().optional(),
    },
    handler: async ({ promql, rangeMinutes, stepSeconds, end }) => {
      const metrics = getProvider();

      await assertQueryScope(promql, metrics);

      if (!rangeMinutes) {
        const result = await metrics.instant(promql, end ? new Date(end) : undefined);

        return { provider: metrics.name, resource: 'query', sourceReference: ref(metrics, promql), data: { query: promql, result: result.slice(0, 50) } };
      }

      const { start, end: windowEnd } = windowFrom({ minutesAgo: rangeMinutes, end }, rangeMinutes);
      const step = stepSeconds ?? Math.max(15, Math.ceil((rangeMinutes * 60) / 60));
      const series = await metrics.range(promql, start, windowEnd, step);

      return {
        provider: metrics.name,
        resource: 'query_range',
        sourceReference: ref(metrics, promql),
        data: {
          query: promql,
          window: { start: start.toISOString(), end: windowEnd.toISOString(), stepSeconds: step },
          series: series.slice(0, 20).map((entry) => ({ labels: entry.labels, summary: summarize(entry.points), points: entry.points.slice(-30) })),
        },
      };
    },
  });

  defineTool(server, 'observability', 'prometheus', {
    name: 'get_service_metrics',
    title: 'Métricas RED do serviço',
    description:
      'Retorna taxa de requisições, taxa de erro 5xx, latência p95, CPU, memória e lag do event loop do serviço na janela, além de detalhamento por rota.',
    input: { service: z.string().min(1).max(100), windowMinutes: z.number().int().min(1).max(1440).default(15) },
    handler: async ({ service, windowMinutes }) => {
      assertServiceAllowed(service);
      const metrics = getProvider();
      const { start, end } = windowFrom({ minutesAgo: windowMinutes });
      const step = Math.max(15, Math.ceil((windowMinutes * 60) / 40));
      const queries = serviceQueries(service);
      const entries = await Promise.all(
        Object.entries(queries).map(async ([name, query]) => {
          const series = await metrics.range(query, start, end, step);

          return [name, summarize(series[0]?.points ?? [])] as const;
        }),
      );
      const byRoute = await metrics.instant(
        `sum by (route, status) (rate(http_requests_total{job="${service}",status=~"5..|4.."}[${Math.min(windowMinutes, 60)}m]))`,
      );
      const latencyByRoute = await metrics.instant(
        `histogram_quantile(0.95, sum by (le, route) (rate(http_request_duration_seconds_bucket{job="${service}"}[5m])))`,
      );

      return {
        provider: metrics.name,
        resource: `service:${service}`,
        sourceReference: ref(metrics, queries.error_rate_ratio),
        data: {
          service,
          window: { start: start.toISOString(), end: end.toISOString() },
          metrics: Object.fromEntries(entries),
          errorsByRoute: byRoute.filter((entry) => entry.value > 0).map((entry) => ({ ...entry.labels, ratePerSecond: round(entry.value) })),
          p95LatencyByRouteSeconds: latencyByRoute
            .filter((entry) => Number.isFinite(entry.value) && !String(entry.labels.route).startsWith('/lab'))
            .map((entry) => ({ route: entry.labels.route, p95: round(entry.value) })),
        },
      };
    },
  });

  defineTool(server, 'observability', 'prometheus', {
    name: 'compare_metric_windows',
    title: 'Comparar janelas de métricas',
    description:
      'Compara uma consulta PromQL entre a janela atual e uma janela de referência anterior (baseline). Útil para detectar anomalias e mudanças após o início do incidente.',
    input: {
      promql: z.string().min(3).max(1000),
      windowMinutes: z.number().int().min(1).max(720).default(10),
      baselineOffsetMinutes: z.number().int().min(5).max(10080).default(60),
    },
    handler: async ({ promql, windowMinutes, baselineOffsetMinutes }) => {
      const metrics = getProvider();

      await assertQueryScope(promql, metrics);
      const now = new Date();
      const currentStart = new Date(now.getTime() - windowMinutes * 60_000);
      const baseEnd = new Date(now.getTime() - baselineOffsetMinutes * 60_000);
      const baseStart = new Date(baseEnd.getTime() - windowMinutes * 60_000);
      const step = Math.max(15, Math.ceil((windowMinutes * 60) / 30));
      const [recent, base] = await Promise.all([metrics.range(promql, currentStart, now, step), metrics.range(promql, baseStart, baseEnd, step)]);
      const current = summarize(recent[0]?.points ?? []);
      const baseline = summarize(base[0]?.points ?? []);
      const changePct =
        current.avg !== null && baseline.avg !== null && baseline.avg !== 0 ? round(((current.avg - baseline.avg) / Math.abs(baseline.avg)) * 100) : null;

      return {
        provider: metrics.name,
        resource: 'compare_windows',
        sourceReference: ref(metrics, promql),
        data: {
          query: promql,
          current: { start: currentStart.toISOString(), end: now.toISOString(), ...current },
          baseline: { start: baseStart.toISOString(), end: baseEnd.toISOString(), ...baseline },
          changePct,
          note: baseline.samples === 0 ? 'Sem dados na janela de referência (serviço pode não existir nesse período)' : undefined,
        },
      };
    },
  });

  defineTool(server, 'observability', 'prometheus', {
    name: 'get_service_availability',
    title: 'Disponibilidade do serviço',
    description: 'Retorna se o alvo está sendo coletado (up) e a razão de sucesso (respostas não-5xx) na janela.',
    input: { service: z.string().min(1).max(100), windowMinutes: z.number().int().min(1).max(1440).default(15) },
    handler: async ({ service, windowMinutes }) => {
      assertServiceAllowed(service);
      const metrics = getProvider();
      const availability = await metrics.instant(`avg_over_time(up{job="${service}"}[${windowMinutes}m])`);
      const success = await metrics.instant(
        `1 - (sum(increase(http_requests_total{job="${service}",status=~"5.."}[${windowMinutes}m])) / clamp_min(sum(increase(http_requests_total{job="${service}"}[${windowMinutes}m])), 1))`,
      );

      return {
        provider: metrics.name,
        resource: `availability:${service}`,
        sourceReference: ref(metrics, `up{job="${service}"}`),
        data: {
          service,
          windowMinutes,
          scrapeUpRatio: availability[0] ? round(availability[0].value) : null,
          successRatio: success[0] ? round(success[0].value) : null,
        },
      };
    },
  });

  return server;
}
