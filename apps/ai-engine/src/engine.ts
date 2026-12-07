import { Command, type BaseCheckpointSaver } from '@langchain/langgraph';
import { PostgresSaver } from '@langchain/langgraph-checkpoint-postgres';
import { decryptJson, type PrismaClient } from '@aiops/database';
import type { LlmEnv } from '@aiops/config';
import { healthAllowedHosts, isAllowedHealthUrl } from '@aiops/shared-schemas';
import type { IncidentContext } from './prompts/v1/shared.js';
import { approvalThreadId, buildApprovalGraph } from './graph/approval/graph.js';
import type { HumanDecision } from './graph/approval/state.js';
import { buildInvestigationGraph } from './graph/investigation/graph.js';
import type { PlanRef } from './graph/investigation/state.js';
import { createLlmClient } from './llm/factory.js';
import { Budget, withBudget, type LlmClient } from './llm/types.js';
import { McpHub } from './mcp/hub.js';
import { buildReadServers, buildRecoveryServer, type ResolvedIntegration } from './mcp/launch-config.js';
import type { EmbeddingProvider } from './memory/embeddings.js';
import { recallSimilarIncidents } from './memory/incident-memory.js';
import { PrismaEngineRepository, type EventPublisher } from './persistence/prisma-repository.js';
import { createPrismaRecoveryDeps } from './recovery/prisma-recovery.js';

export interface EngineOptions {
  prisma: PrismaClient;
  llmEnv: LlmEnv;
  encryptionKey: string;
  checkpointer: BaseCheckpointSaver;
  publisher: EventPublisher;
  embeddings: EmbeddingProvider;
  /** Permite injetar um cliente LLM (testes). */
  llmClient?: LlmClient;
  approvalTtlMinutes?: number;
  verification?: { attempts: number; intervalMs: number };
  pricePerMTok?: { input: number; output: number };
  onRecovered?: (info: { organizationId: string; incidentId: string; investigationId: string; planId: string }) => Promise<void>;
}

export async function createPostgresCheckpointer(connectionString: string): Promise<PostgresSaver> {
  const saver = PostgresSaver.fromConnString(connectionString, { schema: 'langgraph' });
  await saver.setup();
  return saver;
}

/** Orquestra uma investigação ponta a ponta (chamado pelos workers BullMQ). */
export class InvestigationEngine {
  constructor(private readonly o: EngineOptions) {}

  private async integrations(organizationId: string): Promise<ResolvedIntegration[]> {
    const rows = await this.o.prisma.integration.findMany({ where: { organizationId } });
    return rows.map((r) => ({
      id: r.id,
      provider: r.provider,
      config: (r.config ?? {}) as Record<string, unknown>,
      secrets: decryptJson(r.secretsEncrypted, this.o.encryptionKey),
    }));
  }

  private async serviceLabels(organizationId: string): Promise<string[]> {
    const services = await this.o.prisma.service.findMany({ where: { organizationId }, select: { name: true, telemetry: true } });
    return [
      ...new Set(
        services.flatMap((s) =>
          [
            s.name,
            (s.telemetry as { prometheusJob?: string; lokiService?: string }).prometheusJob,
            (s.telemetry as { lokiService?: string }).lokiService,
          ].filter((v): v is string => Boolean(v)),
        ),
      ),
    ];
  }

  private approvalGraph() {
    const deps = createPrismaRecoveryDeps({
      prisma: this.o.prisma,
      publisher: this.o.publisher,
      approvalTtlMinutes: this.o.approvalTtlMinutes ?? 60,
      verification: this.o.verification ?? { attempts: 8, intervalMs: 15_000 },
      onRecovered: this.o.onRecovered,
      healthCheck: async (url) => {
        if (!isAllowedHealthUrl(url, healthAllowedHosts(process.env.HEALTHCHECK_ALLOWED_HOSTS))) return false;
        try {
          const res = await fetch(url, { signal: AbortSignal.timeout(5000), redirect: 'manual' });
          const body = (await res.json().catch(() => ({}))) as { status?: string };
          return res.ok && (body.status === undefined || body.status === 'ok');
        } catch {
          return false;
        }
      },
      recoveryHub: async (organizationId) => McpHub.launch([buildRecoveryServer(await this.integrations(organizationId))]),
      observabilityHub: async (organizationId, services) => {
        const servers = buildReadServers(await this.integrations(organizationId), services).filter((s) => s.name === 'observability');
        return McpHub.launch(servers);
      },
    });
    return buildApprovalGraph(deps, this.o.checkpointer);
  }

  /** Inicia o grafo de aprovação até a pausa (interrupt) aguardando decisão humana. */
  async startApproval(plan: PlanRef): Promise<void> {
    await this.approvalGraph().invoke({ planId: plan.planId }, { configurable: { thread_id: approvalThreadId(plan.planId) } });
  }

  /** Inicia o grafo de aprovação apenas se ainda não estiver pausado aguardando decisão (idempotente para retries). */
  async ensureApproval(plan: PlanRef): Promise<void> {
    const state = await this.approvalGraph().getState({ configurable: { thread_id: approvalThreadId(plan.planId) } });
    if (state.next.length > 0 || state.values?.outcome) return;
    await this.startApproval(plan);
  }

  /** Retoma o grafo de aprovação com a decisão humana (já registrada pela API). */
  async resumeApproval(planId: string, decision: HumanDecision) {
    const graph = this.approvalGraph();
    const config = { configurable: { thread_id: approvalThreadId(planId) } };
    const state = await graph.getState(config);
    if (!state.next.includes('wait_decision'))
      throw new Error(`Grafo de aprovação do plano ${planId} não está aguardando decisão (next=${state.next.join(',') || 'fim'})`);
    const out = await graph.invoke(new Command({ resume: decision }), config);
    return { outcome: out.outcome, reason: out.reason };
  }

