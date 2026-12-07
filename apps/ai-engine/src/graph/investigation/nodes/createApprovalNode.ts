import type { InvestigationRuntime } from '../runtime.js';
import type { InvestigationGraphState, InvestigationUpdate } from '../state.js';

/**
 * Marca a investigação como aguardando aprovação. O Recovery Approval Graph é iniciado
 * pelo engine APÓS este grafo terminar: invocá-lo dentro de um nó faria o interrupt()
 * do grafo de aprovação se propagar para este grafo (contexto herdado do LangGraph).
 */
export function createCreateApprovalNode(runtime: InvestigationRuntime) {
  return async (state: InvestigationGraphState): Promise<InvestigationUpdate> => {
    await runtime.saveUsage(state);
    return { outcome: 'awaiting_approval' };
  };
}
