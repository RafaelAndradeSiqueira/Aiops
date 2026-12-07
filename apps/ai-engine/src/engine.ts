import { Command, type BaseCheckpointSaver } from '@langchain/langgraph';
import { PostgresSaver } from '@langchain/langgraph-checkpoint-postgres';
import type { PrismaClient } from '@aiops/database';
import type { LlmEnv } from '@aiops/config';
import { healthAllowedHosts, isAllowedHealthUrl } from '@aiops/shared-schemas';
import type { IncidentContext } from './prompts/shared.js';
import { approvalThreadId, buildApprovalGraph } from './graph/approval/graph.js';
import type { HumanDecision } from './graph/approval/state.js';
import { buildInvestigationGraph } from './graph/investigation/graph.js';
import type { PlanRef } from './graph/investigation/state.js';
import { createLlmClient } from './llm/openrouter.js';
import { Budget, withBudget, type LlmClient } from './llm/types.js';
import { McpHub } from './mcp/hub.js';
import { buildReadServers, buildRecoveryServer, integrationIdsByServer, loadIntegrations } from './mcp/launch-config.js';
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
  llmClient?: LlmClient;
  approvalTtlMinutes?: number;
  verification?: { attempts: number; intervalMs: number };
  pricePerMTok?: { input: number; output: number };
  healthAllowedHosts?: string[];
  onRecovered?: (info: { organizationId: string; incidentId: string; investigationId: string; planId: string }) => Promise<void>;
}

export async function createPostgresCheckpointer(connectionString: string): Promise<PostgresSaver> {
  const saver = PostgresSaver.fromConnString(connectionString, { schema: 'langgraph' });

  await saver.setup();

  return saver;
}

export class InvestigationEngine {
  constructor(private readonly options: EngineOptions) {}

  private integrations(organizationId: string) {
    return loadIntegrations(this.options.prisma, organizationId, this.options.encryptionKey);
  }

  private async serviceLabels(organizationId: string): Promise<string[]> {
    const services = await this.options.prisma.service.findMany({ where: { organizationId }, select: { name: true, telemetry: true } });

    return [
      ...new Set(
        services.flatMap((service) =>
          [
            service.name,
            (service.telemetry as { prometheusJob?: string; lokiService?: string }).prometheusJob,
            (service.telemetry as { lokiService?: string }).lokiService,
          ].filter((label): label is string => Boolean(label)),
        ),
      ),
    ];
  }

  private approvalGraph() {
    const deps = createPrismaRecoveryDeps({
      prisma: this.options.prisma,
      publisher: this.options.publisher,
      approvalTtlMinutes: this.options.approvalTtlMinutes ?? 60,
      verification: this.options.verification ?? { attempts: 8, intervalMs: 15_000 },
      onRecovered: this.options.onRecovered,
      healthCheck: async (url) => {
        if (!isAllowedHealthUrl(url, this.options.healthAllowedHosts ?? healthAllowedHosts(undefined))) return false;

        try {
          const response = await fetch(url, { signal: AbortSignal.timeout(5000), redirect: 'manual' });
          const body = (await response.json().catch(() => ({}))) as { status?: string };

          return response.ok && (body.status === undefined || body.status === 'ok');
        } catch {
          return false;
        }
      },
      recoveryHub: async (organizationId) => McpHub.launch([buildRecoveryServer(await this.integrations(organizationId))]),
      observabilityHub: async (organizationId, services) => {
        const servers = buildReadServers(await this.integrations(organizationId), services).filter((server) => server.name === 'observability');

        return McpHub.launch(servers);
      },
    });

    return buildApprovalGraph(deps, this.options.checkpointer);
  }

  async startApproval(plan: PlanRef): Promise<void> {
    await this.approvalGraph().invoke({ planId: plan.planId }, { configurable: { thread_id: approvalThreadId(plan.planId) } });
  }

  async ensureApproval(plan: PlanRef): Promise<void> {
    const state = await this.approvalGraph().getState({ configurable: { thread_id: approvalThreadId(plan.planId) } });

    if (state.next.length > 0 || state.values?.outcome) return;
    await this.startApproval(plan);
  }

  async resumeApproval(planId: string, decision: HumanDecision) {
    const graph = this.approvalGraph();
    const config = { configurable: { thread_id: approvalThreadId(planId) } };
    const state = await graph.getState(config);

    if (!state.next.includes('wait_decision'))
      throw new Error(`Grafo de aprovação do plano ${planId} não está aguardando decisão (next=${state.next.join(',') || 'fim'})`);
    const finalState = await graph.invoke(new Command({ resume: decision }), config);

    return { outcome: finalState.outcome, reason: finalState.reason };
  }