  /**
   * @param opts.finalAttempt quando false, uma falha devolve a investigação para QUEUED
   * (o retry do BullMQ retoma do último checkpoint); na última tentativa marca FAILED.
   */
  async runInvestigation(investigationId: string, opts: { finalAttempt?: boolean } = {}) {
    const finalAttempt = opts.finalAttempt ?? true;
    const { prisma } = this.o;
    const inv = await prisma.investigation.findUniqueOrThrow({ where: { id: investigationId }, include: { incident: { include: { service: true } } } });
    if (['COMPLETED', 'FAILED', 'CANCELLED', 'AWAITING_APPROVAL', 'EXECUTING'].includes(inv.status)) return { skipped: true, status: inv.status };
    const { incident } = inv;
    const integrations = await this.integrations(inv.organizationId);
    const repo = new PrismaEngineRepository(prisma, inv.organizationId, incident.id, this.o.publisher);
    const budget = new Budget({
      maxLlmCalls: this.o.llmEnv.INVESTIGATION_MAX_LLM_CALLS,
      maxTokens: this.o.llmEnv.INVESTIGATION_MAX_TOKENS,
      pricePerMTokIn: this.o.pricePerMTok?.input,
      pricePerMTokOut: this.o.pricePerMTok?.output,
    });
    const base = this.o.llmClient ?? createLlmClient(this.o.llmEnv);
    const llm = withBudget(base, budget);
    await prisma.$transaction([
      prisma.investigation.update({
        where: { id: inv.id },
        data: { status: 'RUNNING', startedAt: inv.startedAt ?? new Date(), llmMode: llm.mode, model: llm.model },
      }),
      prisma.incident.update({ where: { id: incident.id }, data: { status: 'INVESTIGATING' } }),
    ]);

    const telemetry = (incident.service.telemetry ?? {}) as Record<string, unknown>;
    const serviceLabel = (telemetry.prometheusJob as string | undefined) ?? incident.service.name;
    let similar: IncidentContext['similarIncidents'] = [];
    try {
      similar = await recallSimilarIncidents(prisma, this.o.embeddings, inv.organizationId, {
        id: incident.id,
        serviceName: incident.service.name,
        environment: incident.environment,
        title: incident.title,
        description: incident.description,
      });
    } catch {
      similar = [];
    }
    const context: IncidentContext = {
      incidentId: incident.id,
      title: incident.title,
      description: incident.description,
      severity: incident.severity,
      environment: incident.environment,
      detectedAt: incident.detectedAt.toISOString(),
      service: { name: serviceLabel, environment: incident.service.environment, telemetry, repository: incident.service.repository },
      similarIncidents: similar,
    };

    const hub = await McpHub.launch(buildReadServers(integrations, await this.serviceLabels(inv.organizationId)));
    const serverToIntegration: Record<string, string | undefined> = {
      observability: integrations.find((i) => i.provider === 'PROMETHEUS')?.id,
      logs: integrations.find((i) => i.provider === 'LOKI')?.id,
      github: integrations.find((i) => i.provider === 'GITHUB')?.id,
      sentry: integrations.find((i) => i.provider === 'SENTRY')?.id,
      database: integrations.find((i) => i.provider === 'POSTGRES')?.id,
      deployment: integrations.find((i) => i.provider === 'LAB_DEPLOYMENTS')?.id,
    };
    try {
      const graph = buildInvestigationGraph(
        {
          llm,
          budget,
          hub,
          repo,
          integrationIds: serverToIntegration,
          maxIterations: this.o.llmEnv.INVESTIGATION_MAX_ITERATIONS,
          maxToolCalls: this.o.llmEnv.AGENT_MAX_TOOL_CALLS,
        },
        this.o.checkpointer,
      );
      const config = { configurable: { thread_id: inv.threadId }, recursionLimit: 60 };
      const existing = await graph.getState(config);
      // Retomada após falha do worker: continua do último checkpoint em vez de recomeçar.
      const finished = existing.next.length === 0 && existing.values?.outcome;
      const out = finished
        ? existing.values
        : existing.next.length > 0
          ? await graph.invoke(null, config)
          : await graph.invoke({ investigationId: inv.id, incident: context }, config);
      if (out.outcome === 'awaiting_approval' && out.recoveryPlan) {
        await this.ensureApproval(out.recoveryPlan as PlanRef);
      } else {
        await prisma.$transaction([
          prisma.investigation.update({ where: { id: inv.id }, data: { status: 'COMPLETED', completedAt: new Date() } }),
          prisma.incident.update({ where: { id: incident.id }, data: { status: 'OPEN' } }),
        ]);
        await repo.publish(inv.id, 'investigation.completed', { outcome: out.outcome });
      }
      return { skipped: false, outcome: out.outcome, usage: budget.snapshot() };
    } catch (err) {
      const message = (err as Error).message.slice(0, 1000);
      if (!finalAttempt) {
        await prisma.investigation.update({
          where: { id: inv.id },
          data: { status: 'QUEUED', error: `Tentativa falhou (será retomada do checkpoint): ${message}` },
        });
        await repo.publish(inv.id, 'investigation.retrying', { error: message });
        throw err;
      }
      await prisma.investigation.update({
        where: { id: inv.id },
        data: {
          status: 'FAILED',
          error: message,
          completedAt: new Date(),
          llmCalls: budget.llmCalls,
          totalTokens: budget.totalTokens,
          toolCalls: budget.toolCalls,
        },
      });
      await prisma.incident.update({ where: { id: incident.id }, data: { status: 'OPEN' } });
      await repo.publish(inv.id, 'investigation.failed', { error: message });
      throw err;
    } finally {
      await hub.close();
    }
  }
}
