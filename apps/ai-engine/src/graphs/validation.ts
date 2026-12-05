import { Annotation, END, START, StateGraph } from '@langchain/langgraph';
import type { RootCauseAnalysis } from '@aiops/shared-schemas';
import type { Diagnosis, RankedHypothesis } from '../persistence/ports.js';

export interface EvidenceRef {
  id: string;
  agent: string;
  status: 'ok' | 'not_configured' | 'error';
}

/**
 * Root Cause Validation Graph — validação DETERMINÍSTICA das hipóteses do LLM.
 * Garante que nenhuma hipótese seja promovida sem evidências reais, mede cobertura
 * entre fontes independentes, penaliza contradições e decide entre diagnóstico
 * e nova rodada de investigação.
 */
const ValidationState = Annotation.Root({
  analysis: Annotation<RootCauseAnalysis>,
  evidence: Annotation<EvidenceRef[]>,
  hypotheses: Annotation<RankedHypothesis[]>,
  decision: Annotation<'diagnosis' | 'needs_more_investigation'>,
  diagnosis: Annotation<Diagnosis | null>,
  reasons: Annotation<string[]>({ reducer: (a, b) => a.concat(b), default: () => [] }),
});
type S = typeof ValidationState.State;

export const VALIDATION_THRESHOLDS = { minScore: 0.35, minMargin: 0.05 } as const;

function receive(state: S): Partial<S> {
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
}

function usable(state: S) {
  return new Map(state.evidence.filter((e) => e.status === 'ok').map((e) => [e.id, e]));
}

function supporting(state: S): Partial<S> {
  const ok = usable(state);
  const reasons: string[] = [];
  const hypotheses = state.hypotheses.map((h) => {
    const kept = h.supportingEvidenceIds.filter((id) => ok.has(id));
    const dropped = h.supportingEvidenceIds.filter((id) => !ok.has(id));
    if (dropped.length) reasons.push(`"${h.title}": ${dropped.length} referência(s) de evidência inexistente(s) ou sem dados descartada(s)`);
    return { ...h, supportingEvidenceIds: kept, droppedEvidenceIds: [...h.droppedEvidenceIds, ...dropped] };
  });
  return { hypotheses, reasons };
}

function contradicting(state: S): Partial<S> {
  const ok = usable(state);
  const hypotheses = state.hypotheses.map((h) => {
    const kept = h.contradictingEvidenceIds.filter((id) => ok.has(id) && !h.supportingEvidenceIds.includes(id));
    return { ...h, contradictingEvidenceIds: kept };
  });
  return { hypotheses };
}

function coverage(state: S): Partial<S> {
  const ok = usable(state);
  const sources = new Set([...ok.values()].map((e) => e.agent));
  const hypotheses = state.hypotheses.map((h) => {
    const agents = new Set(h.supportingEvidenceIds.map((id) => ok.get(id)?.agent).filter(Boolean));
    return { ...h, coverage: sources.size ? Math.round((agents.size / sources.size) * 1000) / 1000 : 0 };
  });
  return { hypotheses };
}

function compare(state: S): Partial<S> {
  const hypotheses = state.hypotheses.map((h) => {
    if (h.supportingEvidenceIds.length === 0) return { ...h, score: 0 };
    const support = Math.min(1, h.supportingEvidenceIds.length / 3);
    const contra = Math.min(1, h.contradictingEvidenceIds.length / 2);
    const score = 0.45 * h.confidence + 0.35 * h.coverage + 0.2 * support - 0.25 * contra;
    return { ...h, score: Math.max(0, Math.round(score * 1000) / 1000) };
  });
  return { hypotheses };
}

function classify(state: S): Partial<S> {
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
}

function decide(state: S): Partial<S> {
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
}

export function buildValidationGraph() {
  return new StateGraph(ValidationState)
    .addNode('receive', receive)
    .addNode('supporting', supporting)
    .addNode('contradicting', contradicting)
    .addNode('coverage', coverage)
    .addNode('compare', compare)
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
  const out = await buildValidationGraph().invoke({ analysis, evidence });
  return { hypotheses: out.hypotheses, decision: out.decision, diagnosis: out.diagnosis, reasons: out.reasons };
}
