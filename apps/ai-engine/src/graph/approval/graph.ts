import { RECOVERY_OPERATIONS, recoveryOperationSchema } from '@aiops/shared-schemas';
import { END, interrupt, START, StateGraph, type BaseCheckpointSaver } from '@langchain/langgraph';
import { checkExecutionAuthorization } from '../../recovery/authorization.js';
import {
  ApprovalStateSchema,
  requirePlan,
  type ApprovalGraphState,
  type ApprovalUpdate,
  type HumanDecision,
  type RecoveryDeps,
  type StepResult,
} from './state.js';

const RISK_ORDER = { low: 0, medium: 1, high: 2 } as const;

function validateOperations(state: ApprovalGraphState): ApprovalUpdate {
  for (const step of requirePlan(state).steps) {
    if (!recoveryOperationSchema.safeParse({ operation: step.operation, params: step.params }).success) {
      return { outcome: 'invalid_plan', reason: `Operação não permitida: ${step.operation}` };
    }
  }

  return {};
}

function assessRisk(state: ApprovalGraphState): ApprovalUpdate {
  const plan = requirePlan(state);
  const factors: string[] = [];
  let level = plan.riskLevel;

  for (const step of plan.steps) {
    const operationRisk = RECOVERY_OPERATIONS[step.operation as keyof typeof RECOVERY_OPERATIONS].risk;

    if (RISK_ORDER[operationRisk] > RISK_ORDER[level]) level = operationRisk;
    factors.push(`${step.operation}: risco ${operationRisk}`);
  }

  if (plan.environment === 'production' && level !== 'high') {
    level = level === 'low' ? 'medium' : 'high';
    factors.push('ambiente de produção eleva o risco');
  }

  if (plan.steps.length > 2) factors.push(`${plan.steps.length} operações encadeadas`);

  return { risk: { level, factors } };
}

export function buildApprovalGraph(deps: RecoveryDeps, checkpointer: BaseCheckpointSaver) {
  const receivePlan = async (state: ApprovalGraphState): Promise<ApprovalUpdate> => ({ plan: await deps.loadPlan(state.planId) });

  const createApproval = async (state: ApprovalGraphState): Promise<ApprovalUpdate> => {
    const plan = requirePlan(state);

    if (!state.risk) throw new Error('create_approval: avaliação de risco ausente no estado');
    const { approvalId, expiresAt } = await deps.createPendingApproval(plan, state.risk);

    await deps.publish(plan.investigationId, 'approval.pending', { approvalId, planId: plan.id, planHash: plan.planHash, expiresAt, risk: state.risk });

    return { approvalId };
  };

  const waitDecision = async (state: ApprovalGraphState): Promise<ApprovalUpdate> => {
    const plan = requirePlan(state);
    const decision = interrupt({ approvalId: state.approvalId, planId: state.planId, planHash: plan.planHash }) as HumanDecision;

    if (decision.approvalId !== state.approvalId) return { decision: { ...decision, decision: 'REJECTED' }, reason: 'Decisão recebida para outra aprovação' };
    await deps.publish(plan.investigationId, 'approval.decided', { approvalId: state.approvalId, decision: decision.decision });

    return { decision };
  };

  const finalizeRejected = async (state: ApprovalGraphState): Promise<ApprovalUpdate> => {
    await deps.markRejected(requirePlan(state), state.approvalId!);

    return { outcome: 'rejected' };
  };

  const revalidate = async (state: ApprovalGraphState): Promise<ApprovalUpdate> => {
    const authorization = checkExecutionAuthorization(await deps.loadExecutionSnapshot(state.approvalId!));

    if (!authorization.ok) {
      await deps.markBlocked(requirePlan(state), state.approvalId!, authorization.reason);

      return { outcome: 'blocked', reason: authorization.reason };
    }

    return { authorizedHash: authorization.planHash };
  };

  const execute = async (state: ApprovalGraphState): Promise<ApprovalUpdate> => {
    const plan = requirePlan(state);

    await deps.markExecuting(plan, state.approvalId!);
    await deps.publish(plan.investigationId, 'recovery.executing', { approvalId: state.approvalId, steps: plan.steps.length });
    const stepResults: StepResult[] = [];

    for (const step of plan.steps) {
      const stepResult = await deps.executeStep(step, { approvalId: state.approvalId!, planHash: state.authorizedHash!, plan });

      stepResults.push(stepResult);
      await deps.publish(plan.investigationId, 'recovery.step_result', { ...stepResult });
      if (!stepResult.ok) break;
    }

    return { stepResults };
  };

  const verify = async (state: ApprovalGraphState): Promise<ApprovalUpdate> => {
    if (state.stepResults.some((stepResult) => !stepResult.ok)) return { verification: null };
    const plan = requirePlan(state);
    const verification = await deps.verify(plan);

    await deps.publish(plan.investigationId, 'recovery.verified', { ...verification });

    return { verification };
  };

  const auditAndUpdate = async (state: ApprovalGraphState): Promise<ApprovalUpdate> => {
    const success = state.stepResults.length > 0 && state.stepResults.every((stepResult) => stepResult.ok) && Boolean(state.verification?.passed);

    await deps.finalize(requirePlan(state), state.approvalId!, { steps: state.stepResults, verification: state.verification, success });

    return { outcome: success ? 'executed' : 'failed' };
  };

  return new StateGraph({ stateSchema: ApprovalStateSchema })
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
    .addConditionalEdges('validate_operations', (state: ApprovalGraphState) => (state.outcome === 'invalid_plan' ? END : 'assess_risk'), ['assess_risk', END])
    .addEdge('assess_risk', 'create_approval')
    .addEdge('create_approval', 'wait_decision')
    .addConditionalEdges('wait_decision', (state: ApprovalGraphState) => (state.decision?.decision === 'APPROVED' ? 'revalidate' : 'finalize_rejected'), [
      'revalidate',
      'finalize_rejected',
    ])
    .addEdge('finalize_rejected', END)
    .addConditionalEdges('revalidate', (state: ApprovalGraphState) => (state.outcome === 'blocked' ? END : 'execute'), ['execute', END])
    .addEdge('execute', 'verify')
    .addEdge('verify', 'audit_and_update')
    .addEdge('audit_and_update', END)
    .compile({ checkpointer });
}

export const approvalThreadId = (planId: string) => `approval:${planId}`;
