import { usableEvidence, type ValidationState, type ValidationUpdate } from '../state.js';

/** Cobertura = fração das fontes independentes (agentes) que sustentam a hipótese. */
export function createCoverageNode() {
  return (state: ValidationState): ValidationUpdate => {
    const ok = usableEvidence(state);
    const sources = new Set([...ok.values()].map((e) => e.agent));
    const hypotheses = state.hypotheses.map((h) => {
      const agents = new Set(h.supportingEvidenceIds.map((id) => ok.get(id)?.agent).filter(Boolean));
      return { ...h, coverage: sources.size ? Math.round((agents.size / sources.size) * 1000) / 1000 : 0 };
    });
    return { hypotheses };
  };
}
