import { VALIDATION_THRESHOLDS, type ValidationState, type ValidationUpdate } from '../state.js';

/** Ordena, rejeita hipóteses sem evidência e promove a líder só com score e margem suficientes. */
export function createClassifyNode() {
  return (state: ValidationState): ValidationUpdate => {
    const sorted = [...state.hypotheses].sort((a, b) => b.score - a.score).map((h, i) => ({ ...h, rank: i + 1 }));
    const reasons: string[] = [];
    const top = sorted[0];
    const second = sorted[1];
    for (const h of sorted) if (h.supportingEvidenceIds.length === 0) h.status = 'REJECTED';
    if (top && top.status !== 'REJECTED') {
      const margin = second ? top.score - second.score : 1;
      if (top.score >= VALIDATION_THRESHOLDS.minScore && margin >= VALIDATION_THRESHOLDS.minMargin) {
        top.status = 'MOST_LIKELY';
      } else {
        reasons.push(`Hipótese líder sem margem/score suficientes (score ${top.score}, margem ${margin.toFixed(3)})`);
      }
    } else {
      reasons.push('Nenhuma hipótese sustentada por evidências reais');
    }
    return { hypotheses: sorted, reasons };
  };
}
