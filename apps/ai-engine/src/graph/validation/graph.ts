import type { RootCauseAnalysis } from '@aiops/shared-schemas';
import { END, START, StateGraph } from '@langchain/langgraph';
import { createClassifyNode } from './nodes/classifyNode.js';
import { createCompareNode } from './nodes/compareNode.js';
import { createContradictingNode } from './nodes/contradictingNode.js';
import { createCoverageNode } from './nodes/coverageNode.js';
import { createDecideNode } from './nodes/decideNode.js';
import { createReceiveNode } from './nodes/receiveNode.js';
import { createSupportingNode } from './nodes/supportingNode.js';
import { ValidationStateSchema, type EvidenceRef } from './state.js';

/**
 * Root Cause Validation Graph — validação DETERMINÍSTICA das hipóteses do LLM.
 * Garante que nenhuma hipótese seja promovida sem evidências reais, mede cobertura
 * entre fontes independentes, penaliza contradições e decide entre diagnóstico
 * e nova rodada de investigação. Não usa LLM.
 */
export function buildValidationGraph() {
  return new StateGraph({ stateSchema: ValidationStateSchema })
    .addNode('receive', createReceiveNode())
    .addNode('supporting', createSupportingNode())
    .addNode('contradicting', createContradictingNode())
    .addNode('coverage', createCoverageNode())
    .addNode('compare', createCompareNode())
    .addNode('classify', createClassifyNode())
    .addNode('decide', createDecideNode())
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
  const out = await buildValidationGraph().invoke({ analysis, evidence, hypotheses: [], diagnosis: null });
  return { hypotheses: out.hypotheses, decision: out.decision ?? 'needs_more_investigation', diagnosis: out.diagnosis, reasons: out.reasons };
}
