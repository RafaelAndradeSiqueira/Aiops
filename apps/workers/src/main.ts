import {
  buildReadServers,
  createEmbeddingProvider,
  createPostgresCheckpointer,
  indexResolvedIncident,
  InvestigationEngine,
  McpHub,
  type ResolvedIntegration,
} from '@aiops/ai-engine';
import { baseEnvSchema, configureLangSmith, databaseEnvSchema, llmEnvSchema, loadEnvFile, parseEnv, redisEnvSchema, securityEnvSchema, z } from '@aiops/config';
import { createPrismaClient, decryptJson, type Prisma } from '@aiops/database';
import { createLogger } from '@aiops/logger';
import { investigationChannel, QUEUES, type InvestigationEvent } from '@aiops/shared-types';
import { type Job, Queue, UnrecoverableError, Worker } from 'bullmq';
import { Redis } from 'ioredis';

loadEnvFile();
const env = parseEnv(
  baseEnvSchema
    .extend(databaseEnvSchema.shape)
    .extend(redisEnvSchema.shape)
    .extend(securityEnvSchema.shape)
    .extend({
      APPROVAL_TTL_MINUTES: z.coerce.number().int().min(5).max(1440).default(60),
      WORKER_INVESTIGATION_CONCURRENCY: z.coerce.number().int().min(1).max(10).default(2),
      VERIFICATION_ATTEMPTS: z.coerce.number().int().min(1).max(30).default(8),
      VERIFICATION_INTERVAL_MS: z.coerce.number().int().min(1000).default(15_000),
      STABILITY_CHECK_DELAY_MS: z.coerce.number().int().min(10_000).default(300_000),
      LLM_PRICE_PER_MTOK_INPUT: z.coerce.number().min(0).optional(),
      LLM_PRICE_PER_MTOK_OUTPUT: z.coerce.number().min(0).optional(),
    }),
);
const llmEnv = parseEnv(llmEnvSchema);
const tracing = configureLangSmith(llmEnv);
const logger = createLogger({ name: 'aiops-workers' });

const url = new URL(env.REDIS_URL);
const connection = { host: url.hostname, port: Number(url.port || 6379), password: url.password || undefined, maxRetriesPerRequest: null };
const publisherRedis = new Redis(connection);
const prisma = createPrismaClient({ max: 10 });
const checkpointer = await createPostgresCheckpointer(env.DATABASE_URL);
const embeddings = createEmbeddingProvider(llmEnv);

const queues = {
  verification: new Queue(QUEUES.verification, { connection }),
  embeddings: new Queue(QUEUES.embeddings, { connection }),
  deadLetter: new Queue(QUEUES.deadLetter, { connection }),
};

const publish = async (event: InvestigationEvent) => {
  await publisherRedis.publish(investigationChannel(event.investigationId), JSON.stringify(event));
};

const engine = new InvestigationEngine({
  prisma,
  llmEnv,
  encryptionKey: env.ENCRYPTION_KEY,
  checkpointer,
  publisher: publish,
  embeddings,
  approvalTtlMinutes: env.APPROVAL_TTL_MINUTES,
  verification: { attempts: env.VERIFICATION_ATTEMPTS, intervalMs: env.VERIFICATION_INTERVAL_MS },
  ...(env.LLM_PRICE_PER_MTOK_INPUT !== undefined && env.LLM_PRICE_PER_MTOK_OUTPUT !== undefined
    ? { pricePerMTok: { input: env.LLM_PRICE_PER_MTOK_INPUT, output: env.LLM_PRICE_PER_MTOK_OUTPUT } }
    : {}),
  onRecovered: async (info) => {
    // Indexação na memória (só incidentes resolvidos e verificados) e checagem de estabilidade tardia.
    await queues.embeddings.add(
      'index',
      { incidentId: info.incidentId },
      { jobId: `embed-${info.incidentId}`, attempts: 3, backoff: { type: 'exponential', delay: 5000 } },
    );
    await queues.verification.add('stability', info, {
      jobId: `stability-${info.planId}`,
      delay: env.STABILITY_CHECK_DELAY_MS,
      attempts: 3,
      backoff: { type: 'exponential', delay: 10_000 },
    });
  },
});

const isFinalAttempt = (job: Job) => job.attemptsMade + 1 >= (job.opts.attempts ?? 1);

const workers: Worker[] = [];
function worker<T>(name: string, concurrency: number, handler: (job: Job<T>) => Promise<unknown>) {
  const w = new Worker<T>(name, handler, { connection, concurrency, lockDuration: 120_000 });
  w.on('completed', (job) => logger.info({ queue: name, jobId: job.id }, 'job concluído'));
  w.on('failed', async (job, err) => {
    logger.warn({ queue: name, jobId: job?.id, attempt: job?.attemptsMade, error: err.message }, 'job falhou');
    // Dead-letter: tentativas esgotadas (ou erro irrecuperável) ficam registradas para análise.
    if (job && (err instanceof UnrecoverableError || job.attemptsMade >= (job.opts.attempts ?? 1))) {
      await queues.deadLetter.add(
        'dead',
        { queue: name, jobId: job.id, name: job.name, data: job.data, error: err.message.slice(0, 1000), failedAt: new Date().toISOString() },
        { jobId: `dlq-${name}-${job.id}`, removeOnComplete: false },
      );
    }
  });
  w.on('error', (err) => logger.error({ queue: name, error: err.message }, 'erro no worker'));
  workers.push(w);
}

// 1) Investigação (Incident Investigation Graph). Retry retoma do checkpoint do LangGraph.
worker<{ investigationId: string }>(QUEUES.investigation, env.WORKER_INVESTIGATION_CONCURRENCY, async (job) => {
  return engine.runInvestigation(job.data.investigationId, { finalAttempt: isFinalAttempt(job) });
});

