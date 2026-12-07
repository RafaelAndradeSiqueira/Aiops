import type { InvestigationRuntime } from '../runtime.js';
import type { InvestigationGraphState, InvestigationUpdate } from '../state.js';

/** Ponto de junção após o fan-out: sincroniza evidências e persiste o consumo. */
export function createCollectNode(runtime: InvestigationRuntime) {
  return async (state: InvestigationGraphState): Promise<InvestigationUpdate> => {
    runtime.sync(state);
    await runtime.saveUsage(state);
    return {};
  };
}
