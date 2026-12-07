import type { VerificationCheck } from '@aiops/shared-schemas';
import type { InvestigationEventType } from '@aiops/shared-types';
import { z } from 'zod';
import type { ExecutionSnapshot, PlanStep } from '../../recovery/authorization.js';

export interface StoredPlan {
  id: string;
  organizationId: string;
  investigationId: string;
  incidentId: string;
  serviceId: string;
  serviceName: string;
  environment: string;
  version: number;
  planHash: string;
  riskLevel: 'low' | 'medium' | 'high';
  steps: PlanStep[];
  verification: VerificationCheck[];
}

export interface StepResult {
  operation: string;
  ok: boolean;
  result?: unknown;
  error?: string;
}

export interface VerificationResult {
  passed: boolean;
  checks: Array<{ description: string; kind: string; passed: boolean; observed: number | string | null; threshold?: number }>;
}

/** Decisão humana entregue na retomada (registrada antes pela API). */
export interface HumanDecision {
  approvalId: string;
  decision: 'APPROVED' | 'REJECTED';
  decidedById: string;
}

export interface RiskAssessment {
  level: 'low' | 'medium' | 'high';
  factors: string[];
}

/** Efeitos colaterais do grafo (persistência, execução via Recovery MCP, verificação, eventos). */
export interface RecoveryDeps {
  loadPlan(planId: string): Promise<StoredPlan>;
  createPendingApproval(plan: StoredPlan, risk: RiskAssessment): Promise<{ approvalId: string; expiresAt: string }>;
  loadExecutionSnapshot(approvalId: string): Promise<ExecutionSnapshot>;
  markBlocked(plan: StoredPlan, approvalId: string, reason: string): Promise<void>;
  markRejected(plan: StoredPlan, approvalId: string): Promise<void>;
  markExecuting(plan: StoredPlan, approvalId: string): Promise<void>;
  executeStep(step: PlanStep, ctx: { approvalId: string; planHash: string; plan: StoredPlan }): Promise<StepResult>;
  verify(plan: StoredPlan): Promise<VerificationResult>;
  finalize(plan: StoredPlan, approvalId: string, outcome: { steps: StepResult[]; verification: VerificationResult | null; success: boolean }): Promise<void>;
  publish(investigationId: string, type: InvestigationEventType, data: Record<string, unknown>): Promise<void>;
}

/**
 * Estado do Recovery Approval Graph (zod, padrão do projeto de referência). Mesmos nomes de canais
 * da versão anterior para que aprovações pausadas no PostgresSaver continuem retomáveis.
 */
export const ApprovalStateSchema = z.object({
  planId: z.string(),
  plan: z.custom<StoredPlan | null>().default(null),
  risk: z.custom<RiskAssessment | null>().default(null),
  approvalId: z.string().nullable().default(null),
  decision: z.custom<HumanDecision | null>().default(null),
  authorizedHash: z.string().nullable().default(null),
  stepResults: z.custom<StepResult[]>().default(() => []),
  verification: z.custom<VerificationResult | null>().default(null),
  outcome: z.enum(['invalid_plan', 'rejected', 'blocked', 'executed', 'failed']).nullable().default(null),
  reason: z.string().nullable().default(null),
});

export type ApprovalGraphState = z.infer<typeof ApprovalStateSchema>;
export type ApprovalUpdate = Partial<ApprovalGraphState>;

export function requirePlan(state: Pick<ApprovalGraphState, 'plan'>): StoredPlan {
  if (!state.plan) throw new Error('approval graph: plano ausente no estado');
  return state.plan;
}
