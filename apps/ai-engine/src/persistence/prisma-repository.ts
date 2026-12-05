import { Prisma, type PrismaClient } from '@aiops/database';
import type { AgentResult, RecoveryPlanDraft } from '@aiops/shared-schemas';
import type { InvestigationEvent, InvestigationEventType } from '@aiops/shared-types';
import { computePlanHash, operationParamsOf } from '../recovery/authorization.js';
import type { Diagnosis, EngineRepository, EvidenceRecord, RankedHypothesis, ToolCallLog } from './ports.js';

export type EventPublisher = (event: InvestigationEvent) => Promise<void>;

const json = (v: unknown) => v as Prisma.InputJsonValue;

/** Implementação Prisma da porta de persistência do motor (escopo: uma organização). */
export class PrismaEngineRepository implements EngineRepository {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly organizationId: string,
    private readonly incidentId: string,
    private readonly publisher: EventPublisher,
  ) {}

  async agentStarted(i: { investigationId: string; agent: string; iteration: number; objective: string }) {
    const row = await this.prisma.agentExecution.create({
      data: { organizationId: this.organizationId, investigationId: i.investigationId, agentName: i.agent, iteration: i.iteration, objective: i.objective },
    });
    return row.id;
  }

  async agentFinished(
    id: string,
    i: { status: 'COMPLETED' | 'PARTIAL' | 'FAILED'; result?: AgentResult; toolCalls: ToolCallLog[]; tokens: number; error?: string },
  ) {
    await this.prisma.agentExecution.update({
      where: { id },
      data: {
        status: i.status,
        summary: i.result?.summary ?? null,
        output: i.result ? json(i.result) : Prisma.DbNull,
        toolCalls: json(i.toolCalls),
        toolCallCount: i.toolCalls.length,
        tokens: i.tokens,
        error: i.error ?? null,
        completedAt: new Date(),
      },
    });
  }

  async saveEvidence(investigationId: string, executionId: string | null, e: EvidenceRecord) {
    await this.prisma.evidence.create({
      data: {
        id: e.id,
        organizationId: this.organizationId,
        investigationId,
        agentExecutionId: executionId,
        provider: e.provider,
        integrationId: e.integrationId,
        resource: e.resource,
        type: e.type,
        timestamp: new Date(e.timestamp),
        content: json({ status: e.status, tool: e.tool, data: e.content }),
        sourceReference: e.sourceReference || 'n/a',
        collectedAt: new Date(e.collectedAt),
        hash: e.hash,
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
        data: hyps.map((h) => ({
          organizationId: this.organizationId,
          investigationId,
          iteration,
          rank: h.rank,
          title: h.title,
          description: h.description,
          category: h.category,
          supportingEvidenceIds: h.supportingEvidenceIds,
          contradictingEvidenceIds: h.contradictingEvidenceIds,
          confidence: h.confidence,
          coverage: h.coverage,
          score: h.score,
          status: h.status,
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

  async createRecoveryPlan(i: { investigationId: string; draft: RecoveryPlanDraft }) {
    const incident = await this.prisma.incident.findUniqueOrThrow({ where: { id: this.incidentId }, select: { serviceId: true, environment: true } });
    return this.prisma.$transaction(async (tx) => {
      const last = await tx.recoveryPlan.findFirst({ where: { investigationId: i.investigationId }, orderBy: { version: 'desc' } });
      const version = (last?.version ?? 0) + 1;
      if (last)
        await tx.recoveryPlan.updateMany({
          where: { investigationId: i.investigationId, status: { in: ['DRAFT', 'PENDING_APPROVAL'] } },
          data: { status: 'SUPERSEDED' },
        });
      const steps = i.draft.steps.map((s) => ({ operation: s.operation, params: s.params, rationale: s.rationale }));
      const created = await tx.recoveryPlan.create({
        data: {
          organizationId: this.organizationId,
          investigationId: i.investigationId,
          serviceId: incident.serviceId,
          environment: incident.environment,
          version,
          summary: i.draft.summary,
          steps: json(steps),
          preconditions: json(i.draft.preconditions),
          risks: json(i.draft.risks),
          riskLevel: i.draft.riskLevel,
          expectedImpact: i.draft.expectedImpact,
          verification: json(i.draft.verification),
          rollbackStrategy: i.draft.rollbackStrategy,
          planHash: 'pending',
        },
      });
      const planHash = computePlanHash({
        organizationId: this.organizationId,
        serviceId: incident.serviceId,
        environment: incident.environment,
        planId: created.id,
        planVersion: version,
        steps: operationParamsOf(steps) as never,
      });
      await tx.recoveryPlan.update({ where: { id: created.id }, data: { planHash } });
      return { planId: created.id, version, planHash, serviceId: incident.serviceId, environment: incident.environment };
    });
  }

  async updateUsage(investigationId: string, u: { llmCalls: number; toolCalls: number; totalTokens: number; costUsd: number | null; iterations: number }) {
    await this.prisma.investigation.update({
      where: { id: investigationId },
      data: {
        llmCalls: u.llmCalls,
        toolCalls: u.toolCalls,
        totalTokens: u.totalTokens,
        iterations: u.iterations,
        ...(u.costUsd !== null ? { costUsd: u.costUsd } : {}),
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
