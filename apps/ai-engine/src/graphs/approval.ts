import { Annotation, END, interrupt, START, StateGraph, type BaseCheckpointSaver } from '@langchain/langgraph';
import { RECOVERY_OPERATIONS, recoveryOperationSchema, type VerificationCheck } from '@aiops/shared-schemas';
import type { InvestigationEventType } from '@aiops/shared-types';
import type { ExecutionSnapshot, PlanStep } from '../recovery/authorization.js';
import { checkExecutionAuthorization } from '../recovery/authorization.js';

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

export interface RecoveryDeps {
  loadPlan(planId: string): Promise<StoredPlan>;
  createPendingApproval(plan: StoredPlan, risk: { level: 'low' | 'medium' | 'high'; factors: string[] }): Promise<{ approvalId: string; expiresAt: string }>;
  loadExecutionSnapshot(approvalId: string): Promise<ExecutionSnapshot>;
  markBlocked(plan: StoredPlan, approvalId: string, reason: string): Promise<void>;
  markRejected(plan: StoredPlan, approvalId: string): Promise<void>;
  markExecuting(plan: StoredPlan, approvalId: string): Promise<void>;
  executeStep(step: PlanStep, ctx: { approvalId: string; planHash: string; plan: StoredPlan }): Promise<StepResult>;
  verify(plan: StoredPlan): Promise<VerificationResult>;
  finalize(plan: StoredPlan, approvalId: string, outcome: { steps: StepResult[]; verification: VerificationResult | null; success: boolean }): Promise<void>;
  publish(investigationId: string, type: InvestigationEventType, data: Record<string, unknown>): Promise<void>;
}

const ApprovalState = Annotation.Root({
  planId: Annotation<string>,
  plan: Annotation<StoredPlan | null>({ reducer: (_a, b) => b, default: () => null }),
  risk: Annotation<{ level: 'low' | 'medium' | 'high'; factors: string[] } | null>({ reducer: (_a, b) => b, default: () => null }),
  approvalId: Annotation<string | null>({ reducer: (_a, b) => b, default: () => null }),
  decision: Annotation<HumanDecision | null>({ reducer: (_a, b) => b, default: () => null }),
  authorizedHash: Annotation<string | null>({ reducer: (_a, b) => b, default: () => null }),
  stepResults: Annotation<StepResult[]>({ reducer: (_a, b) => b, default: () => [] }),
  verification: Annotation<VerificationResult | null>({ reducer: (_a, b) => b, default: () => null }),
  outcome: Annotation<'invalid_plan' | 'rejected' | 'blocked' | 'executed' | 'failed' | null>({ reducer: (_a, b) => b, default: () => null }),
  reason: Annotation<string | null>({ reducer: (_a, b) => b, default: () => null }),
});
type S = typeof ApprovalState.State;

const RISK_ORDER = { low: 0, medium: 1, high: 2 } as const;

/**
 * Recovery Approval Graph. A pausa usa interrupt() + checkpointer persistente:
 * a retomada pode ocorrer horas depois, em outro processo, via Command({ resume }).
 */
