import { loadEnvFile } from '@aiops/config';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { McpHub } from '../src/mcp/hub.js';
import { buildReadServers, type ResolvedIntegration } from '../src/mcp/launch-config.js';

/**
 * Integração real: inicia os servidores MCP via stdio e consulta o laboratório
 * (Prometheus, Loki, Postgres e registro de deployments). Requer `docker compose up`
 * e a demo-api rodando (`pnpm dev:demo`).
 */
loadEnvFile();

const integrations: ResolvedIntegration[] = [
  { id: 'prom', provider: 'PROMETHEUS', config: { url: process.env.PROMETHEUS_URL ?? 'http://localhost:9090' }, secrets: {} },
  { id: 'loki', provider: 'LOKI', config: { url: process.env.LOKI_URL ?? 'http://localhost:3100' }, secrets: {} },
  { id: 'pg', provider: 'POSTGRES', config: {}, secrets: { connectionString: process.env.LAB_READONLY_DATABASE_URL ?? '' } },
  { id: 'dep', provider: 'LAB_DEPLOYMENTS', config: { url: process.env.DEMO_API_URL ?? 'http://localhost:4000' }, secrets: {} },
];

let hub: McpHub;

beforeAll(async () => {
  hub = await McpHub.launch(buildReadServers(integrations, ['demo-api']));
}, 60_000);

afterAll(async () => {
  await hub?.close();
});

describe('MCP servers contra o laboratório real', () => {
  it('observability: métricas RED do demo-api', async () => {
    const { envelope } = await hub.call('observability__get_service_metrics', { service: 'demo-api', windowMinutes: 5 });
    expect(envelope.status).toBe('ok');
    const data = envelope.data as { metrics: { request_rate_rps: { avg: number | null } } };
    expect(data.metrics.request_rate_rps.avg).toBeGreaterThan(0);
  });

  it('observability: bloqueia consulta de serviço fora do escopo da organização', async () => {
    const attempts = [
      'up{job="outro-servico"}',
      'up{job=~".+"}',
      'up{job!="demo-api"}',
      'up{job="demo-api"} or up{job="outro-servico"}',
      'up # job="demo-api"',
      'label_replace(up, "job", "demo-api", "", "")',
    ];
    for (const promql of attempts) {
      const { envelope } = await hub.call('observability__query_metrics', { promql });
      expect(envelope.status, promql).toBe('error');
      expect(envelope.message, promql).toMatch(/seletor|escopo/);
    }
    const ok = await hub.call('observability__query_metrics', { promql: 'up{job="demo-api"}' });
    expect(ok.envelope.status).toBe('ok');
  });

  it('observability: compare_metric_windows e availability', async () => {
    const cmp = await hub.call('observability__compare_metric_windows', {
      promql: 'sum(rate(http_requests_total{job="demo-api"}[1m]))',
      windowMinutes: 5,
      baselineOffsetMinutes: 10,
    });
    expect(cmp.envelope.status).toBe('ok');
    const av = await hub.call('observability__get_service_availability', { service: 'demo-api', windowMinutes: 5 });
    expect(av.envelope.status).toBe('ok');
  });

  it('logs: busca, contexto e agregação de erros no Loki', async () => {
    const s = await hub.call('logs__search_logs', { service: 'demo-api', minutesAgo: 60, limit: 5 });
    expect(s.envelope.status).toBe('ok');
    const lines = (s.envelope.data as { lines: Array<{ timestamp: string }> }).lines;
    expect(lines.length).toBeGreaterThan(0);
    const ctx = await hub.call('logs__get_log_context', { service: 'demo-api', timestamp: lines[0]!.timestamp, beforeSeconds: 30, afterSeconds: 5 });
    expect(ctx.envelope.status).toBe('ok');
    const agg = await hub.call('logs__aggregate_errors', { service: 'demo-api', windowMinutes: 120 });
    expect(agg.envelope.status).toBe('ok');
  });

  it('database: estatísticas somente leitura do Postgres do laboratório', async () => {
    for (const tool of ['get_connection_stats', 'get_slow_queries', 'get_database_metrics', 'get_database_locks']) {
      const { envelope } = await hub.call(`database__${tool}`, {});
      expect(envelope.status, `${tool}: ${envelope.message}`).toBe('ok');
    }
  });

  it('deployment: histórico, detalhes e comparação', async () => {
    const h = await hub.call('deployment__get_deployment_history', { limit: 5 });
    expect(h.envelope.status).toBe('ok');
    const d = await hub.call('deployment__get_deployment_details', { version: 'v1.3.2' });
    expect(d.envelope.status).toBe('ok');
    const c = await hub.call('deployment__compare_deployments', { fromVersion: 'v1.3.0', toVersion: 'v1.3.2' });
    expect(c.envelope.status).toBe('ok');
  });

  it('github e sentry sem credenciais retornam not_configured (não simulam dados)', async () => {
    const g = await hub.call('github__get_recent_commits', {});
    expect(g.envelope.status).toBe('not_configured');
    const s = await hub.call('sentry__search_issues', {});
    expect(s.envelope.status).toBe('not_configured');
  });

  it('valida argumentos com Zod', async () => {
    const { envelope } = await hub.call('deployment__get_deployment_details', { version: 'latest; DROP TABLE x' });
    expect(envelope.status).toBe('error');
  });
});
