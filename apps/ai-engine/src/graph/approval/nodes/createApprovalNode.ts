import { requirePlan, type ApprovalGraphState, type ApprovalUpdate, type RecoveryDeps } from '../state.js';

export function createCreateApprovalNode(deps: RecoveryDeps) {
  return async (state: ApprovalGraphState): Promise<ApprovalUpdate> => {
    const plan = requirePlan(state);

    if (!state.risk) throw new Error('create_approval: avaliação de risco ausente no estado');
    const { approvalId, expiresAt } = await deps.createPendingApproval(plan, state.risk);

    await deps.publish(plan.investigationId, 'approval.pending', { approvalId, planId: plan.id, planHash: plan.planHash, expiresAt, risk: state.risk });

    return { approvalId };
  };
}
