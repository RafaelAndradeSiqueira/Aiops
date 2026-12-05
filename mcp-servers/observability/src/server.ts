import { assertServiceAllowed, allowedServices, defineTool, httpJson, McpServer, NotConfiguredError, ScopeError, windowFrom, z } from '@aiops/mcp-common';

/** Adaptador de métricas: isola o agente da implementação concreta (Prometheus). */
export interface MetricsProvider {
  readonly name: string;
  instant(query: string, at?: Date): Promise<Array<{ labels: Record<string, string>; value: number }>>;
  range(query: string, start: Date, end: Date, stepSeconds: number): Promise<Array<{ labels: Record<string, string>; points: Array<[string, number]> }>>;
  /** AST da consulta (usado para validar o escopo de tenant). */
  parse(query: string): Promise<unknown>;
  baseUrl: string;
}

interface PromResponse<T> {
  status: string;
  data: { resultType: string; result: T[] };
  error?: string;
}

export class PrometheusProvider implements MetricsProvider {
  readonly name = 'prometheus';
  constructor(
    readonly baseUrl: string,
    private readonly token?: string,
  ) {}

  private headers() {
    return this.token ? { authorization: `Bearer ${this.token}` } : undefined;
  }

  async instant(query: string, at?: Date) {
    const url = new URL('/api/v1/query', this.baseUrl);
    url.searchParams.set('query', query);
    if (at) url.searchParams.set('time', (at.getTime() / 1000).toString());
    const res = await httpJson<PromResponse<{ metric: Record<string, string>; value: [number, string] }>>(url.toString(), { headers: this.headers() });
    if (res.status !== 'success') throw new Error(res.error ?? 'Falha na consulta ao Prometheus');
    return res.data.result.map((r) => ({ labels: r.metric, value: Number(r.value[1]) }));
  }

  async parse(query: string) {
    const url = new URL('/api/v1/parse_query', this.baseUrl);
    url.searchParams.set('query', query);
    const res = await httpJson<{ status: string; data: unknown; error?: string }>(url.toString(), { headers: this.headers() });
    if (res.status !== 'success') throw new Error(res.error ?? 'Consulta PromQL inválida');
    return res.data;
  }

  async range(query: string, start: Date, end: Date, stepSeconds: number) {
    const url = new URL('/api/v1/query_range', this.baseUrl);
    url.searchParams.set('query', query);
    url.searchParams.set('start', (start.getTime() / 1000).toString());
    url.searchParams.set('end', (end.getTime() / 1000).toString());
    url.searchParams.set('step', `${stepSeconds}s`);
    const res = await httpJson<PromResponse<{ metric: Record<string, string>; values: Array<[number, string]> }>>(url.toString(), { headers: this.headers() });
    if (res.status !== 'success') throw new Error(res.error ?? 'Falha na consulta ao Prometheus');
    return res.data.result.map((r) => ({
      labels: r.metric,
      points: r.values.map(([t, v]) => [new Date(t * 1000).toISOString(), round(Number(v))] as [string, number]),
    }));
  }
}

const round = (v: number) => (Number.isFinite(v) ? Math.round(v * 10_000) / 10_000 : v);

interface Matcher {
  name: string;
  type: string;
  value: string;
}

/** Coleta todos os seletores (vector/matrix) do AST retornado por /api/v1/parse_query. */
export function collectSelectors(node: unknown, out: Matcher[][] = []): Matcher[][] {
  if (Array.isArray(node)) {
    for (const n of node) collectSelectors(n, out);
  } else if (node && typeof node === 'object') {
    const o = node as Record<string, unknown>;
    if (Array.isArray(o.matchers)) out.push(o.matchers as Matcher[]);
    for (const [k, v] of Object.entries(o)) if (k !== 'matchers') collectSelectors(v, out);
  }
  return out;
}

/**
 * Isolamento multi-tenant de PromQL: a consulta é analisada pelo PARSER do próprio
 * Prometheus (não por regex) e TODO seletor precisa de um matcher de igualdade
 * exata job="<permitido>" ou service="<permitido>". Matchers =~, != e !~ nesses
 * labels não concedem escopo.
 */
export async function assertQueryScope(promql: string, provider: MetricsProvider) {
  const allowed = allowedServices();
  if (!allowed) return;
  const selectors = collectSelectors(await provider.parse(promql));
  if (selectors.length === 0) throw new ScopeError('A consulta deve conter ao menos um seletor de métrica filtrado por serviço');
  for (const matchers of selectors) {
    const scoped = matchers.some((m) => (m.name === 'job' || m.name === 'service') && m.type === '=' && allowed.has(m.value));
    if (!scoped) throw new ScopeError('Todo seletor deve filtrar por job="<serviço>" ou service="<serviço>" (igualdade exata) de um serviço desta organização');
  }
}

function summarize(points: Array<[string, number]>) {
  const vals = points.map((p) => p[1]).filter((v) => Number.isFinite(v));
  if (vals.length === 0) return { avg: null, max: null, min: null, last: null, samples: 0 };
  const sum = vals.reduce((a, b) => a + b, 0);
  return {
    avg: round(sum / vals.length),
    max: round(Math.max(...vals)),
    min: round(Math.min(...vals)),
    last: round(vals[vals.length - 1]!),
    samples: vals.length,
  };
}

