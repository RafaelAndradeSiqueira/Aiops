import { Annotation, END, Send, START, StateGraph, type BaseCheckpointSaver } from '@langchain/langgraph';
import type { AgentResult, InvestigatorAgentName, RootCauseAnalysis, SupervisorPlan } from '@aiops/shared-schemas';
import { analyzeRootCause, planInvestigation, planRecovery, runInvestigator } from '../agents/agents.js';
import { EvidenceRegistry } from '../agents/evidence.js';
import type { IncidentContext } from '../agents/prompts.js';
import type { Budget, LlmClient } from '../llm/types.js';
import type { McpHub } from '../mcp/hub.js';
import type { Diagnosis, EngineRepository, EvidenceRecord, RankedHypothesis } from '../persistence/ports.js';
import { validateRootCause } from './validation.js';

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

const InvestigationState = Annotation.Root({
  investigationId: Annotation<string>,
  incident: Annotation<IncidentContext>,
  iteration: Annotation<number>({ reducer: (_a, b) => b, default: () => 1 }),
  plan: Annotation<SupervisorPlan | null>({ reducer: (_a, b) => b, default: () => null }),
  pendingTasks: Annotation<InvestigationTask[]>({ reducer: (_a, b) => b, default: () => [] }),
  reports: Annotation<AgentResult[]>({ reducer: (a, b) => a.concat(b), default: () => [] }),
  evidence: Annotation<EvidenceRecord[]>({ reducer: (a, b) => a.concat(b), default: () => [] }),
  analysis: Annotation<RootCauseAnalysis | null>({ reducer: (_a, b) => b, default: () => null }),
  hypotheses: Annotation<RankedHypothesis[]>({ reducer: (_a, b) => b, default: () => [] }),
  diagnosis: Annotation<Diagnosis | null>({ reducer: (_a, b) => b, default: () => null }),
  decision: Annotation<'diagnosis' | 'needs_more_investigation' | null>({ reducer: (_a, b) => b, default: () => null }),
  validationNotes: Annotation<string[]>({ reducer: (a, b) => a.concat(b), default: () => [] }),
  recoveryPlan: Annotation<PlanRef | null>({ reducer: (_a, b) => b, default: () => null }),
  outcome: Annotation<'awaiting_approval' | 'inconclusive' | 'no_recovery_plan' | null>({ reducer: (_a, b) => b, default: () => null }),
});
export type InvestigationGraphState = typeof InvestigationState.State;

interface InvestigatorInput {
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
  /** Inicia o Recovery Approval Graph para o plano criado (até a pausa de aprovação). */
}

const INVESTIGATORS: InvestigatorAgentName[] = ['log_analyst', 'metrics_analyst', 'deployment_analyst', 'database_analyst'];

