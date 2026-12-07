import { interrupt } from '@langchain/langgraph';
import { requirePlan, type ApprovalGraphState, type ApprovalUpdate, type HumanDecision, type RecoveryDeps } from '../state.js';

/**
 * Pausa durável (interrupt + checkpointer). A retomada chega via Command({ resume }) com a
 * decisão já registrada pela API; decisão para outra aprovação é tratada como rejeição.
 */
export function createWaitDecisionNode(deps: RecoveryDeps) {
  return async (state: ApprovalGraphState): Promise<ApprovalUpdate> => {
    const plan = requirePlan(state);
    const decision = interrupt({ approvalId: state.approvalId, planId: state.planId, planHash: plan.planHash }) as HumanDecision;
    if (decision.approvalId !== state.approvalId) return { decision: { ...decision, decision: 'REJECTED' }, reason: 'Decisão recebida para outra aprovação' };
    await deps.publish(plan.investigationId, 'approval.decided', { approvalId: state.approvalId, decision: decision.decision });
    return { decision };
  };
}
