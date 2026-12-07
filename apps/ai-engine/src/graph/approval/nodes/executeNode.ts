import { requirePlan, type ApprovalGraphState, type ApprovalUpdate, type RecoveryDeps, type StepResult } from '../state.js';

/** Executa as operações em ordem via executor (código, não LLM); para na primeira falha. */
export function createExecuteNode(deps: RecoveryDeps) {
  return async (state: ApprovalGraphState): Promise<ApprovalUpdate> => {
    const plan = requirePlan(state);
    await deps.markExecuting(plan, state.approvalId!);
    await deps.publish(plan.investigationId, 'recovery.executing', { approvalId: state.approvalId, steps: plan.steps.length });
    const results: StepResult[] = [];
    for (const step of plan.steps) {
      const r = await deps.executeStep(step, { approvalId: state.approvalId!, planHash: state.authorizedHash!, plan });
      results.push(r);
      await deps.publish(plan.investigationId, 'recovery.step_result', { ...r });
      if (!r.ok) break;
    }
    return { stepResults: results };
  };
}
