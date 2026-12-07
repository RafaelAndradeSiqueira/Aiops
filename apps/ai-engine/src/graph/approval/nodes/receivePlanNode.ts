import type { ApprovalGraphState, ApprovalUpdate, RecoveryDeps } from '../state.js';

export function createReceivePlanNode(deps: RecoveryDeps) {
  return async (state: ApprovalGraphState): Promise<ApprovalUpdate> => ({ plan: await deps.loadPlan(state.planId) });
}
