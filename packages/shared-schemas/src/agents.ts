import { z } from 'zod';

export const agentNameSchema = z.enum([
  'supervisor',
  'log_analyst',
  'metrics_analyst',
  'deployment_analyst',
  'database_analyst',
  'root_cause_analyst',
  'recovery_planner',
]);

export const investigatorAgentSchema = z.enum(['log_analyst', 'metrics_analyst', 'deployment_analyst', 'database_analyst']);
export type InvestigatorAgentName = z.infer<typeof investigatorAgentSchema>;

export const findingSeveritySchema = z.enum(['critical', 'high', 'medium', 'low', 'info']);

export const confidenceSchema = z.number().min(0).max(1);

export const findingSchema = z.object({
  title: z.string().min(3).max(200),
  description: z.string().min(3).max(4000),
  severity: findingSeveritySchema,
  evidenceIds: z.array(z.string()).min(1, 'toda conclusão deve referenciar ao menos uma evidência'),
  confidence: confidenceSchema,
});
export type Finding = z.infer<typeof findingSchema>;

export const agentResultSchema = z.object({
  agentName: agentNameSchema,
  status: z.enum(['completed', 'partial', 'failed']),
  summary: z.string().max(4000),
  findings: z.array(findingSchema).max(20),
  suggestedNextSteps: z.array(z.string().max(500)).max(10),
  needsMoreInvestigation: z.boolean(),
});
export type AgentResult = z.infer<typeof agentResultSchema>;

export const supervisorPlanSchema = z.object({
  summary: z.string().max(2000),
  tasks: z
    .array(
      z.object({
        agent: investigatorAgentSchema,
        objective: z.string().min(5).max(1000),
      }),
    )
    .min(1)
    .max(8),
});
export type SupervisorPlan = z.infer<typeof supervisorPlanSchema>;

export const hypothesisCategorySchema = z.enum([
  'application_error',
  'slow_query',
  'connection_pool_exhaustion',
  'resource_saturation',
  'deployment_regression',
  'dependency_failure',
  'database_lock',
  'latency_degradation',
  'configuration',
  'unknown',
]);
export type HypothesisCategory = z.infer<typeof hypothesisCategorySchema>;

export const hypothesisSchema = z.object({
  title: z.string().min(3).max(200),
  description: z.string().min(3).max(4000),
  category: hypothesisCategorySchema,
  supportingEvidenceIds: z.array(z.string()).max(30),
  contradictingEvidenceIds: z.array(z.string()).max(30),
  confidence: confidenceSchema,
});
export type HypothesisInput = z.infer<typeof hypothesisSchema>;

export const rootCauseAnalysisSchema = z.object({
  hypotheses: z.array(hypothesisSchema).min(1).max(6),
  mostLikelyIndex: z.number().int().min(0).nullable(),
  explanation: z.string().max(6000),
  limitations: z.array(z.string().max(500)).max(10),
  sufficientEvidence: z.boolean(),
  additionalInvestigation: z.array(z.object({ agent: investigatorAgentSchema, objective: z.string().min(5).max(1000) })).max(4),
});
export type RootCauseAnalysis = z.infer<typeof rootCauseAnalysisSchema>;
