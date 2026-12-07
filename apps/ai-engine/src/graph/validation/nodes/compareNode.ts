import type { ValidationState, ValidationUpdate } from '../state.js';

/** Score determinístico: confiança, cobertura e suporte, penalizados por contradições. */
export function createCompareNode() {
  return (state: ValidationState): ValidationUpdate => {
    const hypotheses = state.hypotheses.map((h) => {
      if (h.supportingEvidenceIds.length === 0) return { ...h, score: 0 };
      const support = Math.min(1, h.supportingEvidenceIds.length / 3);
      const contra = Math.min(1, h.contradictingEvidenceIds.length / 2);
      const score = 0.45 * h.confidence + 0.35 * h.coverage + 0.2 * support - 0.25 * contra;
      return { ...h, score: Math.max(0, Math.round(score * 1000) / 1000) };
    });
    return { hypotheses };
  };
}