/** Consultas RED padrão (convenção de nomes documentada em docs/mcp/README.md). */
export function serviceQueries(job: string) {
  const sel = `job="${job}"`;
  return {
    request_rate_rps: `sum(rate(http_requests_total{${sel}}[1m]))`,
    error_rate_ratio: `sum(rate(http_requests_total{${sel},status=~"5.."}[1m])) / clamp_min(sum(rate(http_requests_total{${sel}}[1m])), 0.001)`,
    p95_latency_seconds: `histogram_quantile(0.95, sum by (le) (rate(http_request_duration_seconds_bucket{${sel}}[1m])))`,
    cpu_cores: `sum(rate(process_cpu_seconds_total{${sel}}[1m]))`,
    memory_rss_bytes: `sum(process_resident_memory_bytes{${sel}})`,
    event_loop_lag_p99_seconds: `max(nodejs_eventloop_lag_p99_seconds{${sel}})`,
  };
}

export function createObservabilityServer(env: NodeJS.ProcessEnv = process.env, provider?: MetricsProvider): McpServer {
  const server = new McpServer({ name: 'aiops-observability', version: '0.1.0' });
  const getProvider = (): MetricsProvider => {
    if (provider) return provider;
    if (!env.PROMETHEUS_URL) throw new NotConfiguredError('Integração Prometheus não configurada (PROMETHEUS_URL ausente)');
    return new PrometheusProvider(env.PROMETHEUS_URL, env.PROMETHEUS_TOKEN);
  };
  const ref = (p: MetricsProvider, q: string) => `${p.baseUrl.replace(/\/$/, '')}/graph?g0.expr=${encodeURIComponent(q)}`;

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
      const p = getProvider();
      await assertQueryScope(promql, p);
      if (!rangeMinutes) {
        const result = await p.instant(promql, end ? new Date(end) : undefined);
        return { provider: p.name, resource: 'query', sourceReference: ref(p, promql), data: { query: promql, result: result.slice(0, 50) } };
      }
      const { start, end: e } = windowFrom({ minutesAgo: rangeMinutes, end }, rangeMinutes);
      const step = stepSeconds ?? Math.max(15, Math.ceil((rangeMinutes * 60) / 60));
      const series = await p.range(promql, start, e, step);
      return {
        provider: p.name,
        resource: 'query_range',
        sourceReference: ref(p, promql),
        data: {
          query: promql,
          window: { start: start.toISOString(), end: e.toISOString(), stepSeconds: step },
          series: series.slice(0, 20).map((s) => ({ labels: s.labels, summary: summarize(s.points), points: s.points.slice(-30) })),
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
      const p = getProvider();
      const { start, end } = windowFrom({ minutesAgo: windowMinutes });
      const step = Math.max(15, Math.ceil((windowMinutes * 60) / 40));
      const queries = serviceQueries(service);
      const entries = await Promise.all(
        Object.entries(queries).map(async ([k, q]) => {
          const s = await p.range(q, start, end, step);
          return [k, summarize(s[0]?.points ?? [])] as const;
        }),
      );
      const byRoute = await p.instant(
        `sum by (route, status) (rate(http_requests_total{job="${service}",status=~"5..|4.."}[${Math.min(windowMinutes, 60)}m]))`,
      );
      const latencyByRoute = await p.instant(`histogram_quantile(0.95, sum by (le, route) (rate(http_request_duration_seconds_bucket{job="${service}"}[5m])))`);
      return {
        provider: p.name,
        resource: `service:${service}`,
        sourceReference: ref(p, queries.error_rate_ratio),
        data: {
          service,
          window: { start: start.toISOString(), end: end.toISOString() },
          metrics: Object.fromEntries(entries),
          errorsByRoute: byRoute.filter((r) => r.value > 0).map((r) => ({ ...r.labels, ratePerSecond: round(r.value) })),
          p95LatencyByRouteSeconds: latencyByRoute
            .filter((r) => Number.isFinite(r.value) && !String(r.labels.route).startsWith('/lab'))
            .map((r) => ({ route: r.labels.route, p95: round(r.value) })),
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
      const p = getProvider();
      await assertQueryScope(promql, p);
      const now = new Date();
      const curStart = new Date(now.getTime() - windowMinutes * 60_000);
      const baseEnd = new Date(now.getTime() - baselineOffsetMinutes * 60_000);
      const baseStart = new Date(baseEnd.getTime() - windowMinutes * 60_000);
      const step = Math.max(15, Math.ceil((windowMinutes * 60) / 30));
      const [cur, base] = await Promise.all([p.range(promql, curStart, now, step), p.range(promql, baseStart, baseEnd, step)]);
      const current = summarize(cur[0]?.points ?? []);
      const baseline = summarize(base[0]?.points ?? []);
      const changePct =
        current.avg !== null && baseline.avg !== null && baseline.avg !== 0 ? round(((current.avg - baseline.avg) / Math.abs(baseline.avg)) * 100) : null;
      return {
        provider: p.name,
        resource: 'compare_windows',
        sourceReference: ref(p, promql),
        data: {
          query: promql,
          current: { start: curStart.toISOString(), end: now.toISOString(), ...current },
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
      const p = getProvider();
      const up = await p.instant(`avg_over_time(up{job="${service}"}[${windowMinutes}m])`);
      const success = await p.instant(
        `1 - (sum(increase(http_requests_total{job="${service}",status=~"5.."}[${windowMinutes}m])) / clamp_min(sum(increase(http_requests_total{job="${service}"}[${windowMinutes}m])), 1))`,
      );
      return {
        provider: p.name,
        resource: `availability:${service}`,
        sourceReference: ref(p, `up{job="${service}"}`),
        data: { service, windowMinutes, scrapeUpRatio: up[0] ? round(up[0].value) : null, successRatio: success[0] ? round(success[0].value) : null },
      };
    },
  });

  return server;
}
