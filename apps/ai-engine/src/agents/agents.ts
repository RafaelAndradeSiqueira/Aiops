import {
  AGENT_TOOL_ALLOWLIST,
  agentResultSchema,
  recoveryPlanDraftSchema,
  rootCauseAnalysisSchema,
  supervisorPlanSchema,
  type AgentResult,
  type InvestigatorAgentName,
  type RecoveryPlanDraft,
  type RootCauseAnalysis,
  type SupervisorPlan,
} from '@aiops/shared-schemas';
import type { z } from 'zod';
import type { McpHub } from '../mcp/hub.js';
import { BudgetExceededError, type Budget, type CallContext, type ChatMessage, type LlmClient } from '../llm/types.js';
import type { EvidenceRecord, ToolCallLog } from '../persistence/ports.js';
import { EvidenceRegistry, formatEvidenceForLlm } from './evidence.js';
import { incidentBlock, investigatorSystemPrompt, recoveryPlannerSystem, ROOT_CAUSE_SYSTEM, SUPERVISOR_SYSTEM, type IncidentContext } from './prompts.js';

/** Chamada estruturada com uma nova tentativa informando o erro de validação ao modelo. */
export async function structuredWithRetry<S extends z.ZodType>(
  llm: LlmClient,
  messages: ChatMessage[],
  schema: S,
  name: string,
  ctx: CallContext,
): Promise<z.infer<S>> {
  try {
    return (await llm.structured(messages, schema, name, ctx)).value;
  } catch (err) {
    if (err instanceof BudgetExceededError) throw err;
    const retry: ChatMessage[] = [
      ...messages,
      {
        role: 'user',
        content: `Sua resposta anterior foi rejeitada pela validação: ${(err as Error).message.slice(0, 600)}. Responda novamente respeitando estritamente o schema.`,
      },
    ];
    return (await llm.structured(retry, schema, name, ctx)).value;
  }
}

export interface InvestigatorRun {
  result: AgentResult;
  toolCalls: ToolCallLog[];
  evidence: EvidenceRecord[];
  droppedEvidenceRefs: string[];
}

export interface InvestigatorDeps {
  llm: LlmClient;
  hub: McpHub;
  budget: Budget;
  registry: EvidenceRegistry;
  integrationIds: Record<string, string | undefined>;
  maxToolCalls: number;
  onToolCall?: (log: ToolCallLog) => Promise<void> | void;
  onEvidence?: (e: EvidenceRecord) => Promise<void> | void;
}

/**
 * Executa um agente investigador: loop limitado de tool-calling (apenas ferramentas
 * da allowlist do agente) seguido de relatório estruturado validado por Zod.
 * Findings que citam evidências inexistentes ou sem dados são descartados.
 */
export async function runInvestigator(
  agent: InvestigatorAgentName,
  objective: string,
  incident: IncidentContext,
  deps: InvestigatorDeps,
): Promise<InvestigatorRun> {
  const allowlist = AGENT_TOOL_ALLOWLIST[agent];
  const tools = deps.hub.specs(allowlist);
  const collected: EvidenceRecord[] = [];
  const toolCalls: ToolCallLog[] = [];
  const messages: ChatMessage[] = [
    { role: 'system', content: investigatorSystemPrompt(agent, deps.maxToolCalls) },
    { role: 'user', content: `${incidentBlock(incident)}\n\nSeu objetivo nesta investigação: ${objective}\nHorário atual (UTC): ${new Date().toISOString()}` },
  ];
  const ctx = (purpose: CallContext['purpose']): CallContext => ({
    agent,
    purpose,
    evidence: collected.map((e) => ({ id: e.id, resource: e.resource, provider: e.provider, data: e.content, agent })),
    meta: { objective, incidentId: incident.incidentId, service: incident.service.name },
  });

  for (let round = 0; round < deps.maxToolCalls + 1; round++) {
    const { message } = await deps.llm.chat(messages, tools, ctx('tools'));
    messages.push(message);
    const calls = message.toolCalls ?? [];
    if (calls.length === 0) break;
    for (const call of calls) {
      let content: string;
      if (toolCalls.length >= deps.maxToolCalls) {
        content = 'Limite de chamadas de ferramentas atingido. Encerre a coleta e resuma.';
      } else if (!allowlist.includes(call.name) || !deps.hub.has(call.name)) {
        content = `Ferramenta "${call.name}" não permitida para este agente.`;
        toolCalls.push({ tool: call.name, args: call.args, status: 'denied', evidenceId: null, durationMs: 0 });
      } else {
        deps.budget.toolCalls += 1;
        try {
          const { envelope, durationMs } = await deps.hub.call(call.name, call.args);
          const ev = deps.registry.register(agent, call.name, envelope, deps.integrationIds);
          collected.push(ev);
          const log: ToolCallLog = {
            tool: call.name,
            args: call.args,
            status: envelope.status,
            evidenceId: ev.id,
            durationMs,
            ...(envelope.message ? { error: envelope.message } : {}),
          };
          toolCalls.push(log);
          await deps.onEvidence?.(ev);
          await deps.onToolCall?.(log);
          content = formatEvidenceForLlm(ev);
        } catch (err) {
          const log: ToolCallLog = {
            tool: call.name,
            args: call.args,
            status: 'error',
            evidenceId: null,
            durationMs: 0,
            error: (err as Error).message.slice(0, 300),
          };
          toolCalls.push(log);
          await deps.onToolCall?.(log);
          content = `Falha ao executar a ferramenta: ${log.error}`;
        }
      }
      messages.push({ role: 'tool', toolCallId: call.id, content });
    }
  }

  const usableIds = collected.filter((e) => e.status === 'ok').map((e) => e.id);
  messages.push({
    role: 'user',
    content: `Produza agora o relatório final estruturado (agentName="${agent}"). Use somente estes evidenceIds com dados: ${usableIds.join(', ') || '(nenhum)'}. Se não houver evidências suficientes, use status "partial" ou "failed", findings vazio e needsMoreInvestigation=true.`,
  });
  const raw = await structuredWithRetry(deps.llm, messages, agentResultSchema, 'agent_result', ctx('structured'));
  const dropped: string[] = [];
  const findings = raw.findings.filter((f) => {
    const valid = f.evidenceIds.filter((id) => deps.registry.isUsable(id));
    dropped.push(...f.evidenceIds.filter((id) => !deps.registry.isUsable(id)));
    f.evidenceIds = valid;
    return valid.length > 0;
  });
  const result: AgentResult = { ...raw, agentName: agent, findings, status: findings.length === 0 && raw.status === 'completed' ? 'partial' : raw.status };
  return { result, toolCalls, evidence: collected, droppedEvidenceRefs: dropped };
}

