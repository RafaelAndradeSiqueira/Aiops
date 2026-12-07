import type { Diagnosis } from '../../../persistence/ports.js';
import type { ValidationState, ValidationUpdate } from '../state.js';

/** Diagnóstico conclusivo só com hipótese MOST_LIKELY e evidências declaradas suficientes. */
export function createDecideNode() {
  return (state: ValidationState): ValidationUpdate => {
    const top = state.hypotheses.find((h) => h.status === 'MOST_LIKELY');
    const reasons: string[] = [];
    if (!state.analysis.sufficientEvidence) reasons.push('Root Cause Analyst declarou evidências insuficientes');
    const conclusive = Boolean(top) && state.analysis.sufficientEvidence;
    const best = top ?? state.hypotheses[0];
    const diagnosis: Diagnosis | null = best
      ? {
          title: best.title,
          category: best.category,
          explanation: state.analysis.explanation,
          confidence: best.confidence,
          evidenceIds: best.supportingEvidenceIds,
          limitations: state.analysis.limitations,
          conclusive,
        }
      : null;
    return { decision: conclusive ? 'diagnosis' : 'needs_more_investigation', diagnosis, reasons };
  };
}
