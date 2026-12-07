/**
 * Ponto de entrada do LangGraph Studio / `langgraph dev` (mesmo papel do `graph/factory.ts` do
 * projeto de referência). NÃO é usado pela API nem pelos workers, que montam os grafos com as
 * integrações de cada organização (ver `engine.ts`).
 *
 * - `validation`: Root Cause Validation Graph (determinístico, sem dependências externas).
 * - `investigation`: Incident Investigation Graph contra o LABORATÓRIO local, usando somente os
 *   servidores MCP de LEITURA configurados pelo ambiente (PROMETHEUS_URL, LOKI_URL, DEMO_API_URL,
 *   LAB_READONLY_DATABASE_URL). Eventos e persistência vão para o console, não para o banco.
 *
 * O Recovery Approval Graph não é exposto aqui de propósito: ele executa operações de
 * recuperação e só roda pelo worker, depois de aprovação humana registrada e revalidada.
 */
import { llmEnvSchema, parseEnv } from '@aiops/config';
import { createLogger } from '@aiops/logger';
import { createLlmClient } from '../llm/factory.js';
import { Budget, withBudget } from '../llm/types.js';
import { McpHub } from '../mcp/hub.js';
import { buildReadServers, type ResolvedIntegration } from '../mcp/launch-config.js';
import type { EngineRepository } from '../persistence/ports.js';
import { buildInvestigationGraph } from './investigation/graph.js';
import { buildValidationGraph } from './validation/graph.js';

// createLlmClient também liga o tracing do LangSmith quando LANGSMITH_API_KEY está definida.
const env = parseEnv(llmEnvSchema);
const logger = createLogger({ name: 'langgraph-studio' });

function studioIntegrations(): ResolvedIntegration[] {
  const list: ResolvedIntegration[] = [];
  const add = (provider: ResolvedIntegration['provider'], config: Record<string, unknown>, secrets: Record<string, string> = {}) =>
    list.push({ id: `studio-${provider.toLowerCase()}`, provider, config, secrets });
  if (process.env.PROMETHEUS_URL) add('PROMETHEUS', { url: process.env.PROMETHEUS_URL });
  if (process.env.LOKI_URL) add('LOKI', { url: process.env.LOKI_URL });
  if (process.env.DEMO_API_URL) add('LAB_DEPLOYMENTS', { url: process.env.DEMO_API_URL });
  if (process.env.LAB_READONLY_DATABASE_URL) add('POSTGRES', {}, { connectionString: process.env.LAB_READONLY_DATABASE_URL });
  return list;
}

/** Repositório de console: o Studio mostra o estado do grafo; aqui só registramos os eventos. */
const consoleRepository: EngineRepository = {
  agentStarted: async ({ agent, iteration }) => `studio-${agent}-${iteration}-${Date.now()}`,
  agentFinished: async () => {},
  saveEvidence: async () => {},
  savePlan: async () => {},
  saveHypotheses: async () => {},
  saveDiagnosis: async () => {},
  createRecoveryPlan: async ({ investigationId }) => ({
    planId: `studio-plan-${investigationId}`,
    version: 1,
    planHash: 'studio-nao-persistido',
    serviceId: 'studio',
    environment: 'lab',
  }),
  updateUsage: async () => {},
  publish: async (investigationId, type) => {
    logger.info({ investigationId, type }, 'evento da investigação (Studio)');
  },
};

const integrations = studioIntegrations();
const hub = await McpHub.launch(buildReadServers(integrations, ['demo-api']));
const budget = new Budget({ maxLlmCalls: env.INVESTIGATION_MAX_LLM_CALLS, maxTokens: env.INVESTIGATION_MAX_TOKENS });

export const validation = buildValidationGraph();

export const investigation = buildInvestigationGraph({
  llm: withBudget(createLlmClient(env), budget),
  budget,
  hub,
  repo: consoleRepository,
  integrationIds: {
    observability: integrations.find((i) => i.provider === 'PROMETHEUS')?.id,
    logs: integrations.find((i) => i.provider === 'LOKI')?.id,
    database: integrations.find((i) => i.provider === 'POSTGRES')?.id,
    deployment: integrations.find((i) => i.provider === 'LAB_DEPLOYMENTS')?.id,
  },
  maxIterations: env.INVESTIGATION_MAX_ITERATIONS,
  maxToolCalls: env.AGENT_MAX_TOOL_CALLS,
});
