import { buildReadServers, loadIntegrations, McpHub } from '@aiops/ai-engine';
import type { Prisma, PrismaClient } from '@aiops/database';
import type { InvestigationEvent } from '@aiops/shared-types';

export interface StabilityCheckJob {
  organizationId: string;
  incidentId: string;
  investigationId: string;
  planId: string;
}

type MetricsSummary = Record<string, { avg: number | null; max: number | null }>;

const MAX_ERROR_RATE = 0.05;
const MAX_P95_SECONDS = 1.5;

export async function checkPostRecoveryStability(
  job: StabilityCheckJob,
  deps: { prisma: PrismaClient; encryptionKey: string; publish: (event: InvestigationEvent) => Promise<void> },
) {
  const { organizationId, incidentId, investigationId } = job;
  const { prisma } = deps;
  const incident = await prisma.incident.findFirstOrThrow({ where: { id: incidentId, organizationId }, include: { service: true } });
  const integrations = await loadIntegrations(prisma, organizationId, deps.encryptionKey);
  const prometheusJob = ((incident.service.telemetry ?? {}) as { prometheusJob?: string }).prometheusJob ?? incident.service.name;
  const servers = buildReadServers(integrations, [prometheusJob]).filter((server) => server.name === 'observability');

  if (!servers.length) return { skipped: 'sem integração Prometheus' };

  const hub = await McpHub.launch(servers);

  try {
    const { envelope: metricsEnvelope } = await hub.call('observability__get_service_metrics', { service: prometheusJob, windowMinutes: 5 });
    const metrics = (metricsEnvelope.data as { metrics?: MetricsSummary } | undefined)?.metrics ?? {};
    const p95 = metrics.p95_latency_seconds?.avg ?? null;
    const errorsIncludingConflicts = await hub.call('observability__query_metrics', {
      promql: `sum(rate(http_requests_total{job="${prometheusJob}",status=~"5..|409"}[5m])) / clamp_min(sum(rate(http_requests_total{job="${prometheusJob}"}[5m])), 0.001)`,
    });
    const errorRate =
      (errorsIncludingConflicts.envelope.data as { result?: Array<{ value: number }> } | null)?.result?.[0]?.value ?? metrics.error_rate_ratio?.avg ?? null;
    const stable =
      metricsEnvelope.status === 'ok' &&
      errorRate !== null &&
      Number.isFinite(errorRate) &&
      errorRate < MAX_ERROR_RATE &&
      (p95 === null || p95 < MAX_P95_SECONDS);
    const data = { status: metricsEnvelope.status, errorRate, p95Seconds: p95, stable } as Prisma.InputJsonValue;

    await prisma.incidentHistory.create({
      data: {
        organizationId,
        incidentId,
        eventType: 'verification.stability',
        message: stable ? 'Verificação de estabilidade pós-recuperação: estável' : 'Verificação de estabilidade pós-recuperação: NÃO estável — revisar',
        data,
      },
    });
    await prisma.auditLog.create({
      data: {
        organizationId,
        actorType: 'SYSTEM',
        actorId: 'verification-worker',
        action: 'recovery.stability_check',
        resourceType: 'incident',
        resourceId: incidentId,
        data,
      },
    });
    await deps.publish({
      type: 'verification.stability',
      investigationId,
      organizationId,
      at: new Date().toISOString(),
      data: { errorRate, p95Seconds: p95, stable },
    });

    return { stable, errorRate, p95 };
  } finally {
    await hub.close();
  }
}
