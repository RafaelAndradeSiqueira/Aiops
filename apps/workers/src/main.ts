import { createEmbeddingProvider, createPostgresCheckpointer, indexResolvedIncident, InvestigationEngine } from '@aiops/ai-engine';
import {
  baseEnvSchema,
  configureLangSmith,
  databaseEnvSchema,
  llmEnvSchema,
  loadEnvFile,
  parseEnv,
  redisConnectionOptions,
  redisEnvSchema,
  securityEnvSchema,
  z,
} from '@aiops/config';
import { createPrismaClient } from '@aiops/database';
import { createLogger } from '@aiops/logger';
import { healthAllowedHosts } from '@aiops/shared-schemas';
import { investigationChannel, QUEUES, type InvestigationEvent } from '@aiops/shared-types';
import { type Job, Queue, UnrecoverableError, Worker } from 'bullmq';
import { Redis } from 'ioredis';
import { checkPostRecoveryStability, type StabilityCheckJob } from './stability-check.js';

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
      HEALTHCHECK_ALLOWED_HOSTS: z.string().optional(),
    }),
);
const llmEnv = parseEnv(llmEnvSchema);
const tracing = configureLangSmith(llmEnv);
const logger = createLogger({ name: 'aiops-workers' });

const connection = redisConnectionOptions(env.REDIS_URL);
const publisherRedis = new Redis(connection);
const prisma = createPrismaClient({ max: 10 });
const checkpointer = await createPostgresCheckpointer(env.DATABASE_URL);
const embeddings = createEmbeddingProvider(llmEnv);

const queues = {
  recovery: new Queue(QUEUES.recovery, { connection }),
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
  healthAllowedHosts: healthAllowedHosts(env.HEALTHCHECK_ALLOWED_HOSTS),
  ...(env.LLM_PRICE_PER_MTOK_INPUT !== undefined && env.LLM_PRICE_PER_MTOK_OUTPUT !== undefined
    ? { pricePerMTok: { input: env.LLM_PRICE_PER_MTOK_INPUT, output: env.LLM_PRICE_PER_MTOK_OUTPUT } }
    : {}),
  onRecovered: async (info) => {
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
  const instance = new Worker<T>(name, handler, { connection, concurrency, lockDuration: 120_000 });

  instance.on('completed', (job) => logger.info({ queue: name, jobId: job.id }, 'job concluído'));
  instance.on('failed', async (job, jobError) => {
    logger.warn({ queue: name, jobId: job?.id, attempt: job?.attemptsMade, error: jobError.message }, 'job falhou');

    if (job && (jobError instanceof UnrecoverableError || job.attemptsMade >= (job.opts.attempts ?? 1))) {
      await queues.deadLetter.add(
        'dead',
        { queue: name, jobId: job.id, name: job.name, data: job.data, error: jobError.message.slice(0, 1000), failedAt: new Date().toISOString() },
        { jobId: `dlq-${name}-${job.id}`, removeOnComplete: false },
      );
    }
  });
  instance.on('error', (workerError) => logger.error({ queue: name, error: workerError.message }, 'erro no worker'));
  workers.push(instance);
}

worker<{ investigationId: string }>(QUEUES.investigation, env.WORKER_INVESTIGATION_CONCURRENCY, async (job) => {
  return engine.runInvestigation(job.data.investigationId, { finalAttempt: isFinalAttempt(job) });
});

worker<{ planId: string; approvalId: string; decision: 'APPROVED' | 'REJECTED'; decidedById: string }>(QUEUES.recovery, 1, async (job) => {
  try {
    return await engine.resumeApproval(job.data.planId, { approvalId: job.data.approvalId, decision: job.data.decision, decidedById: job.data.decidedById });
  } catch (resumeError) {
    if ((resumeError as Error).message.includes('não está aguardando decisão')) throw new UnrecoverableError((resumeError as Error).message);
    throw resumeError;
  }
});

worker<StabilityCheckJob>(QUEUES.verification, 2, (job) => checkPostRecoveryStability(job.data, { prisma, encryptionKey: env.ENCRYPTION_KEY, publish }));

worker<{ incidentId: string }>(QUEUES.embeddings, 2, async (job) => indexResolvedIncident(prisma, embeddings, job.data.incidentId));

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

  for (const approval of stuck) {
    const jobId = `decision-${approval.id}`;

    if (await queues.recovery.getJob(jobId)) continue;
    await queues.recovery.add(
      'decision',
      { planId: approval.recoveryPlanId, approvalId: approval.id, decision: approval.status, decidedById: approval.decidedById },
      { jobId, attempts: 3, backoff: { type: 'exponential', delay: 5000 } },
    );
    logger.warn({ approvalId: approval.id }, 'decisão sem job reconciliada (re-enfileirada)');
  }
}

const reconcileTimer = setInterval(
  () => void reconcileDecisions().catch((reconcileError: Error) => logger.error({ error: reconcileError.message }, 'falha na reconciliação')),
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
  await Promise.allSettled(workers.map((instance) => instance.close()));
  await Promise.allSettled(Object.values(queues).map((queue) => queue.close()));
  publisherRedis.disconnect();
  await prisma.$disconnect();
  process.exit(0);
}

process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));
