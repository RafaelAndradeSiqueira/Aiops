import { END, Send, START, StateGraph, type BaseCheckpointSaver } from '@langchain/langgraph';
import { createCollectNode } from './nodes/collectNode.js';
import { createCreateApprovalNode } from './nodes/createApprovalNode.js';
import { createFinalizeNode } from './nodes/finalizeNode.js';
import { createInvestigatorNode } from './nodes/investigatorNode.js';
import { createLoadContextNode } from './nodes/loadContextNode.js';
import { createRecoveryPlannerNode } from './nodes/recoveryPlannerNode.js';
import { createReinvestigateNode } from './nodes/reinvestigateNode.js';
import { createRootCauseNode } from './nodes/rootCauseNode.js';
import { createSupervisorPlanNode } from './nodes/supervisorPlanNode.js';
import { createValidateNode } from './nodes/validateNode.js';
import { createInvestigationRuntime } from './runtime.js';
import { InvestigationStateSchema, type InvestigationDeps, type InvestigationGraphState, type InvestigatorInput } from './state.js';

/** Fan-out paralelo: um `Send` por tarefa pendente para o nó `investigator`. */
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

/**
 * Incident Investigation Graph:
 * load_context → supervisor_plan → (Send) investigator × N → collect → root_cause → validate
 * → recovery_planner → create_approval | reinvestigate (loop limitado) | finalize (inconclusiva).
 */
export function buildInvestigationGraph(deps: InvestigationDeps, checkpointer?: BaseCheckpointSaver) {
  const runtime = createInvestigationRuntime(deps);

  const afterValidate = (state: Pick<InvestigationGraphState, 'decision' | 'iteration'>) => {
    if (state.decision === 'diagnosis') return 'recovery_planner';
    if (state.iteration < deps.maxIterations) return 'reinvestigate';
    return 'finalize';
  };

  return new StateGraph({ stateSchema: InvestigationStateSchema })
    .addNode('load_context', createLoadContextNode(runtime))
    .addNode('supervisor_plan', createSupervisorPlanNode(runtime))
    .addNode('investigator', createInvestigatorNode(runtime))
    .addNode('collect', createCollectNode(runtime))
    .addNode('root_cause', createRootCauseNode(runtime))
    .addNode('validate', createValidateNode(runtime))
    .addNode('reinvestigate', createReinvestigateNode(runtime))
    .addNode('recovery_planner', createRecoveryPlannerNode(runtime))
    .addNode('create_approval', createCreateApprovalNode(runtime))
    .addNode('finalize', createFinalizeNode(runtime))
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