  async runInvestigation(investigationId: string, runOptions: { finalAttempt?: boolean } = {}) {
    const finalAttempt = runOptions.finalAttempt ?? true;
    const { prisma } = this.options;
    const investigation = await prisma.investigation.findUniqueOrThrow({
      where: { id: investigationId },
      include: { incident: { include: { service: true } } },
    });

    if (['COMPLETED', 'FAILED', 'CANCELLED', 'AWAITING_APPROVAL', 'EXECUTING'].includes(investigation.status))
      return { skipped: true, status: investigation.status };
    const { incident } = investigation;
    const integrations = await this.integrations(investigation.organizationId);
    const repo = new PrismaEngineRepository(prisma, investigation.organizationId, incident.id, this.options.publisher);
    const budget = new Budget({
      maxLlmCalls: this.options.llmEnv.INVESTIGATION_MAX_LLM_CALLS,
      maxTokens: this.options.llmEnv.INVESTIGATION_MAX_TOKENS,
      pricePerMTokIn: this.options.pricePerMTok?.input,
      pricePerMTokOut: this.options.pricePerMTok?.output,
    });
    const llm = withBudget(this.options.llmClient ?? createLlmClient(this.options.llmEnv), budget);

    await prisma.$transaction([
      prisma.investigation.update({
        where: { id: investigation.id },
        data: { status: 'RUNNING', startedAt: investigation.startedAt ?? new Date(), llmMode: llm.mode, model: llm.model },
      }),
      prisma.incident.update({ where: { id: incident.id }, data: { status: 'INVESTIGATING' } }),
    ]);

    const telemetry = (incident.service.telemetry ?? {}) as Record<string, unknown>;
    const serviceLabel = (telemetry.prometheusJob as string | undefined) ?? incident.service.name;
    const similar = await recallSimilarIncidents(prisma, this.options.embeddings, investigation.organizationId, {
      id: incident.id,
      serviceName: incident.service.name,
      environment: incident.environment,
      title: incident.title,
      description: incident.description,
    }).catch((): IncidentContext['similarIncidents'] => []);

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

    const hub = await McpHub.launch(buildReadServers(integrations, await this.serviceLabels(investigation.organizationId)));

    try {
      const graph = buildInvestigationGraph(
        {
          llm,
          budget,
          hub,
          repo,
          integrationIds: integrationIdsByServer(integrations),
          maxIterations: this.options.llmEnv.INVESTIGATION_MAX_ITERATIONS,
          maxToolCalls: this.options.llmEnv.AGENT_MAX_TOOL_CALLS,
        },
        this.options.checkpointer,
      );
      const config = { configurable: { thread_id: investigation.threadId }, recursionLimit: 60 };
      const existing = await graph.getState(config);
      const finished = existing.next.length === 0 && existing.values?.outcome;
      const finalState = finished
        ? existing.values
        : existing.next.length > 0
          ? await graph.invoke(null, config)
          : await graph.invoke({ investigationId: investigation.id, incident: context }, config);

      if (finalState.outcome === 'awaiting_approval' && finalState.recoveryPlan) {
        await this.ensureApproval(finalState.recoveryPlan as PlanRef);
      } else {
        await prisma.$transaction([
          prisma.investigation.update({ where: { id: investigation.id }, data: { status: 'COMPLETED', completedAt: new Date() } }),
          prisma.incident.update({ where: { id: incident.id }, data: { status: 'OPEN' } }),
        ]);
        await repo.publish(investigation.id, 'investigation.completed', { outcome: finalState.outcome });
      }

      return { skipped: false, outcome: finalState.outcome, usage: budget.snapshot() };
    } catch (investigationError) {
      const message = (investigationError as Error).message.slice(0, 1000);

      if (!finalAttempt) {
        await prisma.investigation.update({
          where: { id: investigation.id },
          data: { status: 'QUEUED', error: `Tentativa falhou (será retomada do checkpoint): ${message}` },
        });
        await repo.publish(investigation.id, 'investigation.retrying', { error: message });
        throw investigationError;
      }

      await prisma.investigation.update({
        where: { id: investigation.id },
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
      await repo.publish(investigation.id, 'investigation.failed', { error: message });
      throw investigationError;
    } finally {
      await hub.close();
    }
  }
}
