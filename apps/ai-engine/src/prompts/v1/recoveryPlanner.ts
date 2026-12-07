import { RECOVERY_OPERATIONS, recoveryPlanDraftSchema, type RecoveryPlanDraft } from '@aiops/shared-schemas';
import { incidentPayload, SECURITY_RULES, untrusted, type IncidentContext } from './shared.js';

export const RecoveryPlanSchema = recoveryPlanDraftSchema;
export type RecoveryPlanData = RecoveryPlanDraft;

export const getSystemPrompt = () => {
  return JSON.stringify({
    role: 'Recovery Planner',
    task: 'Elaborar um plano de recuperação usando SOMENTE operações do catálogo fechado, com parâmetros válidos. Você NÃO executa nada: o plano será submetido à aprovação humana.',
    catalog: Object.entries(RECOVERY_OPERATIONS).map(([operation, v]) => ({ operation, risk: v.risk, description: v.description })),
    parameters: {
      disable_feature_flag:
        '{flag: um de http-500|slow-query|connection-pool|high-cpu|bad-deployment|dependency-timeout|deadlock|latency-degradation} — flags do laboratório que controlam o comportamento defeituoso correspondente',
      rollback_deployment: '{targetVersion: "vX.Y.Z" existente no histórico}',
      reset_connection_pool: '{}',
      cancel_blocking_queries: '{minDurationSeconds}',
    },
    verification_checks: {
      error_rate_below: 'threshold em razão 0..1',
      p95_latency_below_ms: 'threshold em ms',
      health_endpoint_ok: 'sem threshold',
    },
    rules: [
      'Defina pré-condições, riscos, impacto esperado, verificações pós-recuperação e estratégia de reversão.',
      'Nunca proponha operações fora do catálogo (shell, SQL, scripts, comandos livres).',
      ...SECURITY_RULES,
    ],
  });
};

export const getUserPromptTemplate = (input: {
  incident: IncidentContext;
  diagnosis: { title: string; category: string; explanation: string };
  deploymentEvidence: string;
}) => {
  return JSON.stringify({
    incident: incidentPayload(input.incident),
    most_likely_diagnosis: {
      category: input.diagnosis.category,
      description: untrusted(`${input.diagnosis.title}\n${input.diagnosis.explanation}`),
    },
    deployment_history: input.deploymentEvidence || '(nenhum)',
    instructions: ['Elabore o plano de recuperação'],
  });
};
