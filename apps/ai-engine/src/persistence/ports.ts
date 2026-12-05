import type { AgentResult, RecoveryPlanDraft } from '@aiops/shared-schemas';
import type { InvestigationEventType } from '@aiops/shared-types';

export interface EvidenceRecord {
  id: string;
  agent: string;
  tool: string;
  provider: string;
  integrationId: string | null;
  resource: string;
  type: string;
  status: 'ok' | 'not_configured' | 'error';
  timestamp: string;
  content: unknown;
  sourceReference: string;
  collectedAt: string;
  hash: string;
}

export interface ToolCallLog {
  tool: string;
  args: Record<string, unknown>;
  status: string;
  evidenceId: string | null;
  durationMs: number;
  error?: string;
}

export interface RankedHypothesis {
  title: string;
  description: string;
  category: string;
  supportingEvidenceIds: string[];
  contradictingEvidenceIds: string[];
  confidence: number;
  coverage: number;
  score: number;
  rank: number;
  status: 'CANDIDATE' | 'MOST_LIKELY' | 'REJECTED';
  droppedEvidenceIds: string[];
}

export interface Diagnosis {
  title: string;
  category: string;
  explanation: string;
  confidence: number;
  evidenceIds: string[];
  limitations: string[];
  conclusive: boolean;
}

/**
 * Porta de persistência do motor. O estado do LangGraph (checkpointer) serve para
 * pausar/retomar; os dados de negócio são gravados aqui, no banco da aplicação.
 */
export interface EngineRepository {
  agentStarted(input: { investigationId: string; agent: string; iteration: number; objective: string }): Promise<string>;
  agentFinished(
    executionId: string,
    input: { status: 'COMPLETED' | 'PARTIAL' | 'FAILED'; result?: AgentResult; toolCalls: ToolCallLog[]; tokens: number; error?: string },
  ): Promise<void>;
  saveEvidence(investigationId: string, executionId: string | null, e: EvidenceRecord): Promise<void>;
  savePlan(investigationId: string, plan: unknown): Promise<void>;
  saveHypotheses(investigationId: string, iteration: number, hyps: RankedHypothesis[]): Promise<void>;
  saveDiagnosis(investigationId: string, diagnosis: Diagnosis | null, summary: string): Promise<void>;
  createRecoveryPlan(input: {
    investigationId: string;
    draft: RecoveryPlanDraft;
  }): Promise<{ planId: string; version: number; planHash: string; serviceId: string; environment: string }>;
  updateUsage(
    investigationId: string,
    usage: { llmCalls: number; toolCalls: number; totalTokens: number; costUsd: number | null; iterations: number },
  ): Promise<void>;
  publish(investigationId: string, type: InvestigationEventType, data: Record<string, unknown>): Promise<void>;
}
