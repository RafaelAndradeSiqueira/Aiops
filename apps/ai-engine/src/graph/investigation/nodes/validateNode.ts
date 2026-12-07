import { validateRootCause } from '../../validation/graph.js';
import type { InvestigationRuntime } from '../runtime.js';
import type { InvestigationGraphState, InvestigationUpdate } from '../state.js';

/** Executa o Root Cause Validation Graph (determinístico) e persiste o ranking. */
export function createValidateNode({ deps }: InvestigationRuntime) {
  return async (state: InvestigationGraphState): Promise<InvestigationUpdate> => {
    if (!state.analysis) throw new Error('validate: análise de causa raiz ausente no estado');
    const result = await validateRootCause(
      state.analysis,
      state.evidence.map((e) => ({ id: e.id, agent: e.agent, status: e.status })),
    );
    await deps.repo.saveHypotheses(state.investigationId, state.iteration, result.hypotheses);
    await deps.repo.publish(state.investigationId, 'hypotheses.ranked', {
      iteration: state.iteration,
      decision: result.decision,
      hypotheses: result.hypotheses.map((h) => ({ title: h.title, score: h.score, status: h.status, coverage: h.coverage })),
      notes: result.reasons,
    });
    return { hypotheses: result.hypotheses, decision: result.decision, diagnosis: result.diagnosis, validationNotes: result.reasons };
  };
}
