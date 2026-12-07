import type { InvestigatorAgentName } from './agents.js';

export const READ_MCP_SERVERS = ['observability', 'logs', 'github', 'sentry', 'database', 'deployment'] as const;
export type ReadMcpServer = (typeof READ_MCP_SERVERS)[number];

export const qualifiedToolName = (server: string, tool: string) => `${server}__${tool}`;

export const MCP_TOOLS: Record<ReadMcpServer, readonly string[]> = {
  observability: ['query_metrics', 'get_service_metrics', 'compare_metric_windows', 'get_service_availability'],
  logs: ['search_logs', 'get_log_context', 'aggregate_errors'],
  github: ['get_recent_commits', 'get_commit_changes', 'get_pull_request', 'get_recent_deployments'],
  sentry: ['get_error_details', 'search_issues', 'get_issue_events'],
  database: ['get_connection_stats', 'get_slow_queries', 'get_database_metrics', 'get_database_locks'],
  deployment: ['get_deployment_history', 'get_deployment_details', 'compare_deployments'],
};

export const AGENT_TOOL_ALLOWLIST: Record<InvestigatorAgentName, readonly string[]> = {
  log_analyst: [
    qualifiedToolName('logs', 'search_logs'),
    qualifiedToolName('logs', 'get_log_context'),
    qualifiedToolName('logs', 'aggregate_errors'),
    qualifiedToolName('sentry', 'search_issues'),
    qualifiedToolName('sentry', 'get_error_details'),
    qualifiedToolName('sentry', 'get_issue_events'),
  ],
  metrics_analyst: MCP_TOOLS.observability.map((t) => qualifiedToolName('observability', t)),
  deployment_analyst: [...MCP_TOOLS.deployment.map((t) => qualifiedToolName('deployment', t)), ...MCP_TOOLS.github.map((t) => qualifiedToolName('github', t))],
  database_analyst: [...MCP_TOOLS.database.map((t) => qualifiedToolName('database', t)), qualifiedToolName('observability', 'query_metrics')],
};

export interface ToolEnvelope<T = unknown> {
  status: 'ok' | 'not_configured' | 'error';
  provider: string;
  resource: string;
  sourceReference: string;
  data: T | null;
  message?: string;
}

export function isAllowedHealthUrl(raw: string, allowedHosts: readonly string[]): boolean {
  let u: URL;

  try {
    u = new URL(raw);
  } catch {
    return false;
  }

  if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
  if (u.username || u.password) return false;

  return allowedHosts.map((h) => h.trim().toLowerCase()).includes(u.hostname.toLowerCase());
}

export const healthAllowedHosts = (env: string | undefined) =>
  (env ?? 'localhost,127.0.0.1')
    .split(',')
    .map((h) => h.trim())
    .filter(Boolean);

export const integrationAllowedHosts = (env: string | undefined) =>
  (env ?? 'localhost,127.0.0.1,api.github.com,sentry.io,.sentry.io')
    .split(',')
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean);

export function isAllowedEgressHost(hostname: string, allowedHosts: readonly string[]): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, '');

  return allowedHosts.some((entry) => (entry.startsWith('.') ? h.endsWith(entry) && h.length > entry.length : h === entry));
}

export function isAllowedIntegrationUrl(raw: string, allowedHosts: readonly string[]): boolean {
  let u: URL;

  try {
    u = new URL(raw);
  } catch {
    return false;
  }

  if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
  if (u.username || u.password) return false;

  return isAllowedEgressHost(u.hostname, allowedHosts);
}

const PG_ALLOWED_PARAMS = new Set(['sslmode', 'application_name', 'connect_timeout', 'schema']);

export function validatePostgresConnectionString(raw: string, allowedHosts: readonly string[]): { ok: true } | { ok: false; reason: string } {
  let u: URL;

  try {
    u = new URL(raw);
  } catch {
    return { ok: false, reason: 'connection string inválida' };
  }

  if (u.protocol !== 'postgres:' && u.protocol !== 'postgresql:') return { ok: false, reason: 'protocolo deve ser postgres(ql)://' };
  if (!u.hostname || u.hostname.includes(',')) return { ok: false, reason: 'informe exatamente um host' };
  if (!isAllowedEgressHost(u.hostname, allowedHosts)) return { ok: false, reason: `host ${u.hostname} fora de INTEGRATION_ALLOWED_HOSTS` };
  for (const key of u.searchParams.keys()) if (!PG_ALLOWED_PARAMS.has(key)) return { ok: false, reason: `parâmetro não permitido: ${key}` };
  const sslmode = u.searchParams.get('sslmode');

  if (sslmode && !['disable', 'prefer', 'require', 'no-verify'].includes(sslmode)) return { ok: false, reason: 'sslmode não suportado' };

  return { ok: true };
}
