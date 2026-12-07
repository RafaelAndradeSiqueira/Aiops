import type { AgentResult, InvestigatorAgentName } from '@aiops/shared-schemas';
import { END, Send, START, StateGraph, type BaseCheckpointSaver } from '@langchain/langgraph';
import { analyzeRootCause, planInvestigation, planRecovery, runInvestigator } from '../../agents/agents.js';
import { EvidenceRegistry } from '../../agents/evidence.js';
import { validateRootCause } from '../validation/graph.js';
import {
  INVESTIGATORS,
  InvestigationStateSchema,
  uniqueByAgent,
  type InvestigationDeps,
  type InvestigationGraphState,
  type InvestigationTask,
  type InvestigationUpdate,
  type InvestigatorInput,
} from './state.js';

const fanOut = (state: Pick<InvestigationGraphState, 'pendingTasks' | 'iteration' | 'investigationId' | 'incident'>) =>
  state.pendingTasks.map(
    (task) =>
      new Send('investigator', {
        task,
        iteration: state.iteration,
        investigationId: state.investigationId,
        incident: state.incident,
      } satisfies InvestigatorInput),
  );

export function buildInvestigationGraph(deps: InvestigationDeps, checkpointer?: BaseCheckpointSaver) {
  const { repo } = deps;
  const registry = new EvidenceRegistry();

  const syncRegistry = (state: InvestigationGraphState) => {
    for (const evidence of state.evidence) if (!registry.has(evidence.id)) registry.add(evidence);
  };

  const saveUsage = (state: InvestigationGraphState) => repo.updateUsage(state.investigationId, { ...deps.budget.snapshot(), iterations: state.iteration });

  const loadContext = async (state: InvestigationGraphState): Promise<InvestigationUpdate> => {
    await repo.publish(state.investigationId, 'investigation.started', {
      incidentId: state.incident.incidentId,
      service: state.incident.service.name,
      llmMode: deps.llm.mode,
      model: deps.llm.model,
    });

    return {};
  };

  const supervisorPlan = async (state: InvestigationGraphState): Promise<InvestigationUpdate> => {
    const plan = await planInvestigation(deps.llm, state.incident);
    const tasks = uniqueByAgent(plan.tasks);

    await repo.savePlan(state.investigationId, { ...plan, tasks });
    await repo.publish(state.investigationId, 'investigation.plan', { summary: plan.summary, tasks });

    return { plan: { ...plan, tasks }, pendingTasks: tasks };
  };

  const investigator = async ({ task, iteration, investigationId, incident }: InvestigatorInput): Promise<InvestigationUpdate> => {
    const executionId = await repo.agentStarted({ investigationId, agent: task.agent, iteration, objective: task.objective });

    await repo.publish(investigationId, 'agent.started', { agent: task.agent, iteration, objective: task.objective, executionId });
    const tokensBefore = deps.budget.totalTokens;

    try {
      const run = await runInvestigator(task.agent, task.objective, incident, {
        llm: deps.llm,
        hub: deps.hub,
        budget: deps.budget,
        registry,
        integrationIds: deps.integrationIds,
        maxToolCalls: deps.maxToolCalls,
        onEvidence: async (evidence) => {
          await repo.saveEvidence(investigationId, executionId, evidence);
          await repo.publish(investigationId, 'evidence.collected', {
            evidenceId: evidence.id,
            agent: task.agent,
            tool: evidence.tool,
            status: evidence.status,
            resource: evidence.resource,
          });
        },
        onToolCall: (log) => repo.publish(investigationId, 'agent.tool_call', { agent: task.agent, ...log }),
      });
      const status = run.result.status === 'completed' ? 'COMPLETED' : run.result.status === 'partial' ? 'PARTIAL' : 'FAILED';

      await repo.agentFinished(executionId, { status, result: run.result, toolCalls: run.toolCalls, tokens: deps.budget.totalTokens - tokensBefore });
      await repo.publish(investigationId, 'agent.completed', {
        agent: task.agent,
        iteration,
        status: run.result.status,
        summary: run.result.summary,
        findings: run.result.findings.length,
        droppedEvidenceRefs: run.droppedEvidenceRefs,
      });

      return { reports: [run.result], evidence: run.evidence };
    } catch (agentError) {
      const message = (agentError as Error).message.slice(0, 500);

      await repo.agentFinished(executionId, { status: 'FAILED', toolCalls: [], tokens: deps.budget.totalTokens - tokensBefore, error: message });
      await repo.publish(investigationId, 'agent.failed', { agent: task.agent, iteration, error: message });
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

  const collect = async (state: InvestigationGraphState): Promise<InvestigationUpdate> => {
    syncRegistry(state);
    await saveUsage(state);

    return {};
  };

  const rootCause = async (state: InvestigationGraphState): Promise<InvestigationUpdate> => {
    syncRegistry(state);

    return { analysis: await analyzeRootCause(deps.llm, state.incident, state.reports, registry, state.iteration) };
  };

  const validate = async (state: InvestigationGraphState): Promise<InvestigationUpdate> => {
    if (!state.analysis) throw new Error('validate: análise de causa raiz ausente no estado');
    const result = await validateRootCause(
      state.analysis,
      state.evidence.map((evidence) => ({ id: evidence.id, agent: evidence.agent, status: evidence.status })),
    );

    await repo.saveHypotheses(state.investigationId, state.iteration, result.hypotheses);
    await repo.publish(state.investigationId, 'hypotheses.ranked', {
      iteration: state.iteration,
      decision: result.decision,
      hypotheses: result.hypotheses.map(({ title, score, status, coverage }) => ({ title, score, status, coverage })),
      notes: result.reasons,
    });

    return { hypotheses: result.hypotheses, decision: result.decision, diagnosis: result.diagnosis, validationNotes: result.reasons };
  };

  const reinvestigate = async (state: InvestigationGraphState): Promise<InvestigationUpdate> => {
    const requested = state.analysis?.additionalInvestigation ?? [];
    const pending = state.reports.filter((report) => report.needsMoreInvestigation && INVESTIGATORS.includes(report.agentName as InvestigatorAgentName));
    let tasks: InvestigationTask[] = requested.length
      ? requested
      : pending.map((report) => ({
          agent: report.agentName as InvestigatorAgentName,
          objective: `Aprofundar a investigação. Lacunas apontadas: ${report.suggestedNextSteps.join('; ') || report.summary}`.slice(0, 1000),
        }));

    if (!tasks.length) {
      tasks = INVESTIGATORS.map((agent) => ({ agent, objective: 'Coletar evidências adicionais que confirmem ou refutem as hipóteses atuais.' }));
    }

    tasks = uniqueByAgent(tasks);
    await repo.publish(state.investigationId, 'investigation.reinvestigate', { iteration: state.iteration + 1, tasks, reasons: state.validationNotes });

    return { iteration: state.iteration + 1, pendingTasks: tasks };
  };

  const recoveryPlanner = async (state: InvestigationGraphState): Promise<InvestigationUpdate> => {
    syncRegistry(state);
    const { diagnosis } = state;

    if (!diagnosis) throw new Error('recovery_planner: diagnóstico ausente no estado');
    await repo.saveDiagnosis(state.investigationId, diagnosis, `Diagnóstico: ${diagnosis.title}`);
    await repo.publish(state.investigationId, 'diagnosis.ready', { diagnosis });
    const draft = await planRecovery(deps.llm, state.incident, diagnosis, registry);
    const planRef = await repo.createRecoveryPlan({ investigationId: state.investigationId, draft });

    await repo.publish(state.investigationId, 'recovery.plan_ready', {
      planId: planRef.planId,
      version: planRef.version,
      planHash: planRef.planHash,
      riskLevel: draft.riskLevel,
      steps: draft.steps,
    });

    return { recoveryPlan: planRef };
  };

  const createApproval = async (state: InvestigationGraphState): Promise<InvestigationUpdate> => {
    await saveUsage(state);

    return { outcome: 'awaiting_approval' };
  };

  const finalize = async (state: InvestigationGraphState): Promise<InvestigationUpdate> => {
    await repo.saveDiagnosis(
      state.investigationId,
      state.diagnosis ? { ...state.diagnosis, conclusive: false } : null,
      'Investigação inconclusiva: evidências insuficientes para um diagnóstico confiável.',
    );
    await saveUsage(state);

    return { outcome: 'inconclusive' };
  };

  const afterValidate = (state: Pick<InvestigationGraphState, 'decision' | 'iteration'>) => {
    if (state.decision === 'diagnosis') return 'recovery_planner';
    if (state.iteration < deps.maxIterations) return 'reinvestigate';

    return 'finalize';
  };

  return new StateGraph({ stateSchema: InvestigationStateSchema })
    .addNode('load_context', loadContext)
    .addNode('supervisor_plan', supervisorPlan)
    .addNode('investigator', investigator)
    .addNode('collect', collect)
    .addNode('root_cause', rootCause)
    .addNode('validate', validate)
    .addNode('reinvestigate', reinvestigate)
    .addNode('recovery_planner', recoveryPlanner)
    .addNode('create_approval', createApproval)
    .addNode('finalize', finalize)
    .addEdge(START, 'load_context')
    .addEdge('load_context', 'supervisor_plan')
    .addConditionalEdges('supervisor_plan', fanOut, ['investigator'])
    .addEdge('investigator', 'collect')
    .addEdge('collect', 'root_cause')
    .addEdge('root_cause', 'validate')
    .addConditionalEdges('validate', afterValidate, ['recovery_planner', 'reinvestigate', 'finalize'])
    .addConditionalEdges('reinvestigate', fanOut, ['investigator'])
    .addEdge('recovery_planner', 'create_approval')
    .addEdge('create_approval', END)
    .addEdge('finalize', END)
    .compile({ checkpointer });
}
