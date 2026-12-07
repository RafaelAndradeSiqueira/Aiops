import { planRecovery } from '../../../agents/agents.js';
import type { InvestigationRuntime } from '../runtime.js';
import type { InvestigationGraphState, InvestigationUpdate } from '../state.js';

/**
 * Recovery Planner: gera um plano a partir do catálogo fechado. O plano é persistido com hash
 * canônico e NÃO é executado aqui — a execução depende de aprovação humana (Approval Graph).
 */
export function createRecoveryPlannerNode(runtime: InvestigationRuntime) {
  const { deps } = runtime;
  return async (state: InvestigationGraphState): Promise<InvestigationUpdate> => {
    runtime.sync(state);
    const diagnosis = state.diagnosis;
    if (!diagnosis) throw new Error('recovery_planner: diagnóstico ausente no estado');
    await deps.repo.saveDiagnosis(state.investigationId, diagnosis, `Diagnóstico: ${diagnosis.title}`);
    await deps.repo.publish(state.investigationId, 'diagnosis.ready', { diagnosis });
    const draft = await planRecovery(deps.llm, state.incident, diagnosis, runtime.registry);
    const ref = await deps.repo.createRecoveryPlan({ investigationId: state.investigationId, draft });
    await deps.repo.publish(state.investigationId, 'recovery.plan_ready', {
      planId: ref.planId,
      version: ref.version,
      planHash: ref.planHash,
      riskLevel: draft.riskLevel,
      steps: draft.steps,
    });
    return { recoveryPlan: ref };
  };
}
