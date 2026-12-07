import { Prisma, type PrismaClient } from '@aiops/database';
import { computePlanHash, type AgentResult, type RecoveryPlanDraft } from '@aiops/shared-schemas';
import type { InvestigationEvent, InvestigationEventType } from '@aiops/shared-types';
import type { Diagnosis, EngineRepository, EvidenceRecord, RankedHypothesis, ToolCallLog } from './ports.js';

export type EventPublisher = (event: InvestigationEvent) => Promise<void>;

const json = (value: unknown) => value as Prisma.InputJsonValue;

export class PrismaEngineRepository implements EngineRepository {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly organizationId: string,
    private readonly incidentId: string,
    private readonly publisher: EventPublisher,
  ) {}

  async agentStarted(execution: { investigationId: string; agent: string; iteration: number; objective: string }) {
    const row = await this.prisma.agentExecution.create({
      data: {
        organizationId: this.organizationId,
        investigationId: execution.investigationId,
        agentName: execution.agent,
        iteration: execution.iteration,
        objective: execution.objective,
      },
    });

    return row.id;
  }

  async agentFinished(
    id: string,
    outcome: { status: 'COMPLETED' | 'PARTIAL' | 'FAILED'; result?: AgentResult; toolCalls: ToolCallLog[]; tokens: number; error?: string },
  ) {
    await this.prisma.agentExecution.update({
      where: { id },
      data: {
        status: outcome.status,
        summary: outcome.result?.summary ?? null,
        output: outcome.result ? json(outcome.result) : Prisma.DbNull,
        toolCalls: json(outcome.toolCalls),
        toolCallCount: outcome.toolCalls.length,
        tokens: outcome.tokens,
        error: outcome.error ?? null,
        completedAt: new Date(),
      },
    });
  }

  async saveEvidence(investigationId: string, executionId: string | null, evidence: EvidenceRecord) {
    await this.prisma.evidence.create({
      data: {
        id: evidence.id,
        organizationId: this.organizationId,
        investigationId,
        agentExecutionId: executionId,
        provider: evidence.provider,
        integrationId: evidence.integrationId,
        resource: evidence.resource,
        type: evidence.type,
        timestamp: new Date(evidence.timestamp),
        content: json({ status: evidence.status, tool: evidence.tool, data: evidence.content }),
        sourceReference: evidence.sourceReference || 'n/a',
        collectedAt: new Date(evidence.collectedAt),
        hash: evidence.hash,
      },
    });
  }

  async savePlan(investigationId: string, plan: unknown) {
    await this.prisma.investigation.update({ where: { id: investigationId }, data: { plan: json(plan) } });
  }

  async saveHypotheses(investigationId: string, iteration: number, hyps: RankedHypothesis[]) {
    await this.prisma.$transaction([
      this.prisma.hypothesis.deleteMany({ where: { investigationId, iteration } }),
      this.prisma.hypothesis.createMany({
        data: hyps.map((hypothesis) => ({
          organizationId: this.organizationId,
          investigationId,
          iteration,
          rank: hypothesis.rank,
          title: hypothesis.title,
          description: hypothesis.description,
          category: hypothesis.category,
          supportingEvidenceIds: hypothesis.supportingEvidenceIds,
          contradictingEvidenceIds: hypothesis.contradictingEvidenceIds,
          confidence: hypothesis.confidence,
          coverage: hypothesis.coverage,
          score: hypothesis.score,
          status: hypothesis.status,
        })),
      }),
    ]);
  }

  async saveDiagnosis(investigationId: string, diagnosis: Diagnosis | null, summary: string) {
    await this.prisma.investigation.update({ where: { id: investigationId }, data: { diagnosis: diagnosis ? json(diagnosis) : Prisma.DbNull, summary } });
    await this.history(
      diagnosis?.conclusive ? 'diagnosis' : 'investigation_inconclusive',
      diagnosis?.conclusive ? `Causa raiz mais provável: ${diagnosis.title}` : summary,
      { investigationId, confidence: diagnosis?.confidence ?? null },
    );
  }

  async createRecoveryPlan(planRequest: { investigationId: string; draft: RecoveryPlanDraft }) {
    const incident = await this.prisma.incident.findUniqueOrThrow({ where: { id: this.incidentId }, select: { serviceId: true, environment: true } });

    return this.prisma.$transaction(async (tx) => {
      const last = await tx.recoveryPlan.findFirst({ where: { investigationId: planRequest.investigationId }, orderBy: { version: 'desc' } });
      const version = (last?.version ?? 0) + 1;

      if (last)
        await tx.recoveryPlan.updateMany({
          where: { investigationId: planRequest.investigationId, status: { in: ['DRAFT', 'PENDING_APPROVAL'] } },
          data: { status: 'SUPERSEDED' },
        });
      const steps = planRequest.draft.steps.map((step) => ({ operation: step.operation, params: step.params, rationale: step.rationale }));
      const created = await tx.recoveryPlan.create({
        data: {
          organizationId: this.organizationId,
          investigationId: planRequest.investigationId,
          serviceId: incident.serviceId,
          environment: incident.environment,
          version,
          summary: planRequest.draft.summary,
          steps: json(steps),
          preconditions: json(planRequest.draft.preconditions),
          risks: json(planRequest.draft.risks),
          riskLevel: planRequest.draft.riskLevel,
          expectedImpact: planRequest.draft.expectedImpact,
          verification: json(planRequest.draft.verification),
          rollbackStrategy: planRequest.draft.rollbackStrategy,
          planHash: 'pending',
        },
      });
      const planHash = computePlanHash({
        organizationId: this.organizationId,
        serviceId: incident.serviceId,
        environment: incident.environment,
        planId: created.id,
        planVersion: version,
        steps,
      });

      await tx.recoveryPlan.update({ where: { id: created.id }, data: { planHash } });

      return { planId: created.id, version, planHash, serviceId: incident.serviceId, environment: incident.environment };
    });
  }

  async updateUsage(investigationId: string, usage: { llmCalls: number; toolCalls: number; totalTokens: number; costUsd: number | null; iterations: number }) {
    await this.prisma.investigation.update({
      where: { id: investigationId },
      data: {
        llmCalls: usage.llmCalls,
        toolCalls: usage.toolCalls,
        totalTokens: usage.totalTokens,
        iterations: usage.iterations,
        ...(usage.costUsd !== null ? { costUsd: usage.costUsd } : {}),
      },
    });
  }

  async publish(investigationId: string, type: InvestigationEventType, data: Record<string, unknown>) {
    await this.publisher({ type, investigationId, organizationId: this.organizationId, at: new Date().toISOString(), data });
  }

  async history(eventType: string, message: string, data: Record<string, unknown> = {}, actorUserId?: string) {
    await this.prisma.incidentHistory.create({
      data: {
        organizationId: this.organizationId,
        incidentId: this.incidentId,
        eventType,
        message: message.slice(0, 1000),
        data: json(data),
        actorUserId: actorUserId ?? null,
      },
    });
  }
}
