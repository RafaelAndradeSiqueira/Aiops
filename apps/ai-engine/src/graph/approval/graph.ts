import { END, START, StateGraph, type BaseCheckpointSaver } from '@langchain/langgraph';
import { createAssessRiskNode } from './nodes/assessRiskNode.js';
import { createAuditAndUpdateNode } from './nodes/auditAndUpdateNode.js';
import { createCreateApprovalNode } from './nodes/createApprovalNode.js';
import { createExecuteNode } from './nodes/executeNode.js';
import { createFinalizeRejectedNode } from './nodes/finalizeRejectedNode.js';
import { createReceivePlanNode } from './nodes/receivePlanNode.js';
import { createRevalidateNode } from './nodes/revalidateNode.js';
import { createValidateOperationsNode } from './nodes/validateOperationsNode.js';
import { createVerifyNode } from './nodes/verifyNode.js';
import { createWaitDecisionNode } from './nodes/waitDecisionNode.js';
import { ApprovalStateSchema, type ApprovalGraphState, type RecoveryDeps } from './state.js';

/**
 * Recovery Approval Graph. A pausa usa interrupt() + checkpointer persistente:
 * a retomada pode ocorrer horas depois, em outro processo, via Command({ resume }).
 * Nenhum nó usa LLM.
 */
export function buildApprovalGraph(deps: RecoveryDeps, checkpointer: BaseCheckpointSaver) {
  return new StateGraph({ stateSchema: ApprovalStateSchema })
    .addNode('receive_plan', createReceivePlanNode(deps))
    .addNode('validate_operations', createValidateOperationsNode())
    .addNode('assess_risk', createAssessRiskNode())
    .addNode('create_approval', createCreateApprovalNode(deps))
    .addNode('wait_decision', createWaitDecisionNode(deps))
    .addNode('finalize_rejected', createFinalizeRejectedNode(deps))
    .addNode('revalidate', createRevalidateNode(deps))
    .addNode('execute', createExecuteNode(deps))
    .addNode('verify', createVerifyNode(deps))
    .addNode('audit_and_update', createAuditAndUpdateNode(deps))
    .addEdge(START, 'receive_plan')
    .addEdge('receive_plan', 'validate_operations')
    .addConditionalEdges('validate_operations', (s: Pick<ApprovalGraphState, 'outcome'>) => (s.outcome === 'invalid_plan' ? END : 'assess_risk'), [
      'assess_risk',
      END,
    ])
    .addEdge('assess_risk', 'create_approval')
    .addEdge('create_approval', 'wait_decision')
    .addConditionalEdges(
      'wait_decision',
      (s: Pick<ApprovalGraphState, 'decision'>) => (s.decision?.decision === 'APPROVED' ? 'revalidate' : 'finalize_rejected'),
      ['revalidate', 'finalize_rejected'],
    )
    .addEdge('finalize_rejected', END)
    .addConditionalEdges('revalidate', (s: Pick<ApprovalGraphState, 'outcome'>) => (s.outcome === 'blocked' ? END : 'execute'), ['execute', END])
    .addEdge('execute', 'verify')
    .addEdge('verify', 'audit_and_update')
    .addEdge('audit_and_update', END)
    .compile({ checkpointer });
}

export const approvalThreadId = (planId: string) => `approval:${planId}`;
