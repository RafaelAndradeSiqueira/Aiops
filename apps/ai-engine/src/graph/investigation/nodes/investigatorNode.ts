import type { AgentResult } from '@aiops/shared-schemas';
import { runInvestigator } from '../../../agents/agents.js';
import type { InvestigationRuntime } from '../runtime.js';
import type { InvestigationUpdate, InvestigatorInput } from '../state.js';

/**
 * Executa UM especialista (log/metrics/deployment/database). Recebe o payload do `Send`, não o
 * estado completo. Falhas viram relatório `failed` em vez de derrubar a investigação inteira.
 */
export function createInvestigatorNode({ deps, registry }: InvestigationRuntime) {
  return async (input: InvestigatorInput): Promise<InvestigationUpdate> => {
    const { task, iteration, investigationId, incident } = input;
    const execId = await deps.repo.agentStarted({ investigationId, agent: task.agent, iteration, objective: task.objective });
    await deps.repo.publish(investigationId, 'agent.started', { agent: task.agent, iteration, objective: task.objective, executionId: execId });
    const tokensBefore = deps.budget.totalTokens;
    try {
      const run = await runInvestigator(task.agent, task.objective, incident, {
        llm: deps.llm,
        hub: deps.hub,
        budget: deps.budget,
        registry,
        integrationIds: deps.integrationIds,
        maxToolCalls: deps.maxToolCalls,
        onEvidence: async (e) => {
          await deps.repo.saveEvidence(investigationId, execId, e);
          await deps.repo.publish(investigationId, 'evidence.collected', {
            evidenceId: e.id,
            agent: task.agent,
            tool: e.tool,
            status: e.status,
            resource: e.resource,
          });
        },
        onToolCall: (log) => deps.repo.publish(investigationId, 'agent.tool_call', { agent: task.agent, ...log }),
      });
      const status = run.result.status === 'completed' ? 'COMPLETED' : run.result.status === 'partial' ? 'PARTIAL' : 'FAILED';
      await deps.repo.agentFinished(execId, { status, result: run.result, toolCalls: run.toolCalls, tokens: deps.budget.totalTokens - tokensBefore });
      await deps.repo.publish(investigationId, 'agent.completed', {
        agent: task.agent,
        iteration,
        status: run.result.status,
        summary: run.result.summary,
        findings: run.result.findings.length,
        droppedEvidenceRefs: run.droppedEvidenceRefs,
      });
      return { reports: [run.result], evidence: run.evidence };
    } catch (err) {
      const message = (err as Error).message.slice(0, 500);
      await deps.repo.agentFinished(execId, { status: 'FAILED', toolCalls: [], tokens: deps.budget.totalTokens - tokensBefore, error: message });
      await deps.repo.publish(investigationId, 'agent.failed', { agent: task.agent, iteration, error: message });
      const failed: AgentResult = {
        agentName: task.agent,
        status: 'failed',
        summary: `Falha na execução: ${message}`,
        findings: [],
        suggestedNextSteps: [],
        needsMoreInvestigation: true,
      };
      return { reports: [failed], evidence: [] };
    }
  };
}
