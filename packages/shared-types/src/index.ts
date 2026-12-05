/**
 * Tipos e constantes compartilhados entre backend, workers, motor de IA e frontend.
 * Este pacote não tem dependências de runtime para poder ser usado no navegador.
 */

export const ROLES = ['OWNER', 'ADMIN', 'RESPONDER', 'VIEWER'] as const;
export type Role = (typeof ROLES)[number];

/** Hierarquia de papéis: quanto maior, mais permissões. */
export const ROLE_RANK: Record<Role, number> = { VIEWER: 0, RESPONDER: 1, ADMIN: 2, OWNER: 3 };

export const PERMISSIONS = {
  'org:manage': ['OWNER', 'ADMIN'],
  'members:manage': ['OWNER', 'ADMIN'],
  'projects:write': ['OWNER', 'ADMIN'],
  'services:write': ['OWNER', 'ADMIN'],
  'integrations:write': ['OWNER', 'ADMIN'],
  'incidents:write': ['OWNER', 'ADMIN', 'RESPONDER'],
  'investigations:start': ['OWNER', 'ADMIN', 'RESPONDER'],
  'approvals:decide': ['OWNER', 'ADMIN'],
  'audit:read': ['OWNER', 'ADMIN'],
  read: ['OWNER', 'ADMIN', 'RESPONDER', 'VIEWER'],
} as const satisfies Record<string, readonly Role[]>;
export type Permission = keyof typeof PERMISSIONS;

export function hasPermission(role: Role, permission: Permission): boolean {
  return (PERMISSIONS[permission] as readonly Role[]).includes(role);
}

export const SEVERITIES = ['SEV1', 'SEV2', 'SEV3', 'SEV4'] as const;
export type Severity = (typeof SEVERITIES)[number];

export const ENVIRONMENTS = ['production', 'staging', 'development', 'lab'] as const;
export type EnvironmentName = (typeof ENVIRONMENTS)[number];

export const INCIDENT_STATUSES = [
  'OPEN',
  'INVESTIGATING',
  'AWAITING_APPROVAL',
  'RECOVERING',
  'RESOLVED',
  'CLOSED',
] as const;
export type IncidentStatus = (typeof INCIDENT_STATUSES)[number];

export const INVESTIGATION_STATUSES = [
  'QUEUED',
  'RUNNING',
  'AWAITING_APPROVAL',
  'EXECUTING',
  'COMPLETED',
  'FAILED',
  'CANCELLED',
] as const;
export type InvestigationStatus = (typeof INVESTIGATION_STATUSES)[number];

export const APPROVAL_STATUSES = ['PENDING', 'APPROVED', 'REJECTED', 'EXPIRED', 'INVALIDATED', 'EXECUTED'] as const;
export type ApprovalStatus = (typeof APPROVAL_STATUSES)[number];

export const INTEGRATION_PROVIDERS = [
  'PROMETHEUS',
  'LOKI',
  'GITHUB',
  'SENTRY',
  'POSTGRES',
  'LAB_DEPLOYMENTS',
  'LAB_RECOVERY',
] as const;
export type IntegrationProvider = (typeof INTEGRATION_PROVIDERS)[number];

export const AGENT_NAMES = [
  'supervisor',
  'log_analyst',
  'metrics_analyst',
  'deployment_analyst',
  'database_analyst',
  'root_cause_analyst',
  'recovery_planner',
] as const;
export type AgentName = (typeof AGENT_NAMES)[number];

export const INVESTIGATOR_AGENTS = ['log_analyst', 'metrics_analyst', 'deployment_analyst', 'database_analyst'] as const;
export type InvestigatorAgent = (typeof INVESTIGATOR_AGENTS)[number];

/** Eventos publicados em tempo real (Redis pub/sub → SSE). */
export type InvestigationEventType =
  | 'investigation.started'
  | 'investigation.plan'
  | 'agent.started'
  | 'agent.tool_call'
  | 'agent.completed'
  | 'agent.failed'
  | 'evidence.collected'
  | 'hypotheses.ranked'
  | 'diagnosis.ready'
  | 'investigation.reinvestigate'
  | 'recovery.plan_ready'
  | 'approval.pending'
  | 'approval.decided'
  | 'recovery.executing'
  | 'recovery.step_result'
  | 'recovery.verified'
  | 'investigation.completed'
  | 'investigation.retrying'
  | 'investigation.failed'
  | 'verification.stability';

export interface InvestigationEvent {
  type: InvestigationEventType;
  investigationId: string;
  organizationId: string;
  at: string;
  data: Record<string, unknown>;
}

export const investigationChannel = (investigationId: string) => `aiops:investigation:${investigationId}`;

export const QUEUES = {
  investigation: 'investigation',
  recovery: 'recovery-execution',
  verification: 'post-recovery-verification',
  embeddings: 'embeddings',
  reports: 'reports',
  deadLetter: 'dead-letter',
} as const;
export type QueueName = (typeof QUEUES)[keyof typeof QUEUES];

export interface Paginated<T> {
  items: T[];
  total: number;
  page: number;
  pageSize: number;
}
