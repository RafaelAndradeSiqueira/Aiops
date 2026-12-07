export const ROLES = ['OWNER', 'ADMIN', 'RESPONDER', 'VIEWER'] as const;
export type Role = (typeof ROLES)[number];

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
  'lab:trigger': ['OWNER', 'ADMIN'],
  read: ['OWNER', 'ADMIN', 'RESPONDER', 'VIEWER'],
} as const satisfies Record<string, readonly Role[]>;
export type Permission = keyof typeof PERMISSIONS;

export function hasPermission(role: Role, permission: Permission): boolean {
  return (PERMISSIONS[permission] as readonly Role[]).includes(role);
}

export const SEVERITIES = ['SEV1', 'SEV2', 'SEV3', 'SEV4'] as const;
export type Severity = (typeof SEVERITIES)[number];

export const ENVIRONMENTS = ['production', 'staging', 'development', 'lab'] as const;

export const INCIDENT_STATUSES = ['OPEN', 'INVESTIGATING', 'AWAITING_APPROVAL', 'RECOVERING', 'RESOLVED', 'CLOSED'] as const;
export type IncidentStatus = (typeof INCIDENT_STATUSES)[number];

export const APPROVAL_STATUSES = ['PENDING', 'APPROVED', 'REJECTED', 'EXPIRED', 'INVALIDATED', 'EXECUTED'] as const;

export const INTEGRATION_PROVIDERS = ['PROMETHEUS', 'LOKI', 'GITHUB', 'SENTRY', 'POSTGRES', 'LAB_DEPLOYMENTS', 'LAB_RECOVERY'] as const;
export type IntegrationProvider = (typeof INTEGRATION_PROVIDERS)[number];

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
  deadLetter: 'dead-letter',
} as const;
export type QueueName = (typeof QUEUES)[keyof typeof QUEUES];
