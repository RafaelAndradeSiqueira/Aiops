import type { InvestigationRuntime } from '../runtime.js';
import type { InvestigationGraphState, InvestigationUpdate } from '../state.js';

export function createCreateApprovalNode(runtime: InvestigationRuntime) {
  return async (state: InvestigationGraphState): Promise<InvestigationUpdate> => {
    await runtime.saveUsage(state);

    return { outcome: 'awaiting_approval' };
  };
}
