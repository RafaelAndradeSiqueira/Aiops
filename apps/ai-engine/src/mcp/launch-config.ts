import type { McpServerLaunch } from './hub.js';

export interface ResolvedIntegration {
  id: string;
  provider: 'PROMETHEUS' | 'LOKI' | 'GITHUB' | 'SENTRY' | 'POSTGRES' | 'LAB_DEPLOYMENTS' | 'LAB_RECOVERY';
  config: Record<string, unknown>;
  secrets: Record<string, string>;
}

const str = (v: unknown) => (typeof v === 'string' && v.length > 0 ? v : undefined);

export function buildReadServers(integrations: ResolvedIntegration[], allowedServices: string[]): McpServerLaunch[] {
  const by = (p: ResolvedIntegration['provider']) => integrations.find((i) => i.provider === p);
  const allowed = allowedServices.join(',');
  const env = (pairs: Record<string, string | undefined>) =>
    Object.fromEntries(Object.entries(pairs).filter(([, v]) => v !== undefined)) as Record<string, string>;

  const prom = by('PROMETHEUS');
  const loki = by('LOKI');
  const gh = by('GITHUB');
  const sentry = by('SENTRY');
  const pgInt = by('POSTGRES');
  const deploy = by('LAB_DEPLOYMENTS');

  return [
    { name: 'observability', env: env({ PROMETHEUS_URL: str(prom?.config.url), PROMETHEUS_TOKEN: prom?.secrets.token, ALLOWED_SERVICES: allowed }) },
    { name: 'logs', env: env({ LOKI_URL: str(loki?.config.url), LOKI_TENANT: str(loki?.config.tenant), ALLOWED_SERVICES: allowed }) },
    {
      name: 'github',
      env: env({
        GITHUB_TOKEN: gh?.secrets.token,
        GITHUB_REPO: str(gh?.config.repo),
        GITHUB_ALLOWED_REPOS: str(gh?.config.repo),
        GITHUB_API_URL: str(gh?.config.apiUrl),
      }),
    },
    {
      name: 'sentry',
      env: env({
        SENTRY_AUTH_TOKEN: sentry?.secrets.token,
        SENTRY_ORG: str(sentry?.config.org),
        SENTRY_PROJECT: str(sentry?.config.project),
        SENTRY_BASE_URL: str(sentry?.config.baseUrl),
      }),
    },
    { name: 'database', env: env({ DATABASE_READONLY_URL: pgInt?.secrets.connectionString }) },
    { name: 'deployment', env: env({ DEPLOYMENTS_URL: str(deploy?.config.url) }) },
  ];
}

export function integrationIdsByServer(integrations: ResolvedIntegration[]): Record<string, string | undefined> {
  const idOf = (p: ResolvedIntegration['provider']) => integrations.find((i) => i.provider === p)?.id;

  return {
    observability: idOf('PROMETHEUS'),
    logs: idOf('LOKI'),
    github: idOf('GITHUB'),
    sentry: idOf('SENTRY'),
    database: idOf('POSTGRES'),
    deployment: idOf('LAB_DEPLOYMENTS'),
  };
}

export function buildRecoveryServer(integrations: ResolvedIntegration[]): McpServerLaunch {
  const rec = integrations.find((i) => i.provider === 'LAB_RECOVERY');
  const e: Record<string, string> = { RECOVERY_EXECUTION_ENABLED: 'true' };

  if (str(rec?.config.url)) e.LAB_RECOVERY_URL = rec!.config.url as string;
  if (rec?.secrets.adminToken) e.LAB_ADMIN_TOKEN = rec.secrets.adminToken;

  return { name: 'recovery', env: e };
}
