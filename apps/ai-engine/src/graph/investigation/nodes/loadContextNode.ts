import type { InvestigationRuntime } from '../runtime.js';
import type { InvestigationGraphState, InvestigationUpdate } from '../state.js';

export function createLoadContextNode({ deps }: InvestigationRuntime) {
  return async (state: InvestigationGraphState): Promise<InvestigationUpdate> => {
    await deps.repo.publish(state.investigationId, 'investigation.started', {
      incidentId: state.incident.incidentId,
      service: state.incident.service.name,
      llmMode: deps.llm.mode,
      model: deps.llm.model,
    });

    return {};
  };
}