// 2) Execução de recuperação: retoma o Recovery Approval Graph com a decisão humana registrada pela API.
//    O próprio grafo revalida RBAC, expiração, hash e pré-condições antes de executar.
worker<{ planId: string; approvalId: string; decision: 'APPROVED' | 'REJECTED'; decidedById: string }>(QUEUES.recovery, 1, async (job) => {
  try {
    return await engine.resumeApproval(job.data.planId, { approvalId: job.data.approvalId, decision: job.data.decision, decidedById: job.data.decidedById });
  } catch (err) {
    if ((err as Error).message.includes('não está aguardando decisão')) throw new UnrecoverableError((err as Error).message);
    throw err;
  }
});

// 3) Verificação pós-recuperação tardia (estabilidade): consulta métricas reais via MCP de observabilidade.
worker<{ organizationId: string; incidentId: string; investigationId: string; planId: string }>(QUEUES.verification, 2, async (job) => {
  const { organizationId, incidentId, investigationId } = job.data;
  const incident = await prisma.incident.findFirstOrThrow({ where: { id: incidentId, organizationId }, include: { service: true } });
  const rows = await prisma.integration.findMany({ where: { organizationId } });
  const integrations: ResolvedIntegration[] = rows.map((r) => ({
    id: r.id,
    provider: r.provider,
    config: (r.config ?? {}) as Record<string, unknown>,
    secrets: decryptJson(r.secretsEncrypted, env.ENCRYPTION_KEY),
  }));
  const job_ = ((incident.service.telemetry ?? {}) as { prometheusJob?: string }).prometheusJob ?? incident.service.name;
  const servers = buildReadServers(integrations, [job_]).filter((s) => s.name === 'observability');
  if (!servers.length) return { skipped: 'sem integração Prometheus' };
  const hub = await McpHub.launch(servers);
  try {
    const { envelope } = await hub.call('observability__get_service_metrics', { service: job_, windowMinutes: 5 });
    const metrics = (envelope.data as { metrics?: Record<string, { avg: number | null; max: number | null }> } | undefined)?.metrics ?? {};
    const p95 = metrics.p95_latency_seconds?.avg ?? null;
    // Mesma regra da verificação imediata: 409 (conflito/deadlock) conta como erro, além de 5xx.
    const conflictAware = await hub.call('observability__query_metrics', {
      promql: `sum(rate(http_requests_total{job="${job_}",status=~"5..|409"}[5m])) / clamp_min(sum(rate(http_requests_total{job="${job_}"}[5m])), 0.001)`,
    });
    const errorRate =
      (conflictAware.envelope.data as { result?: Array<{ value: number }> } | null)?.result?.[0]?.value ?? metrics.error_rate_ratio?.avg ?? null;
    const stable = envelope.status === 'ok' && errorRate !== null && Number.isFinite(errorRate) && errorRate < 0.05 && (p95 === null || p95 < 1.5);
    const data = { status: envelope.status, errorRate, p95Seconds: p95, stable } as Prisma.InputJsonValue;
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
    await publish({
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
});

// 4) Embeddings: memória de incidentes (apenas causa raiz confirmada + recuperação verificada).
worker<{ incidentId: string }>(QUEUES.embeddings, 2, async (job) => indexResolvedIncident(prisma, embeddings, job.data.incidentId));

/**
 * Reconciliador (padrão outbox): decisões já gravadas pela API cujo job de recuperação
 * não chegou a ser processado (ex.: falha ao enfileirar) são re-enfileiradas. O jobId é
 * determinístico, então isso nunca duplica execuções.
 */
const recoveryQueue = new Queue(QUEUES.recovery, { connection });
async function reconcileDecisions() {
  const stuck = await prisma.approval.findMany({
    where: {
      status: { in: ['APPROVED', 'REJECTED'] },
      decidedById: { not: null },
      executedAt: null,
      recoveryPlan: { status: { in: ['PENDING_APPROVAL', 'APPROVED'] } },
      decidedAt: { lt: new Date(Date.now() - 30_000) },
    },
    select: { id: true, recoveryPlanId: true, status: true, decidedById: true },
    take: 50,
  });
  for (const a of stuck) {
    const jobId = `decision-${a.id}`;
    const existing = await recoveryQueue.getJob(jobId);
    if (existing) continue;
    await recoveryQueue.add(
      'decision',
      { planId: a.recoveryPlanId, approvalId: a.id, decision: a.status, decidedById: a.decidedById },
      { jobId, attempts: 3, backoff: { type: 'exponential', delay: 5000 } },
    );
    logger.warn({ approvalId: a.id }, 'decisão sem job reconciliada (re-enfileirada)');
  }
}
const reconcileTimer = setInterval(
  () => void reconcileDecisions().catch((err: Error) => logger.error({ error: err.message }, 'falha na reconciliação')),
  60_000,
);
void reconcileDecisions().catch(() => undefined);

logger.info(
  { queues: [QUEUES.investigation, QUEUES.recovery, QUEUES.verification, QUEUES.embeddings], llmMode: llmEnv.LLM_MODE, langsmith: tracing.enabled },
  'Workers prontos',
);

async function shutdown(signal: string) {
  logger.info({ signal }, 'Encerrando workers');
  clearInterval(reconcileTimer);
  await Promise.allSettled(workers.map((w) => w.close()));
  await recoveryQueue.close();
  await Promise.allSettled(Object.values(queues).map((q) => q.close()));
  publisherRedis.disconnect();
  await prisma.$disconnect();
  process.exit(0);
}
process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));
