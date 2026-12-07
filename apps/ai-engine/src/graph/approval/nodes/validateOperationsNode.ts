import { recoveryOperationSchema } from '@aiops/shared-schemas';
import { requirePlan, type ApprovalGraphState, type ApprovalUpdate } from '../state.js';

/** Rejeita qualquer operação fora do catálogo fechado ou com parâmetros inválidos. */
export function createValidateOperationsNode() {
  return async (state: ApprovalGraphState): Promise<ApprovalUpdate> => {
    for (const step of requirePlan(state).steps) {
      if (!recoveryOperationSchema.safeParse({ operation: step.operation, params: step.params }).success) {
        return { outcome: 'invalid_plan', reason: `Operação não permitida: ${step.operation}` };
      }
    }
    return {};
  };
}
