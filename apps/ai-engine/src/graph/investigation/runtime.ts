import { EvidenceRegistry } from '../../agents/evidence.js';
import type { InvestigationDeps, InvestigationGraphState } from './state.js';

/**
 * Dependências compartilhadas pelos nós de UMA execução do grafo: o registro de evidências em
 * memória (fonte de verdade para validar evidenceIds citados pelo LLM) e helpers de persistência.
 */
export interface InvestigationRuntime {
  deps: InvestigationDeps;
  registry: EvidenceRegistry;
  /** Após uma retomada (checkpoint), reconstrói o registro a partir do estado persistido. */
  sync(state: InvestigationGraphState): void;
  /** Persiste o consumo (tokens, custo, chamadas, iterações) da investigação. */
  saveUsage(state: InvestigationGraphState): Promise<void>;
}

export function createInvestigationRuntime(deps: InvestigationDeps): InvestigationRuntime {
  const registry = new EvidenceRegistry();
  return {
    deps,
    registry,
    sync(state) {
      for (const e of state.evidence) if (!registry.has(e.id)) registry.add(e);
    },
    async saveUsage(state) {
      await deps.repo.updateUsage(state.investigationId, { ...deps.budget.snapshot(), iterations: state.iteration });
    },
  };
}
