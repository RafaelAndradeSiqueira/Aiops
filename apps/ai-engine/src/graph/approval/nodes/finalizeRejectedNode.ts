import { requirePlan, type ApprovalGraphState, type ApprovalUpdate, type RecoveryDeps } from '../state.js';

export function createFinalizeRejectedNode(deps: RecoveryDeps) {
  return async (state: ApprovalGraphState): Promise<ApprovalUpdate> => {
    await deps.markRejected(requirePlan(state), state.approvalId!);

    return { outcome: 'rejected' };
  };
}
