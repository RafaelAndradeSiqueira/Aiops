import type { RootCauseAnalysis } from '@aiops/shared-schemas';
import { registry } from '@langchain/langgraph/zod';
import { z } from 'zod';
import type { Diagnosis, RankedHypothesis } from '../../persistence/ports.js';

export interface EvidenceRef {
  id: string;
  agent: string;
  status: 'ok' | 'not_configured' | 'error';
}

/**
 * Estado do Root Cause Validation Graph (zod + registry do LangGraph, padrão do projeto de referência).
 * Objetos de domínio usam `z.custom<T>()`: já foram validados pelos schemas dos contratos e não
 * devem ser reescritos pela validação de atualização de estado do LangGraph.
 */
export const ValidationStateSchema = z.object({
  analysis: z.custom<RootCauseAnalysis>(),
  evidence: z.custom<EvidenceRef[]>(),
  hypotheses: z.custom<RankedHypothesis[]>(),
  decision: z.enum(['diagnosis', 'needs_more_investigation']).optional(),
  diagnosis: z.custom<Diagnosis | null>(),
  reasons: z
    .array(z.string())
    .default(() => [])
    .register(registry, { reducer: { fn: (a: string[], b: string[]) => a.concat(b) } }),
});

export type ValidationState = z.infer<typeof ValidationStateSchema>;
export type ValidationUpdate = Partial<ValidationState>;

export const VALIDATION_THRESHOLDS = { minScore: 0.35, minMargin: 0.05 } as const;

/** Evidências com dados (status ok), indexadas por id. */
export function usableEvidence(state: ValidationState) {
  return new Map(state.evidence.filter((e) => e.status === 'ok').map((e) => [e.id, e]));
}
