import type { InvestigatorAgentName } from '@aiops/shared-schemas';
import type { InvestigationRuntime } from '../runtime.js';
import { INVESTIGATORS, type InvestigationGraphState, type InvestigationTask, type InvestigationUpdate } from '../state.js';

/** Nova rodada: tarefas pedidas pelo Root Cause Analyst, ou lacunas apontadas pelos analistas. */
export function createReinvestigateNode({ deps }: InvestigationRuntime) {
  return async (state: InvestigationGraphState): Promise<InvestigationUpdate> => {
    const requested = state.analysis?.additionalInvestigation ?? [];
    const fallback = state.reports.filter((r) => r.needsMoreInvestigation && INVESTIGATORS.includes(r.agentName as InvestigatorAgentName));
    const tasks: InvestigationTask[] = requested.length
      ? requested
      : fallback.map((r) => ({
          agent: r.agentName as InvestigatorAgentName,
          objective: `Aprofundar a investigação. Lacunas apontadas: ${r.suggestedNextSteps.join('; ') || r.summary}`.slice(0, 1000),
        }));
    const finalTasks = tasks.length
      ? tasks
      : INVESTIGATORS.map((agent) => ({ agent, objective: 'Coletar evidências adicionais que confirmem ou refutem as hipóteses atuais.' }));
    const seen = new Set<string>();
    const dedup = finalTasks.filter((t) => (seen.has(t.agent) ? false : (seen.add(t.agent), true)));
    await deps.repo.publish(state.investigationId, 'investigation.reinvestigate', {
      iteration: state.iteration + 1,
      tasks: dedup,
      reasons: state.validationNotes,
    });
    return { iteration: state.iteration + 1, pendingTasks: dedup };
  };
}
