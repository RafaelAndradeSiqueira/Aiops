import type { RootCauseAnalysis } from '@aiops/shared-schemas';
import { END, START, StateGraph } from '@langchain/langgraph';
import type { Diagnosis, RankedHypothesis } from '../../persistence/ports.js';
import { usableEvidence, VALIDATION_THRESHOLDS, ValidationStateSchema, type EvidenceRef, type ValidationState, type ValidationUpdate } from './state.js';

function receive(state: ValidationState): ValidationUpdate {
  const hypotheses: RankedHypothesis[] = state.analysis.hypotheses.map((hypothesis) => ({
    title: hypothesis.title,
    description: hypothesis.description,
    category: hypothesis.category,
    supportingEvidenceIds: [...new Set(hypothesis.supportingEvidenceIds)],
    contradictingEvidenceIds: [...new Set(hypothesis.contradictingEvidenceIds)],
    confidence: hypothesis.confidence,
    coverage: 0,
    score: 0,
    rank: 0,
    status: 'CANDIDATE',
    droppedEvidenceIds: [],
  }));

  return { hypotheses };
}

function keepSupporting(state: ValidationState): ValidationUpdate {
  const usable = usableEvidence(state);
  const reasons: string[] = [];
  const hypotheses = state.hypotheses.map((hypothesis) => {
    const kept = hypothesis.supportingEvidenceIds.filter((id) => usable.has(id));
    const dropped = hypothesis.supportingEvidenceIds.filter((id) => !usable.has(id));

    if (dropped.length) reasons.push(`"${hypothesis.title}": ${dropped.length} referência(s) de evidência inexistente(s) ou sem dados descartada(s)`);

    return { ...hypothesis, supportingEvidenceIds: kept, droppedEvidenceIds: [...hypothesis.droppedEvidenceIds, ...dropped] };
  });

  return { hypotheses, reasons };
}

function keepContradicting(state: ValidationState): ValidationUpdate {
  const usable = usableEvidence(state);
  const hypotheses = state.hypotheses.map((hypothesis) => ({
    ...hypothesis,
    contradictingEvidenceIds: hypothesis.contradictingEvidenceIds.filter((id) => usable.has(id) && !hypothesis.supportingEvidenceIds.includes(id)),
  }));

  return { hypotheses };
}

function measureCoverage(state: ValidationState): ValidationUpdate {
  const usable = usableEvidence(state);
  const sources = new Set([...usable.values()].map((evidence) => evidence.agent));
  const hypotheses = state.hypotheses.map((hypothesis) => {
    const agents = new Set(hypothesis.supportingEvidenceIds.map((id) => usable.get(id)?.agent).filter(Boolean));

    return { ...hypothesis, coverage: sources.size ? Math.round((agents.size / sources.size) * 1000) / 1000 : 0 };
  });

  return { hypotheses };
}

function score(state: ValidationState): ValidationUpdate {
  const hypotheses = state.hypotheses.map((hypothesis) => {
    if (hypothesis.supportingEvidenceIds.length === 0) return { ...hypothesis, score: 0 };
    const support = Math.min(1, hypothesis.supportingEvidenceIds.length / 3);
    const contra = Math.min(1, hypothesis.contradictingEvidenceIds.length / 2);
    const total = 0.45 * hypothesis.confidence + 0.35 * hypothesis.coverage + 0.2 * support - 0.25 * contra;

    return { ...hypothesis, score: Math.max(0, Math.round(total * 1000) / 1000) };
  });

  return { hypotheses };
}

function classify(state: ValidationState): ValidationUpdate {
  const sorted = [...state.hypotheses].sort((left, right) => right.score - left.score).map((hypothesis, index) => ({ ...hypothesis, rank: index + 1 }));
  const reasons: string[] = [];
  const [top, second] = sorted;

  for (const hypothesis of sorted) if (hypothesis.supportingEvidenceIds.length === 0) hypothesis.status = 'REJECTED';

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
}

function decide(state: ValidationState): ValidationUpdate {
  const top = state.hypotheses.find((hypothesis) => hypothesis.status === 'MOST_LIKELY');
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
}

export function buildValidationGraph() {
  return new StateGraph({ stateSchema: ValidationStateSchema })
    .addNode('receive', receive)
    .addNode('supporting', keepSupporting)
    .addNode('contradicting', keepContradicting)
    .addNode('coverage', measureCoverage)
    .addNode('compare', score)
    .addNode('classify', classify)
    .addNode('decide', decide)
    .addEdge(START, 'receive')
    .addEdge('receive', 'supporting')
    .addEdge('supporting', 'contradicting')
    .addEdge('contradicting', 'coverage')
    .addEdge('coverage', 'compare')
    .addEdge('compare', 'classify')
    .addEdge('classify', 'decide')
    .addEdge('decide', END)
    .compile();
}

export async function validateRootCause(analysis: RootCauseAnalysis, evidence: EvidenceRef[]) {
  const finalState = await buildValidationGraph().invoke({ analysis, evidence, hypotheses: [], diagnosis: null });

  return {
    hypotheses: finalState.hypotheses,
    decision: finalState.decision ?? 'needs_more_investigation',
    diagnosis: finalState.diagnosis,
    reasons: finalState.reasons,
  };
}
