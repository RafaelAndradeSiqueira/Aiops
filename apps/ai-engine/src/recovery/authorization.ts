import { canonicalJson, hashCanonical, recoveryOperationSchema, type ApprovalBinding } from '@aiops/shared-schemas';
import { hasPermission, type Role } from '@aiops/shared-types';

export interface PlanStep {
  operation: string;
  params: Record<string, unknown>;
  rationale?: string;
}

/** Hash canônico que vincula a aprovação ao plano imutável e ao seu escopo. */
export function computePlanHash(binding: ApprovalBinding): string {
  return hashCanonical({
    organizationId: binding.organizationId,
    serviceId: binding.serviceId,
    environment: binding.environment,
    planId: binding.planId,
    planVersion: binding.planVersion,
    steps: binding.steps.map((s) => ({ operation: s.operation, params: s.params })),
  });
}

export const operationParamsOf = (steps: PlanStep[]) => steps.map((s) => ({ operation: s.operation, params: s.params }));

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
  /** Papel ATUAL do aprovador na organização (revalidado no momento da execução). */
  approverRole: Role | null;
  investigationStatus: string;
  incidentStatus: string;
}

export type AuthorizationResult = { ok: true; planHash: string } | { ok: false; reason: string };

/**
 * Regra obrigatória de execução. Avaliada pelo backend (código), nunca pelo LLM.
 * Qualquer divergência entre aprovação e plano invalida a execução.
 */
export function checkExecutionAuthorization(s: ExecutionSnapshot): AuthorizationResult {
  const { approval: a, plan: p } = s;
  if (a.status !== 'APPROVED') return { ok: false, reason: `Aprovação não está APPROVED (status ${a.status})` };
  if (s.now.getTime() >= a.expiresAt.getTime()) return { ok: false, reason: 'Aprovação expirada' };
  if (!a.decidedById || !s.approverRole) return { ok: false, reason: 'Aprovador não é mais membro da organização' };
  if (!hasPermission(s.approverRole, 'approvals:decide')) return { ok: false, reason: `Papel ${s.approverRole} não pode aprovar operações` };
  if (a.organizationId !== p.organizationId) return { ok: false, reason: 'Organização da aprovação difere da do plano' };
  if (p.version !== p.latestVersion) return { ok: false, reason: `Plano v${p.version} foi substituído pela v${p.latestVersion}` };
  if (a.planVersion !== p.version) return { ok: false, reason: 'Versão do plano aprovada difere da atual' };
  if (a.serviceId !== p.serviceId || a.environment !== p.environment) return { ok: false, reason: 'Serviço/ambiente da aprovação diferem do plano' };
  for (const step of p.steps) {
    const parsed = recoveryOperationSchema.safeParse({ operation: step.operation, params: step.params });
    if (!parsed.success) return { ok: false, reason: `Operação fora do catálogo ou parâmetros inválidos: ${step.operation}` };
  }
  const recomputed = computePlanHash({
    organizationId: p.organizationId,
    serviceId: p.serviceId,
    environment: p.environment,
    planId: p.id,
    planVersion: p.version,
    steps: p.steps as ApprovalBinding['steps'],
  });
  if (recomputed !== p.planHash) return { ok: false, reason: 'Hash do plano não confere com o conteúdo persistido (plano alterado)' };
  if (recomputed !== a.planHash) return { ok: false, reason: 'Hash do plano difere do hash aprovado' };
  if (canonicalJson(a.operationParams) !== canonicalJson(operationParamsOf(p.steps))) return { ok: false, reason: 'Parâmetros aprovados diferem dos parâmetros do plano' };
  if (p.status !== 'APPROVED') return { ok: false, reason: `Plano em estado ${p.status}` };
  if (!['AWAITING_APPROVAL', 'EXECUTING'].includes(s.investigationStatus)) return { ok: false, reason: `Investigação em estado ${s.investigationStatus}` };
  if (['RESOLVED', 'CLOSED'].includes(s.incidentStatus)) return { ok: false, reason: `Incidente já está ${s.incidentStatus}` };
  return { ok: true, planHash: recomputed };
}