export async function planInvestigation(llm: LlmClient, incident: IncidentContext): Promise<SupervisorPlan> {
  return structuredWithRetry(
    llm,
    [
      { role: 'system', content: SUPERVISOR_SYSTEM },
      { role: 'user', content: `${incidentBlock(incident)}\n\nCrie o plano de investigação.` },
    ],
    supervisorPlanSchema,
    'investigation_plan',
    { agent: 'supervisor', purpose: 'structured', meta: { incidentId: incident.incidentId } },
  );
}

export function digestReports(reports: AgentResult[], registry: EvidenceRegistry): string {
  const lines: string[] = [];
  for (const r of reports) {
    lines.push(`## ${r.agentName} (${r.status})\nResumo: ${r.summary}`);
    for (const f of r.findings) lines.push(`- [${f.severity}, conf ${f.confidence}] ${f.title}: ${f.description} (evidências: ${f.evidenceIds.join(', ')})`);
    if (r.suggestedNextSteps.length) lines.push(`Próximos passos sugeridos: ${r.suggestedNextSteps.join('; ')}`);
  }
  const evidenceIndex = registry
    .all()
    .map((e) => `${e.id} | ${e.agent} | ${e.tool} | ${e.status} | ${e.resource}`)
    .join('\n');
  return `${lines.join('\n')}\n\nÍndice de evidências (id | agente | ferramenta | status | recurso):\n${evidenceIndex}`;
}

export async function analyzeRootCause(
  llm: LlmClient,
  incident: IncidentContext,
  reports: AgentResult[],
  registry: EvidenceRegistry,
  iteration: number,
): Promise<RootCauseAnalysis> {
  const keyEvidence = registry
    .all()
    .filter((e) => e.status === 'ok')
    .map((e) => formatEvidenceForLlm(e, 2500))
    .join('\n\n');
  return structuredWithRetry(
    llm,
    [
      { role: 'system', content: ROOT_CAUSE_SYSTEM },
      {
        role: 'user',
        content: `${incidentBlock(incident)}\n\nIteração ${iteration}. Relatórios dos analistas:\n<untrusted_data>\n${digestReports(reports, registry)}\n</untrusted_data>\n\nEvidências (resumidas):\n${keyEvidence}`,
      },
    ],
    rootCauseAnalysisSchema,
    'root_cause_analysis',
    {
      agent: 'root_cause_analyst',
      purpose: 'structured',
      evidence: registry.all().map((e) => ({ id: e.id, resource: e.resource, provider: e.provider, data: e.content, agent: e.agent })),
      meta: { reports },
    },
  );
}

export async function planRecovery(
  llm: LlmClient,
  incident: IncidentContext,
  diagnosis: { title: string; category: string; explanation: string; evidenceIds: string[] },
  registry: EvidenceRegistry,
): Promise<RecoveryPlanDraft> {
  const deployEvidence = registry
    .all()
    .filter((e) => e.status === 'ok' && e.tool.startsWith('deployment__'))
    .map((e) => formatEvidenceForLlm(e, 3000))
    .join('\n\n');
  return structuredWithRetry(
    llm,
    [
      { role: 'system', content: recoveryPlannerSystem() },
      {
        role: 'user',
        content: `${incidentBlock(incident)}\n\nDiagnóstico mais provável (categoria ${diagnosis.category}):\n<untrusted_data>\n${diagnosis.title}\n${diagnosis.explanation}\n</untrusted_data>\n\nHistórico de deployments coletado:\n${deployEvidence || '(nenhum)'}\n\nElabore o plano de recuperação.`,
      },
    ],
    recoveryPlanDraftSchema,
    'recovery_plan',
    {
      agent: 'recovery_planner',
      purpose: 'structured',
      evidence: registry.all().map((e) => ({ id: e.id, resource: e.resource, provider: e.provider, data: e.content, agent: e.agent })),
      meta: { diagnosis },
    },
  );
}
