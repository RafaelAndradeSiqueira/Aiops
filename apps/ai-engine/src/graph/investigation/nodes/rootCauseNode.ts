import { analyzeRootCause } from '../../../agents/agents.js';
import type { InvestigationRuntime } from '../runtime.js';
import type { InvestigationGraphState, InvestigationUpdate } from '../state.js';

export function createRootCauseNode(runtime: InvestigationRuntime) {
  return async (state: InvestigationGraphState): Promise<InvestigationUpdate> => {
    runtime.sync(state);
    const analysis = await analyzeRootCause(runtime.deps.llm, state.incident, state.reports, runtime.registry, state.iteration);

    return { analysis };
  };
}
