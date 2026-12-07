import { checkExecutionAuthorization } from '../../../recovery/authorization.js';
import { requirePlan, type ApprovalGraphState, type ApprovalUpdate, type RecoveryDeps } from '../state.js';

/**
 * Revalidação imediatamente antes da execução: RBAC, status APPROVED, expiração, hash do plano,
 * organização e pré-condições, a partir de um snapshot lido do banco (não do estado do grafo).
 */
export function createRevalidateNode(deps: RecoveryDeps) {
  return async (state: ApprovalGraphState): Promise<ApprovalUpdate> => {
    const snapshot = await deps.loadExecutionSnapshot(state.approvalId!);
    const auth = checkExecutionAuthorization(snapshot);
    if (!auth.ok) {
      await deps.markBlocked(requirePlan(state), state.approvalId!, auth.reason);
      return { outcome: 'blocked', reason: auth.reason };
    }
    return { authorizedHash: auth.planHash };
  };
}
