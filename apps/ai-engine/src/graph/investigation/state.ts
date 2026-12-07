import type { AgentResult, InvestigatorAgentName, RootCauseAnalysis, SupervisorPlan } from '@aiops/shared-schemas';
import { registry } from '@langchain/langgraph/zod';
import { z } from 'zod';
import type { Budget, LlmClient } from '../../llm/types.js';
import type { McpHub } from '../../mcp/hub.js';
import type { Diagnosis, EngineRepository, EvidenceRecord, RankedHypothesis } from '../../persistence/ports.js';
import type { IncidentContext } from '../../prompts/v1/shared.js';

export interface InvestigationTask {
  agent: InvestigatorAgentName;
  objective: string;
}

export interface PlanRef {
  planId: string;
  version: number;
  planHash: string;
  serviceId: string;
  environment: string;
}

const concat = <T>(a: T[], b: T[]) => a.concat(b);

/**
 * Estado do Incident Investigation Graph (zod + registry do LangGraph, padrão do projeto de referência).
 * Os nomes dos canais são os mesmos da versão anterior (Annotation), preservando a retomada de
 * checkpoints existentes no PostgresSaver. `reports`, `evidence` e `validationNotes` acumulam
 * (concat) porque os investigadores rodam em paralelo; os demais canais guardam o último valor.
 */
export const InvestigationStateSchema = z.object({
  investigationId: z.string(),
  incident: z.custom<IncidentContext>(),
  iteration: z.number().int().default(1),
  plan: z.custom<SupervisorPlan | null>().default(null),
  pendingTasks: z.custom<InvestigationTask[]>().default(() => []),
  reports: z
    .custom<AgentResult[]>()
    .default(() => [])
    .register(registry, { reducer: { fn: concat<AgentResult> } }),
  evidence: z
    .custom<EvidenceRecord[]>()
    .default(() => [])
    .register(registry, { reducer: { fn: concat<EvidenceRecord> } }),
  analysis: z.custom<RootCauseAnalysis | null>().default(null),
  hypotheses: z.custom<RankedHypothesis[]>().default(() => []),
  diagnosis: z.custom<Diagnosis | null>().default(null),
  decision: z.enum(['diagnosis', 'needs_more_investigation']).nullable().default(null),
  validationNotes: z
    .array(z.string())
    .default(() => [])
    .register(registry, { reducer: { fn: concat<string> } }),
  recoveryPlan: z.custom<PlanRef | null>().default(null),
  outcome: z.enum(['awaiting_approval', 'inconclusive', 'no_recovery_plan']).nullable().default(null),
});

export type InvestigationGraphState = z.infer<typeof InvestigationStateSchema>;
export type InvestigationUpdate = Partial<InvestigationGraphState>;

/** Payload enviado a cada investigador via `Send` (fan-out paralelo). */
export interface InvestigatorInput {
  task: InvestigationTask;
  iteration: number;
  investigationId: string;
  incident: IncidentContext;
}

export interface InvestigationDeps {
  llm: LlmClient;
  budget: Budget;
  hub: McpHub;
  repo: EngineRepository;
  integrationIds: Record<string, string | undefined>;
  maxIterations: number;
  maxToolCalls: number;
}

export const INVESTIGATORS: InvestigatorAgentName[] = ['log_analyst', 'metrics_analyst', 'deployment_analyst', 'database_analyst'];

/** Cada especialista roda no máximo uma vez por rodada; vale a primeira tarefa de cada agente. */
export function uniqueByAgent(tasks: InvestigationTask[]): InvestigationTask[] {
  const byAgent = new Map<InvestigatorAgentName, InvestigationTask>();
  for (const task of tasks) if (!byAgent.has(task.agent)) byAgent.set(task.agent, task);
  return [...byAgent.values()];
}