export function buildApprovalGraph(deps: RecoveryDeps, checkpointer: BaseCheckpointSaver) {
  const receivePlan = async (s: S) => ({ plan: await deps.loadPlan(s.planId) });

  const validateOperations = async (s: S) => {
    for (const step of s.plan!.steps) {
      if (!recoveryOperationSchema.safeParse({ operation: step.operation, params: step.params }).success) {
        return { outcome: 'invalid_plan' as const, reason: `Operação não permitida: ${step.operation}` };
      }
    }
    return {};
  };

  const assessRisk = async (s: S) => {
    const plan = s.plan!;
    const factors: string[] = [];
    let level = plan.riskLevel;
    for (const step of plan.steps) {
      const r = RECOVERY_OPERATIONS[step.operation as keyof typeof RECOVERY_OPERATIONS].risk;
      if (RISK_ORDER[r] > RISK_ORDER[level]) level = r;
      factors.push(`${step.operation}: risco ${r}`);
    }
    if (plan.environment === 'production' && level !== 'high') {
      level = level === 'low' ? 'medium' : 'high';
      factors.push('ambiente de produção eleva o risco');
    }
    if (plan.steps.length > 2) factors.push(`${plan.steps.length} operações encadeadas`);
    return { risk: { level, factors } };
  };

  const createApproval = async (s: S) => {
    const { approvalId, expiresAt } = await deps.createPendingApproval(s.plan!, s.risk!);
    await deps.publish(s.plan!.investigationId, 'approval.pending', { approvalId, planId: s.plan!.id, planHash: s.plan!.planHash, expiresAt, risk: s.risk });
    return { approvalId };
  };

  const waitDecision = async (s: S) => {
    const decision = interrupt({ approvalId: s.approvalId, planId: s.planId, planHash: s.plan!.planHash }) as HumanDecision;
    if (decision.approvalId !== s.approvalId)
      return { decision: { ...decision, decision: 'REJECTED' as const }, reason: 'Decisão recebida para outra aprovação' };
    await deps.publish(s.plan!.investigationId, 'approval.decided', { approvalId: s.approvalId, decision: decision.decision });
    return { decision };
  };

  const revalidate = async (s: S) => {
    const snapshot = await deps.loadExecutionSnapshot(s.approvalId!);
    const auth = checkExecutionAuthorization(snapshot);
    if (!auth.ok) {
      await deps.markBlocked(s.plan!, s.approvalId!, auth.reason);
      return { outcome: 'blocked' as const, reason: auth.reason };
    }
    return { authorizedHash: auth.planHash };
  };

  const execute = async (s: S) => {
    const plan = s.plan!;
    await deps.markExecuting(plan, s.approvalId!);
    await deps.publish(plan.investigationId, 'recovery.executing', { approvalId: s.approvalId, steps: plan.steps.length });
    const results: StepResult[] = [];
    for (const step of plan.steps) {
      const r = await deps.executeStep(step, { approvalId: s.approvalId!, planHash: s.authorizedHash!, plan });
      results.push(r);
      await deps.publish(plan.investigationId, 'recovery.step_result', { ...r });
      if (!r.ok) break;
    }
    return { stepResults: results };
  };

  const verify = async (s: S) => {
    if (s.stepResults.some((r) => !r.ok)) return { verification: null };
    const verification = await deps.verify(s.plan!);
    await deps.publish(s.plan!.investigationId, 'recovery.verified', { ...verification });
    return { verification };
  };

  const auditAndUpdate = async (s: S) => {
    const success = s.stepResults.length > 0 && s.stepResults.every((r) => r.ok) && Boolean(s.verification?.passed);
    await deps.finalize(s.plan!, s.approvalId!, { steps: s.stepResults, verification: s.verification, success });
    return { outcome: success ? ('executed' as const) : ('failed' as const) };
  };

  const finalizeRejected = async (s: S) => {
    await deps.markRejected(s.plan!, s.approvalId!);
    return { outcome: 'rejected' as const };
  };

  return new StateGraph(ApprovalState)
    .addNode('receive_plan', receivePlan)
    .addNode('validate_operations', validateOperations)
    .addNode('assess_risk', assessRisk)
    .addNode('create_approval', createApproval)
    .addNode('wait_decision', waitDecision)
    .addNode('finalize_rejected', finalizeRejected)
    .addNode('revalidate', revalidate)
    .addNode('execute', execute)
    .addNode('verify', verify)
    .addNode('audit_and_update', auditAndUpdate)
    .addEdge(START, 'receive_plan')
    .addEdge('receive_plan', 'validate_operations')
    .addConditionalEdges('validate_operations', (s: S) => (s.outcome === 'invalid_plan' ? END : 'assess_risk'), ['assess_risk', END])
    .addEdge('assess_risk', 'create_approval')
    .addEdge('create_approval', 'wait_decision')
    .addConditionalEdges('wait_decision', (s: S) => (s.decision?.decision === 'APPROVED' ? 'revalidate' : 'finalize_rejected'), [
      'revalidate',
      'finalize_rejected',
    ])
    .addEdge('finalize_rejected', END)
    .addConditionalEdges('revalidate', (s: S) => (s.outcome === 'blocked' ? END : 'execute'), ['execute', END])
    .addEdge('execute', 'verify')
    .addEdge('verify', 'audit_and_update')
    .addEdge('audit_and_update', END)
    .compile({ checkpointer });
}

export const approvalThreadId = (planId: string) => `approval:${planId}`;
