import { RECOVERY_OPERATIONS } from '@aiops/shared-schemas';
import { requirePlan, type ApprovalGraphState, type ApprovalUpdate } from '../state.js';

const RISK_ORDER = { low: 0, medium: 1, high: 2 } as const;

/** Risco = máximo entre o declarado e o das operações do catálogo; produção eleva um nível. */
export function createAssessRiskNode() {
  return async (state: ApprovalGraphState): Promise<ApprovalUpdate> => {
    const plan = requirePlan(state);
    const factors: string[] = [];
    let level = plan.riskLevel;
    for (const step of plan.steps) {
      const r = RECOVERY_OPERATIONS[step.operation as keyof typeof RECOVERY_OPERATIONS].risk;
      if (RISK_ORDER[r] > RISK_ORDER[level]) level = r;
      factors.push(`${step.operation}: risco ${r}`);
    }
    if (plan.environment === 'production' && level !== 'high') {
      level = level === 'low' ? 'medium' : 'high';
      factors.push('ambiente de produção eleva o risco');
    }
    if (plan.steps.length > 2) factors.push(`${plan.steps.length} operações encadeadas`);
    return { risk: { level, factors } };
  };
}
