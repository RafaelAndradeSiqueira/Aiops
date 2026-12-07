import { canonicalJson, computePlanHash, operationParamsOf, recoveryOperationSchema, type PlanStep } from '@aiops/shared-schemas';
import { hasPermission, type Role } from '@aiops/shared-types';

export interface ExecutionSnapshot {
  now: Date;
  approval: {
    id: string;
    organizationId: string;
    status: string;
    planHash: string;
    planVersion: number;
    serviceId: string;
    environment: string;
    expiresAt: Date;
    decidedById: string | null;
    operationParams: unknown;
  };
  plan: {
    id: string;
    organizationId: string;
    version: number;
    latestVersion: number;
    serviceId: string;
    environment: string;
    steps: PlanStep[];
    planHash: string;
    status: string;
  };
  approverRole: Role | null;
  investigationStatus: string;
  incidentStatus: string;
}

export type AuthorizationResult = { ok: true; planHash: string } | { ok: false; reason: string };

export function checkExecutionAuthorization(snapshot: ExecutionSnapshot): AuthorizationResult {
  const { approval: approval, plan: plan } = snapshot;

  if (approval.status !== 'APPROVED') return { ok: false, reason: `Aprovação não está APPROVED (status ${approval.status})` };
  if (snapshot.now.getTime() >= approval.expiresAt.getTime()) return { ok: false, reason: 'Aprovação expirada' };
  if (!approval.decidedById || !snapshot.approverRole) return { ok: false, reason: 'Aprovador não é mais membro da organização' };
  if (!hasPermission(snapshot.approverRole, 'approvals:decide')) return { ok: false, reason: `Papel ${snapshot.approverRole} não pode aprovar operações` };
  if (approval.organizationId !== plan.organizationId) return { ok: false, reason: 'Organização da aprovação difere da do plano' };
  if (plan.version !== plan.latestVersion) return { ok: false, reason: `Plano v${plan.version} foi substituído pela v${plan.latestVersion}` };
  if (approval.planVersion !== plan.version) return { ok: false, reason: 'Versão do plano aprovada difere da atual' };
  if (approval.serviceId !== plan.serviceId || approval.environment !== plan.environment)
    return { ok: false, reason: 'Serviço/ambiente da aprovação diferem do plano' };

  for (const step of plan.steps) {
    const parsed = recoveryOperationSchema.safeParse({ operation: step.operation, params: step.params });

    if (!parsed.success) return { ok: false, reason: `Operação fora do catálogo ou parâmetros inválidos: ${step.operation}` };
  }

  const recomputed = computePlanHash({
    organizationId: plan.organizationId,
    serviceId: plan.serviceId,
    environment: plan.environment,
    planId: plan.id,
    planVersion: plan.version,
    steps: plan.steps,
  });

  if (recomputed !== plan.planHash) return { ok: false, reason: 'Hash do plano não confere com o conteúdo persistido (plano alterado)' };
  if (recomputed !== approval.planHash) return { ok: false, reason: 'Hash do plano difere do hash aprovado' };
  if (canonicalJson(approval.operationParams) !== canonicalJson(operationParamsOf(plan.steps)))
    return { ok: false, reason: 'Parâmetros aprovados diferem dos parâmetros do plano' };
  if (plan.status !== 'APPROVED') return { ok: false, reason: `Plano em estado ${plan.status}` };
  if (!['AWAITING_APPROVAL', 'EXECUTING'].includes(snapshot.investigationStatus))
    return { ok: false, reason: `Investigação em estado ${snapshot.investigationStatus}` };
  if (['RESOLVED', 'CLOSED'].includes(snapshot.incidentStatus)) return { ok: false, reason: `Incidente já está ${snapshot.incidentStatus}` };

  return { ok: true, planHash: recomputed };
}
