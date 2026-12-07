import type { InvestigationRuntime } from '../runtime.js';
import type { InvestigationGraphState, InvestigationUpdate } from '../state.js';

/** Encerra como inconclusiva quando o limite de iterações é atingido sem diagnóstico confiável. */
export function createFinalizeNode(runtime: InvestigationRuntime) {
  return async (state: InvestigationGraphState): Promise<InvestigationUpdate> => {
    await runtime.deps.repo.saveDiagnosis(
      state.investigationId,
      state.diagnosis ? { ...state.diagnosis, conclusive: false } : null,
      'Investigação inconclusiva: evidências insuficientes para um diagnóstico confiável.',
    );
    await runtime.saveUsage(state);
    return { outcome: 'inconclusive' };
  };
}