export function buildInvestigationGraph(deps: InvestigationDeps, checkpointer?: BaseCheckpointSaver) {
  const registry = new EvidenceRegistry();
  // Após uma retomada (checkpoint), o registro em memória é reconstruído a partir do estado persistido.
  const sync = (s: InvestigationGraphState) => {
    for (const e of s.evidence) if (!registry.has(e.id)) registry.add(e);
  };
  const usage = (s: InvestigationGraphState) => deps.repo.updateUsage(s.investigationId, { ...deps.budget.snapshot(), iterations: s.iteration });

  const loadContext = async (s: InvestigationGraphState) => {
    await deps.repo.publish(s.investigationId, 'investigation.started', {
      incidentId: s.incident.incidentId,
      service: s.incident.service.name,
      llmMode: deps.llm.mode,
      model: deps.llm.model,
    });
    return {};
  };

  const supervisorPlan = async (s: InvestigationGraphState) => {
    const plan = await planInvestigation(deps.llm, s.incident);
    // Deduplica por agente (o Supervisor controla a execução paralela).
    const seen = new Set<string>();
    const tasks = plan.tasks.filter((t) => (seen.has(t.agent) ? false : (seen.add(t.agent), true)));
    await deps.repo.savePlan(s.investigationId, { ...plan, tasks });
    await deps.repo.publish(s.investigationId, 'investigation.plan', { summary: plan.summary, tasks });
    return { plan: { ...plan, tasks }, pendingTasks: tasks };
  };

  const fanOut = (s: InvestigationGraphState) =>
    s.pendingTasks.map(
      (task) =>
        new Send('investigator', { task, iteration: s.iteration, investigationId: s.investigationId, incident: s.incident } satisfies InvestigatorInput),
    );

  const investigator = async (input: InvestigatorInput) => {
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

  const collect = async (s: InvestigationGraphState) => {
    sync(s);
    await usage(s);
    return {};
  };

  const rootCause = async (s: InvestigationGraphState) => {
    sync(s);
    const analysis = await analyzeRootCause(deps.llm, s.incident, s.reports, registry, s.iteration);
    return { analysis };
  };

  const validate = async (s: InvestigationGraphState) => {
    const result = await validateRootCause(
      s.analysis!,
      s.evidence.map((e) => ({ id: e.id, agent: e.agent, status: e.status })),
    );
    await deps.repo.saveHypotheses(s.investigationId, s.iteration, result.hypotheses);
    await deps.repo.publish(s.investigationId, 'hypotheses.ranked', {
      iteration: s.iteration,
      decision: result.decision,
      hypotheses: result.hypotheses.map((h) => ({ title: h.title, score: h.score, status: h.status, coverage: h.coverage })),
      notes: result.reasons,
    });
    return { hypotheses: result.hypotheses, decision: result.decision, diagnosis: result.diagnosis, validationNotes: result.reasons };
  };

  const afterValidate = (s: InvestigationGraphState) => {
    if (s.decision === 'diagnosis') return 'recovery_planner';
    if (s.iteration < deps.maxIterations) return 'reinvestigate';
    return 'finalize';
  };

  const reinvestigate = async (s: InvestigationGraphState) => {
    const requested = s.analysis?.additionalInvestigation ?? [];
    const fallback = s.reports.filter((r) => r.needsMoreInvestigation && INVESTIGATORS.includes(r.agentName as InvestigatorAgentName));
    const tasks: InvestigationTask[] = requested.length
      ? requested
      : fallback.map((r) => ({
          agent: r.agentName as InvestigatorAgentName,
          objective: `Aprofundar a investigação. Lacunas apontadas: ${r.suggestedNextSteps.join('; ') || r.summary}`.slice(0, 1000),
        }));
    const finalTasks = tasks.length
      ? tasks
      : INVESTIGATORS.map((agent) => ({ agent, objective: 'Coletar evidências adicionais que confirmem ou refutem as hipóteses atuais.' }));
    const seen = new Set<string>();
    const dedup = finalTasks.filter((t) => (seen.has(t.agent) ? false : (seen.add(t.agent), true)));
    await deps.repo.publish(s.investigationId, 'investigation.reinvestigate', { iteration: s.iteration + 1, tasks: dedup, reasons: s.validationNotes });
    return { iteration: s.iteration + 1, pendingTasks: dedup };
  };

  const recoveryPlanner = async (s: InvestigationGraphState) => {
    sync(s);
    await deps.repo.saveDiagnosis(s.investigationId, s.diagnosis, `Diagnóstico: ${s.diagnosis!.title}`);
    await deps.repo.publish(s.investigationId, 'diagnosis.ready', { diagnosis: s.diagnosis });
    const draft = await planRecovery(deps.llm, s.incident, s.diagnosis!, registry);
    const ref = await deps.repo.createRecoveryPlan({ investigationId: s.investigationId, draft });
    await deps.repo.publish(s.investigationId, 'recovery.plan_ready', {
      planId: ref.planId,
      version: ref.version,
      planHash: ref.planHash,
      riskLevel: draft.riskLevel,
      steps: draft.steps,
    });
    return { recoveryPlan: ref };
  };

  /**
   * Marca a investigação como aguardando aprovação. O Recovery Approval Graph é iniciado
   * pelo engine APÓS este grafo terminar: invocá-lo dentro de um nó faria o interrupt()
   * do grafo de aprovação se propagar para este grafo (contexto herdado do LangGraph).
   */
  const createApproval = async (s: InvestigationGraphState) => {
    await usage(s);
    return { outcome: 'awaiting_approval' as const };
  };

  const finalize = async (s: InvestigationGraphState) => {
    await deps.repo.saveDiagnosis(
      s.investigationId,
      s.diagnosis ? { ...s.diagnosis, conclusive: false } : null,
      'Investigação inconclusiva: evidências insuficientes para um diagnóstico confiável.',
    );
    await usage(s);
    return { outcome: 'inconclusive' as const };
  };

  return new StateGraph(InvestigationState)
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
