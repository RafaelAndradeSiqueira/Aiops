import type { RankedHypothesis } from '../../../persistence/ports.js';
import type { ValidationState, ValidationUpdate } from '../state.js';

/** Converte as hipóteses do Root Cause Analyst em candidatas (deduplicando evidências). */
export function createReceiveNode() {
  return (state: ValidationState): ValidationUpdate => {
    const hypotheses: RankedHypothesis[] = state.analysis.hypotheses.map((h) => ({
      title: h.title,
      description: h.description,
      category: h.category,
      supportingEvidenceIds: [...new Set(h.supportingEvidenceIds)],
      contradictingEvidenceIds: [...new Set(h.contradictingEvidenceIds)],
      confidence: h.confidence,
      coverage: 0,
      score: 0,
      rank: 0,
      status: 'CANDIDATE',
      droppedEvidenceIds: [],
    }));
    return { hypotheses };
  };
}
