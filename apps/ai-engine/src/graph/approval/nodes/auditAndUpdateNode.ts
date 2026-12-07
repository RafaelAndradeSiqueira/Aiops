import { requirePlan, type ApprovalGraphState, type ApprovalUpdate, type RecoveryDeps } from '../state.js';

export function createAuditAndUpdateNode(deps: RecoveryDeps) {
  return async (state: ApprovalGraphState): Promise<ApprovalUpdate> => {
    const success = state.stepResults.length > 0 && state.stepResults.every((r) => r.ok) && Boolean(state.verification?.passed);

    await deps.finalize(requirePlan(state), state.approvalId!, { steps: state.stepResults, verification: state.verification, success });

    return { outcome: success ? 'executed' : 'failed' };
  };
}
