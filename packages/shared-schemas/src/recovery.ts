import { z } from 'zod';
import { hashCanonical } from './hash.js';

export const LAB_SCENARIOS = [
  'http-500',
  'slow-query',
  'connection-pool',
  'high-cpu',
  'bad-deployment',
  'dependency-timeout',
  'deadlock',
  'latency-degradation',
] as const;
export const labScenarioSchema = z.enum(LAB_SCENARIOS);
export type LabScenario = z.infer<typeof labScenarioSchema>;

/**
 * Catálogo FECHADO de operações de recuperação. O LLM só pode propor operações
 * deste catálogo; parâmetros são validados por schema. Não existe shell, SQL livre
 * ou execução de código arbitrário.
 */
export const recoveryOperationSchema = z.discriminatedUnion('operation', [
  z.object({
    operation: z.literal('disable_feature_flag'),
    params: z.object({ flag: labScenarioSchema }).strict(),
  }),
  z.object({
    operation: z.literal('rollback_deployment'),
    params: z.object({ targetVersion: z.string().regex(/^v\d+\.\d+\.\d+$/) }).strict(),
  }),
  z.object({
    operation: z.literal('reset_connection_pool'),
    params: z.object({}).strict(),
  }),
  z.object({
    operation: z.literal('cancel_blocking_queries'),
    params: z.object({ minDurationSeconds: z.number().int().min(1).max(3600) }).strict(),
  }),
]);
export type RecoveryOperation = z.infer<typeof recoveryOperationSchema>;
export type RecoveryOperationName = RecoveryOperation['operation'];

export const RECOVERY_OPERATIONS: Record<RecoveryOperationName, { description: string; risk: 'low' | 'medium' | 'high' }> =
  {
    disable_feature_flag: {
      description: 'Desativa uma feature flag / cenário controlado do serviço do laboratório.',
      risk: 'low',
    },
    rollback_deployment: {
      description: 'Reverte o serviço para uma versão anterior registrada no histórico de deployments.',
      risk: 'medium',
    },
    reset_connection_pool: {
      description: 'Recria o pool de conexões do serviço, liberando conexões presas.',
      risk: 'medium',
    },
    cancel_blocking_queries: {
      description: 'Cancela (pg_cancel_backend) consultas do próprio serviço que estão bloqueando outras há mais de N segundos.',
      risk: 'high',
    },
  };

export const recoveryStepSchema = z.intersection(
  recoveryOperationSchema,
  z.object({ rationale: z.string().min(5).max(1000) }),
);
export type RecoveryStep = z.infer<typeof recoveryStepSchema>;

export const verificationCheckSchema = z.object({
  description: z.string().min(3).max(500),
  kind: z.enum(['error_rate_below', 'p95_latency_below_ms', 'health_endpoint_ok']),
  threshold: z.number().min(0).optional(),
});
export type VerificationCheck = z.infer<typeof verificationCheckSchema>;

/** Saída do Recovery Planner (somente planejamento; nunca executa). */
export const recoveryPlanDraftSchema = z.object({
  summary: z.string().min(5).max(2000),
  steps: z.array(recoveryStepSchema).min(1).max(5),
  preconditions: z.array(z.string().max(500)).max(10),
  risks: z.array(z.string().max(500)).max(10),
  riskLevel: z.enum(['low', 'medium', 'high']),
  expectedImpact: z.string().max(1000),
  verification: z.array(verificationCheckSchema).min(1).max(5),
  rollbackStrategy: z.string().max(1000),
});
export type RecoveryPlanDraft = z.infer<typeof recoveryPlanDraftSchema>;

/** Escopo ao qual a aprovação fica vinculada; qualquer mudança invalida a aprovação. */
export interface ApprovalBinding {
  organizationId: string;
  serviceId: string;
  environment: string;
  planId: string;
  planVersion: number;
  steps: Array<Pick<RecoveryStep, 'operation' | 'params'>>;
}

/** Hash canônico que vincula a aprovação ao plano imutável e ao seu escopo (usado pela API e pelo executor). */
export function computePlanHash(binding: ApprovalBinding): string {
  return hashCanonical({
    organizationId: binding.organizationId,
    serviceId: binding.serviceId,
    environment: binding.environment,
    planId: binding.planId,
    planVersion: binding.planVersion,
    steps: binding.steps.map((s) => ({ operation: s.operation, params: s.params })),
  });
}
