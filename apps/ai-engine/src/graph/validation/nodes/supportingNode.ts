import { usableEvidence, type ValidationState, type ValidationUpdate } from '../state.js';

/** Descarta evidências favoráveis inexistentes ou sem dados (o LLM não pode inventar referências). */
export function createSupportingNode() {
  return (state: ValidationState): ValidationUpdate => {
    const ok = usableEvidence(state);
    const reasons: string[] = [];
    const hypotheses = state.hypotheses.map((h) => {
      const kept = h.supportingEvidenceIds.filter((id) => ok.has(id));
      const dropped = h.supportingEvidenceIds.filter((id) => !ok.has(id));
      if (dropped.length) reasons.push(`"${h.title}": ${dropped.length} referência(s) de evidência inexistente(s) ou sem dados descartada(s)`);
      return { ...h, supportingEvidenceIds: kept, droppedEvidenceIds: [...h.droppedEvidenceIds, ...dropped] };
    });
    return { hypotheses, reasons };
  };
}
