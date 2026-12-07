import type { Prisma, PrismaClient } from '@aiops/database';
import { operationParamsOf, type PlanStep, type VerificationCheck } from '@aiops/shared-schemas';
import type { InvestigationEventType, Role } from '@aiops/shared-types';
import type { RecoveryDeps, StepResult, StoredPlan, VerificationResult } from '../graph/approval/state.js';
import type { McpHub } from '../mcp/hub.js';
import type { EventPublisher } from '../persistence/prisma-repository.js';
import type { ExecutionSnapshot } from './authorization.js';

const json = (value: unknown) => value as Prisma.InputJsonValue;

export interface RecoveryRuntime {
  prisma: PrismaClient;
  publisher: EventPublisher;
  recoveryHub: (organizationId: string) => Promise<McpHub>;
  observabilityHub: (organizationId: string, services: string[]) => Promise<McpHub>;
  approvalTtlMinutes: number;
  verification: { attempts: number; intervalMs: number };
  onRecovered?: (info: { organizationId: string; incidentId: string; investigationId: string; planId: string }) => Promise<void>;
  healthCheck?: (url: string) => Promise<boolean>;
}

export function createPrismaRecoveryDeps(runtime: RecoveryRuntime): RecoveryDeps {
  const { prisma } = runtime;

  const audit = (
    organizationId: string,
    action: string,
    resourceType: string,
    resourceId: string,
    data: Record<string, unknown>,
    actor: { type: 'SYSTEM' | 'USER' | 'AGENT'; id?: string | null } = { type: 'SYSTEM' },
  ) =>
    prisma.auditLog.create({
      data: { organizationId, actorType: actor.type, actorId: actor.id ?? 'recovery-executor', action, resourceType, resourceId, data: json(data) },
    });

  const history = (plan: StoredPlan, eventType: string, message: string, data: Record<string, unknown> = {}) =>
    prisma.incidentHistory.create({ data: { organizationId: plan.organizationId, incidentId: plan.incidentId, eventType, message, data: json(data) } });

  const publish = (investigationId: string, type: InvestigationEventType, data: Record<string, unknown>) =>
    prisma.investigation
      .findUniqueOrThrow({ where: { id: investigationId }, select: { organizationId: true } })
      .then((investigation) => runtime.publisher({ type, investigationId, organizationId: investigation.organizationId, at: new Date().toISOString(), data }));

  return {
    async loadPlan(planId) {
      const plan = await prisma.recoveryPlan.findUniqueOrThrow({
        where: { id: planId },
        include: { investigation: { select: { incidentId: true } }, service: { select: { name: true, telemetry: true } } },
      });
      const telemetry = (plan.service.telemetry ?? {}) as { prometheusJob?: string };

      return {
        id: plan.id,
        organizationId: plan.organizationId,
        investigationId: plan.investigationId,
        incidentId: plan.investigation.incidentId,
        serviceId: plan.serviceId,
        serviceName: telemetry.prometheusJob ?? plan.service.name,
        environment: plan.environment,
        version: plan.version,
        planHash: plan.planHash,
        riskLevel: plan.riskLevel as StoredPlan['riskLevel'],
        steps: plan.steps as unknown as PlanStep[],
        verification: plan.verification as unknown as VerificationCheck[],
      };
    },

    async createPendingApproval(plan, risk) {
      const existing = await prisma.approval.findFirst({ where: { recoveryPlanId: plan.id, status: 'PENDING' } });

      if (existing) return { approvalId: existing.id, expiresAt: existing.expiresAt.toISOString() };
      const expiresAt = new Date(Date.now() + runtime.approvalTtlMinutes * 60_000);
      const approval = await prisma.$transaction(async (tx) => {
        const created = await tx.approval.create({
          data: {
            organizationId: plan.organizationId,
            recoveryPlanId: plan.id,
            planHash: plan.planHash,
            planVersion: plan.version,
            serviceId: plan.serviceId,
            environment: plan.environment,
            operationParams: json(operationParamsOf(plan.steps)),
            expiresAt,
          },
        });

        await tx.recoveryPlan.update({ where: { id: plan.id }, data: { status: 'PENDING_APPROVAL', riskLevel: risk.level } });
        await tx.investigation.update({ where: { id: plan.investigationId }, data: { status: 'AWAITING_APPROVAL' } });
        await tx.incident.update({ where: { id: plan.incidentId }, data: { status: 'AWAITING_APPROVAL' } });

        return created;
      });

      await history(plan, 'approval_requested', `Aprovação solicitada para o plano v${plan.version} (risco ${risk.level})`, {
        approvalId: approval.id,
        factors: risk.factors,
      });
      await audit(
        plan.organizationId,
        'approval.requested',
        'approval',
        approval.id,
        { planId: plan.id, planHash: plan.planHash, risk },
        { type: 'AGENT', id: 'recovery_planner' },
      );

      return { approvalId: approval.id, expiresAt: expiresAt.toISOString() };
    },

    async loadExecutionSnapshot(approvalId): Promise<ExecutionSnapshot> {
      const approval = await prisma.approval.findUniqueOrThrow({
        where: { id: approvalId },
        include: { recoveryPlan: { include: { investigation: { include: { incident: { select: { status: true } } } } } } },
      });
      const plan = approval.recoveryPlan;
      const latest = await prisma.recoveryPlan.aggregate({ where: { investigationId: plan.investigationId }, _max: { version: true } });
      const member = approval.decidedById
        ? await prisma.organizationMember.findUnique({
            where: { organizationId_userId: { organizationId: approval.organizationId, userId: approval.decidedById } },
          })
        : null;

      return {
        now: new Date(),
        approval: {
          id: approval.id,
          organizationId: approval.organizationId,
          status: approval.status,
          planHash: approval.planHash,
          planVersion: approval.planVersion,
          serviceId: approval.serviceId,
          environment: approval.environment,
          expiresAt: approval.expiresAt,
          decidedById: approval.decidedById,
          operationParams: approval.operationParams,
        },
        plan: {
          id: plan.id,
          organizationId: plan.organizationId,
          version: plan.version,
          latestVersion: latest._max.version ?? plan.version,
          serviceId: plan.serviceId,
          environment: plan.environment,
          steps: plan.steps as unknown as PlanStep[],
          planHash: plan.planHash,
          status: plan.status,
        },
        approverRole: (member?.role as Role | undefined) ?? null,
        investigationStatus: plan.investigation.status,
        incidentStatus: plan.investigation.incident.status,
      };
    },

    async markBlocked(plan, approvalId, reason) {
      await prisma.$transaction([
        prisma.approval.update({ where: { id: approvalId }, data: { status: 'INVALIDATED', invalidReason: reason } }),
        prisma.recoveryPlan.update({ where: { id: plan.id }, data: { status: 'FAILED', executionResult: json({ blocked: true, reason }) } }),
        prisma.investigation.update({ where: { id: plan.investigationId }, data: { status: 'COMPLETED', completedAt: new Date() } }),
        prisma.incident.update({ where: { id: plan.incidentId }, data: { status: 'INVESTIGATING' } }),
      ]);
      await history(plan, 'recovery_blocked', `Execução bloqueada: ${reason}`, { approvalId });
      await audit(plan.organizationId, 'recovery.blocked', 'approval', approvalId, { reason, planHash: plan.planHash });
      await publish(plan.investigationId, 'investigation.completed', { outcome: 'blocked', reason });
    },

    async markRejected(plan, approvalId) {
      await prisma.$transaction([
        prisma.recoveryPlan.update({ where: { id: plan.id }, data: { status: 'REJECTED' } }),
        prisma.investigation.update({ where: { id: plan.investigationId }, data: { status: 'COMPLETED', completedAt: new Date() } }),
        prisma.incident.update({ where: { id: plan.incidentId }, data: { status: 'INVESTIGATING' } }),
      ]);
      await history(plan, 'recovery_rejected', 'Plano de recuperação rejeitado pelo aprovador; nenhuma ação executada', { approvalId });
      await publish(plan.investigationId, 'investigation.completed', { outcome: 'rejected' });
    },

    async markExecuting(plan, approvalId) {
      await prisma.$transaction([
        prisma.recoveryPlan.update({ where: { id: plan.id }, data: { status: 'EXECUTING' } }),
        prisma.investigation.update({ where: { id: plan.investigationId }, data: { status: 'EXECUTING' } }),
        prisma.incident.update({ where: { id: plan.incidentId }, data: { status: 'RECOVERING' } }),
      ]);
      await history(plan, 'recovery_started', `Execução do plano v${plan.version} iniciada`, { approvalId });
    },

    async executeStep(step, executionContext): Promise<StepResult> {
      const hub = await runtime.recoveryHub(executionContext.plan.organizationId);

      try {
        const { envelope: toolEnvelope } = await hub.call(`recovery__${step.operation}`, {
          ...step.params,
          approvalId: executionContext.approvalId,
          planHash: executionContext.planHash,
        });

        await audit(executionContext.plan.organizationId, 'recovery.step', 'recovery_plan', executionContext.plan.id, {
          operation: step.operation,
          params: step.params,
          approvalId: executionContext.approvalId,
          planHash: executionContext.planHash,
          status: toolEnvelope.status,
          message: toolEnvelope.message ?? null,
        });

        if (toolEnvelope.status === 'ok') return { operation: step.operation, ok: true, result: toolEnvelope.data };

        return { operation: step.operation, ok: false, error: toolEnvelope.message ?? toolEnvelope.status };
      } finally {
        await hub.close();
      }
    },

    async verify(plan): Promise<VerificationResult> {
      const hub = await runtime.observabilityHub(plan.organizationId, [plan.serviceName]);
      const service = await prisma.service.findUniqueOrThrow({ where: { id: plan.serviceId }, select: { healthUrl: true } });

      try {
        let last: VerificationResult = { passed: false, checks: [] };

        for (let attempt = 0; attempt < runtime.verification.attempts; attempt++) {
          if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, runtime.verification.intervalMs));
          const checks: VerificationResult['checks'] = [];

          for (const verificationCheck of plan.verification) {
            if (verificationCheck.kind === 'health_endpoint_ok') {
              const healthy = service.healthUrl && runtime.healthCheck ? await runtime.healthCheck(service.healthUrl) : null;

              checks.push({
                description: verificationCheck.description,
                kind: verificationCheck.kind,
                passed: healthy === true,
                observed: healthy === null ? 'sem healthUrl' : healthy ? 'ok' : 'falha',
              });
              continue;
            }

            const promql =
              verificationCheck.kind === 'error_rate_below'
                ? `sum(rate(http_requests_total{job="${plan.serviceName}",status=~"5..|409"}[1m])) / clamp_min(sum(rate(http_requests_total{job="${plan.serviceName}"}[1m])), 0.001)`
                : `histogram_quantile(0.95, sum by (le) (rate(http_request_duration_seconds_bucket{job="${plan.serviceName}",route!~"/lab.*|/deps.*"}[1m])))`;
            const { envelope: metricsEnvelope } = await hub.call('observability__query_metrics', { promql });
            const value = (metricsEnvelope.data as { result?: Array<{ value: number }> } | null)?.result?.[0]?.value ?? null;
            const threshold =
              verificationCheck.kind === 'p95_latency_below_ms' ? (verificationCheck.threshold ?? 1000) / 1000 : (verificationCheck.threshold ?? 0.02);

            checks.push({
              description: verificationCheck.description,
              kind: verificationCheck.kind,
              passed: value !== null && Number.isFinite(value) && value < threshold,
              observed: value,
              threshold: verificationCheck.threshold,
            });
          }

          last = { passed: checks.length > 0 && checks.every((checkResult) => checkResult.passed), checks };
          if (last.passed) break;
        }

        return last;
      } finally {
        await hub.close();
      }
    },

    async finalize(plan, approvalId, outcome) {
      await prisma.$transaction([
        prisma.recoveryPlan.update({
          where: { id: plan.id },
          data: { status: outcome.success ? 'EXECUTED' : 'FAILED', executionResult: json({ steps: outcome.steps, verification: outcome.verification }) },
        }),
        prisma.approval.update({ where: { id: approvalId }, data: { status: 'EXECUTED', executedAt: new Date() } }),
        prisma.investigation.update({ where: { id: plan.investigationId }, data: { status: 'COMPLETED', completedAt: new Date() } }),
        prisma.incident.update({
          where: { id: plan.incidentId },
          data: outcome.success ? { status: 'RESOLVED', resolvedAt: new Date() } : { status: 'INVESTIGATING' },
        }),
      ]);
      await history(
        plan,
        outcome.success ? 'recovery_verified' : 'recovery_failed',
        outcome.success ? 'Recuperação executada e verificada; incidente resolvido' : 'Recuperação executada, mas a verificação não confirmou a resolução',
        { approvalId, verification: outcome.verification },
      );
      await audit(plan.organizationId, outcome.success ? 'recovery.succeeded' : 'recovery.failed', 'recovery_plan', plan.id, {
        approvalId,
        steps: outcome.steps.map((step) => ({ operation: step.operation, ok: step.ok })),
        verification: outcome.verification?.passed ?? null,
      });
      await publish(plan.investigationId, 'investigation.completed', {
        outcome: outcome.success ? 'resolved' : 'recovery_failed',
        verification: outcome.verification,
      });
      if (outcome.success)
        await runtime.onRecovered?.({
          organizationId: plan.organizationId,
          incidentId: plan.incidentId,
          investigationId: plan.investigationId,
          planId: plan.id,
        });
    },

    publish,
  };
}
