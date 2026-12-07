import { planInvestigation } from '../../../agents/agents.js';
import type { InvestigationRuntime } from '../runtime.js';
import type { InvestigationGraphState, InvestigationUpdate } from '../state.js';

/** Supervisor: cria o plano de investigação (saída estruturada validada por Zod). */
export function createSupervisorPlanNode({ deps }: InvestigationRuntime) {
  return async (state: InvestigationGraphState): Promise<InvestigationUpdate> => {
    const plan = await planInvestigation(deps.llm, state.incident);
    // Deduplica por agente (o Supervisor controla a execução paralela).
    const seen = new Set<string>();
    const tasks = plan.tasks.filter((t) => (seen.has(t.agent) ? false : (seen.add(t.agent), true)));
    await deps.repo.savePlan(state.investigationId, { ...plan, tasks });
    await deps.repo.publish(state.investigationId, 'investigation.plan', { summary: plan.summary, tasks });
    return { plan: { ...plan, tasks }, pendingTasks: tasks };
  };
}
