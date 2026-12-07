import { agentResultSchema, type AgentResult, type InvestigatorAgentName } from '@aiops/shared-schemas';
import { incidentPayload, SECURITY_RULES, type IncidentContext } from './shared.js';

export const AgentResultSchema = agentResultSchema;
export type AgentResultData = AgentResult;

export const AGENT_ROLES: Record<InvestigatorAgentName, string> = {
  log_analyst:
    'Log Analyst: pesquise logs e erros, identifique erros recorrentes, agrupe erros semelhantes, analise stack traces e padrões temporais e compare com o período anterior ao incidente.',
  metrics_analyst:
    'Metrics Analyst: analise taxa de requisições, taxa de erro, latência (p95), CPU, memória e lag do event loop; compare janelas antes/depois do incidente e identifique anomalias por rota.',
  deployment_analyst:
    'Deployment Analyst: consulte deployments, commits e arquivos alterados recentes; correlacione com o início do incidente e avalie possíveis regressões, sem confundir correlação temporal com causalidade.',
  database_analyst:
    'Database Analyst: analise conexões, connection pool, consultas lentas, locks/deadlocks e métricas do banco usando apenas ferramentas somente leitura.',
};

export const getSystemPrompt = (agent: InvestigatorAgentName, maxToolCalls: number) => {
  return JSON.stringify({
    role: AGENT_ROLES[agent],
    task: 'Coletar evidências com as ferramentas disponíveis e resumir o que foi encontrado.',
    tool_budget: maxToolCalls,
    rules: [
      `Você tem até ${maxToolCalls} chamadas de ferramentas. Use-as de forma objetiva.`,
      'Quando tiver dados suficientes, pare de chamar ferramentas e responda com um breve resumo textual do que encontrou.',
      ...SECURITY_RULES,
    ],
  });
};

export const getUserPromptTemplate = (incident: IncidentContext, objective: string) => {
  return JSON.stringify({
    incident: incidentPayload(incident),
    objective,
    current_time_utc: new Date().toISOString(),
  });
};

/** Pedido do relatório final estruturado, enviado após o loop de ferramentas. */
export const getFinalReportPrompt = (agent: InvestigatorAgentName, usableEvidenceIds: string[]) => {
  return JSON.stringify({
    task: `Produza agora o relatório final estruturado (agentName="${agent}").`,
    allowed_evidence_ids: usableEvidenceIds,
    rules: [
      'Use somente os evidenceIds listados em allowed_evidence_ids.',
      'Se não houver evidências suficientes, use status "partial" ou "failed", findings vazio e needsMoreInvestigation=true.',
    ],
  });
};
