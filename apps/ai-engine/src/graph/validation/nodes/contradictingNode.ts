import { usableEvidence, type ValidationState, type ValidationUpdate } from '../state.js';

/** Mantém apenas evidências contrárias reais e que não sejam também favoráveis. */
export function createContradictingNode() {
  return (state: ValidationState): ValidationUpdate => {
    const ok = usableEvidence(state);
    const hypotheses = state.hypotheses.map((h) => {
      const kept = h.contradictingEvidenceIds.filter((id) => ok.has(id) && !h.supportingEvidenceIds.includes(id));
      return { ...h, contradictingEvidenceIds: kept };
    });
    return { hypotheses };
  };
}
