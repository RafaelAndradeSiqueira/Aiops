import { requirePlan, type ApprovalGraphState, type ApprovalUpdate, type RecoveryDeps } from '../state.js';

export function createVerifyNode(deps: RecoveryDeps) {
  return async (state: ApprovalGraphState): Promise<ApprovalUpdate> => {
    if (state.stepResults.some((r) => !r.ok)) return { verification: null };
    const plan = requirePlan(state);
    const verification = await deps.verify(plan);

    await deps.publish(plan.investigationId, 'recovery.verified', { ...verification });

    return { verification };
  };
}
