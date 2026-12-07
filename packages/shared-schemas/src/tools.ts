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
  metrics_analyst: MCP_TOOLS.observability.map((toolName) => qualifiedToolName('observability', toolName)),
  deployment_analyst: [
    ...MCP_TOOLS.deployment.map((toolName) => qualifiedToolName('deployment', toolName)),
    ...MCP_TOOLS.github.map((toolName) => qualifiedToolName('github', toolName)),
  ],
  database_analyst: [...MCP_TOOLS.database.map((toolName) => qualifiedToolName('database', toolName)), qualifiedToolName('observability', 'query_metrics')],
};

export interface ToolEnvelope<T = unknown> {
  status: 'ok' | 'not_configured' | 'error';
  provider: string;
  resource: string;
  sourceReference: string;
  data: T | null;
  message?: string;
}

export function isAllowedHealthUrl(rawUrl: string, allowedHosts: readonly string[]): boolean {
  let url: URL;

  try {
    url = new URL(rawUrl);
  } catch {
    return false;
  }

  if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
  if (url.username || url.password) return false;

  return allowedHosts.map((host) => host.trim().toLowerCase()).includes(url.hostname.toLowerCase());
}

export const healthAllowedHosts = (env: string | undefined) =>
  (env ?? 'localhost,127.0.0.1')
    .split(',')
    .map((host) => host.trim())
    .filter(Boolean);

export const integrationAllowedHosts = (env: string | undefined) =>
  (env ?? 'localhost,127.0.0.1,api.github.com,sentry.io,.sentry.io')
    .split(',')
    .map((host) => host.trim().toLowerCase())
    .filter(Boolean);

export function isAllowedEgressHost(hostname: string, allowedHosts: readonly string[]): boolean {
  const normalizedHost = hostname.toLowerCase().replace(/^\[|\]$/g, '');

  return allowedHosts.some((entry) =>
    entry.startsWith('.') ? normalizedHost.endsWith(entry) && normalizedHost.length > entry.length : normalizedHost === entry,
  );
}

export function isAllowedIntegrationUrl(rawUrl: string, allowedHosts: readonly string[]): boolean {
  let url: URL;

  try {
    url = new URL(rawUrl);
  } catch {
    return false;
  }

  if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
  if (url.username || url.password) return false;

  return isAllowedEgressHost(url.hostname, allowedHosts);
}

const PG_ALLOWED_PARAMS = new Set(['sslmode', 'application_name', 'connect_timeout', 'schema']);

export function validatePostgresConnectionString(connectionString: string, allowedHosts: readonly string[]): { ok: true } | { ok: false; reason: string } {
  let url: URL;

  try {
    url = new URL(connectionString);
  } catch {
    return { ok: false, reason: 'connection string inválida' };
  }

  if (url.protocol !== 'postgres:' && url.protocol !== 'postgresql:') return { ok: false, reason: 'protocolo deve ser postgres(ql)://' };
  if (!url.hostname || url.hostname.includes(',')) return { ok: false, reason: 'informe exatamente um host' };
  if (!isAllowedEgressHost(url.hostname, allowedHosts)) return { ok: false, reason: `host ${url.hostname} fora de INTEGRATION_ALLOWED_HOSTS` };
  for (const key of url.searchParams.keys()) if (!PG_ALLOWED_PARAMS.has(key)) return { ok: false, reason: `parâmetro não permitido: ${key}` };
  const sslmode = url.searchParams.get('sslmode');

  if (sslmode && !['disable', 'prefer', 'require', 'no-verify'].includes(sslmode)) return { ok: false, reason: 'sslmode não suportado' };

  return { ok: true };
}
