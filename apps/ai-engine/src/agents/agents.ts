import {
  AGENT_TOOL_ALLOWLIST,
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
import * as investigatorPrompt from '../prompts/investigator.js';
import * as recoveryPlannerPrompt from '../prompts/recoveryPlanner.js';
import * as rootCausePrompt from '../prompts/rootCause.js';
import type { IncidentContext } from '../prompts/shared.js';
import * as supervisorPrompt from '../prompts/supervisor.js';

export async function structuredWithRetry<S extends z.ZodType>(
  llm: LlmClient,
  messages: ChatMessage[],
  schema: S,
  name: string,
  callContext: CallContext,
): Promise<z.infer<S>> {
  try {
    return (await llm.structured(messages, schema, name, callContext)).value;
  } catch (llmError) {
    if (llmError instanceof BudgetExceededError) throw llmError;
    const retry: ChatMessage[] = [
      ...messages,
      {
        role: 'user',
        content: `Sua resposta anterior foi rejeitada pela validação: ${(llmError as Error).message.slice(0, 600)}. Responda novamente respeitando estritamente o schema.`,
      },
    ];

    return (await llm.structured(retry, schema, name, callContext)).value;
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
  onEvidence?: (evidence: EvidenceRecord) => Promise<void> | void;
}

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
    { role: 'system', content: investigatorPrompt.getSystemPrompt(agent, deps.maxToolCalls) },
    { role: 'user', content: investigatorPrompt.getUserPromptTemplate(incident, objective) },
  ];
  const callContextFor = (purpose: CallContext['purpose']): CallContext => ({
    agent,
    purpose,
    evidence: collected.map((evidence) => ({ id: evidence.id, resource: evidence.resource, provider: evidence.provider, data: evidence.content, agent })),
    meta: { objective, incidentId: incident.incidentId, service: incident.service.name },
  });

  for (let round = 0; round < deps.maxToolCalls + 1; round++) {
    const { message } = await deps.llm.chat(messages, tools, callContextFor('tools'));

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
          const { envelope: toolEnvelope, durationMs } = await deps.hub.call(call.name, call.args);
          const evidence = deps.registry.register(agent, call.name, toolEnvelope, deps.integrationIds);

          collected.push(evidence);
          const log: ToolCallLog = {
            tool: call.name,
            args: call.args,
            status: toolEnvelope.status,
            evidenceId: evidence.id,
            durationMs,
            ...(toolEnvelope.message ? { error: toolEnvelope.message } : {}),
          };

          toolCalls.push(log);
          await deps.onEvidence?.(evidence);
          await deps.onToolCall?.(log);
          content = formatEvidenceForLlm(evidence);
        } catch (toolError) {
          const log: ToolCallLog = {
            tool: call.name,
            args: call.args,
            status: 'error',
            evidenceId: null,
            durationMs: 0,
            error: (toolError as Error).message.slice(0, 300),
          };

          toolCalls.push(log);
          await deps.onToolCall?.(log);
          content = `Falha ao executar a ferramenta: ${log.error}`;
        }
      }

      messages.push({ role: 'tool', toolCallId: call.id, content });
    }
  }

  const usableIds = collected.filter((evidence) => evidence.status === 'ok').map((evidence) => evidence.id);

  messages.push({ role: 'user', content: investigatorPrompt.getFinalReportPrompt(agent, usableIds) });
  const rawResult = await structuredWithRetry(deps.llm, messages, investigatorPrompt.AgentResultSchema, 'agent_result', callContextFor('structured'));
  const dropped: string[] = [];
  const findings = rawResult.findings.filter((finding) => {
    const valid = finding.evidenceIds.filter((id) => deps.registry.isUsable(id));

    dropped.push(...finding.evidenceIds.filter((id) => !deps.registry.isUsable(id)));
    finding.evidenceIds = valid;

    return valid.length > 0;
  });
  const result: AgentResult = {
    ...rawResult,
    agentName: agent,
    findings,
    status: findings.length === 0 && rawResult.status === 'completed' ? 'partial' : rawResult.status,
  };

  return { result, toolCalls, evidence: collected, droppedEvidenceRefs: dropped };
}

export async function planInvestigation(llm: LlmClient, incident: IncidentContext): Promise<SupervisorPlan> {
  return structuredWithRetry(
    llm,
    [
      { role: 'system', content: supervisorPrompt.getSystemPrompt() },
      { role: 'user', content: supervisorPrompt.getUserPromptTemplate(incident) },
    ],
    supervisorPrompt.SupervisorPlanSchema,
    'investigation_plan',
    { agent: 'supervisor', purpose: 'structured', meta: { incidentId: incident.incidentId } },
  );
}

export function digestReports(reports: AgentResult[], registry: EvidenceRegistry): string {
  const lines: string[] = [];

  for (const report of reports) {
    lines.push(`## ${report.agentName} (${report.status})\nResumo: ${report.summary}`);
    for (const finding of report.findings)
      lines.push(
        `- [${finding.severity}, conf ${finding.confidence}] ${finding.title}: ${finding.description} (evidências: ${finding.evidenceIds.join(', ')})`,
      );
    if (report.suggestedNextSteps.length) lines.push(`Próximos passos sugeridos: ${report.suggestedNextSteps.join('; ')}`);
  }

  const evidenceIndex = registry
    .all()
    .map((evidence) => `${evidence.id} | ${evidence.agent} | ${evidence.tool} | ${evidence.status} | ${evidence.resource}`)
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
    .filter((evidence) => evidence.status === 'ok')
    .map((evidence) => formatEvidenceForLlm(evidence, 2500))
    .join('\n\n');

  return structuredWithRetry(
    llm,
    [
      { role: 'system', content: rootCausePrompt.getSystemPrompt() },
      {
        role: 'user',
        content: rootCausePrompt.getUserPromptTemplate({ incident, iteration, reportsDigest: digestReports(reports, registry), evidence: keyEvidence }),
      },
    ],
    rootCausePrompt.RootCauseAnalysisSchema,
    'root_cause_analysis',
    {
      agent: 'root_cause_analyst',
      purpose: 'structured',
      evidence: registry
        .all()
        .map((evidence) => ({ id: evidence.id, resource: evidence.resource, provider: evidence.provider, data: evidence.content, agent: evidence.agent })),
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
    .filter((evidence) => evidence.status === 'ok' && evidence.tool.startsWith('deployment__'))
    .map((evidence) => formatEvidenceForLlm(evidence, 3000))
    .join('\n\n');

  return structuredWithRetry(
    llm,
    [
      { role: 'system', content: recoveryPlannerPrompt.getSystemPrompt() },
      { role: 'user', content: recoveryPlannerPrompt.getUserPromptTemplate({ incident, diagnosis, deploymentEvidence: deployEvidence }) },
    ],
    recoveryPlannerPrompt.RecoveryPlanSchema,
    'recovery_plan',
    {
      agent: 'recovery_planner',
      purpose: 'structured',
      evidence: registry
        .all()
        .map((evidence) => ({ id: evidence.id, resource: evidence.resource, provider: evidence.provider, data: evidence.content, agent: evidence.agent })),
      meta: { diagnosis },
    },
  );
}
