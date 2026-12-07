import { decryptJson, type PrismaClient } from '@aiops/database';
import type { McpServerLaunch } from './hub.js';

export interface ResolvedIntegration {
  id: string;
  provider: 'PROMETHEUS' | 'LOKI' | 'GITHUB' | 'SENTRY' | 'POSTGRES' | 'LAB_DEPLOYMENTS' | 'LAB_RECOVERY';
  config: Record<string, unknown>;
  secrets: Record<string, string>;
}

const nonEmptyString = (value: unknown) => (typeof value === 'string' && value.length > 0 ? value : undefined);

export function buildReadServers(integrations: ResolvedIntegration[], allowedServices: string[]): McpServerLaunch[] {
  const findIntegration = (provider: ResolvedIntegration['provider']) => integrations.find((integration) => integration.provider === provider);
  const allowed = allowedServices.join(',');
  const env = (pairs: Record<string, string | undefined>) =>
    Object.fromEntries(Object.entries(pairs).filter(([, value]) => value !== undefined)) as Record<string, string>;

  const prom = findIntegration('PROMETHEUS');
  const loki = findIntegration('LOKI');
  const github = findIntegration('GITHUB');
  const sentry = findIntegration('SENTRY');
  const pgInt = findIntegration('POSTGRES');
  const deploy = findIntegration('LAB_DEPLOYMENTS');

  return [
    { name: 'observability', env: env({ PROMETHEUS_URL: nonEmptyString(prom?.config.url), PROMETHEUS_TOKEN: prom?.secrets.token, ALLOWED_SERVICES: allowed }) },
    { name: 'logs', env: env({ LOKI_URL: nonEmptyString(loki?.config.url), LOKI_TENANT: nonEmptyString(loki?.config.tenant), ALLOWED_SERVICES: allowed }) },
    {
      name: 'github',
      env: env({
        GITHUB_TOKEN: github?.secrets.token,
        GITHUB_REPO: nonEmptyString(github?.config.repo),
        GITHUB_ALLOWED_REPOS: nonEmptyString(github?.config.repo),
        GITHUB_API_URL: nonEmptyString(github?.config.apiUrl),
      }),
    },
    {
      name: 'sentry',
      env: env({
        SENTRY_AUTH_TOKEN: sentry?.secrets.token,
        SENTRY_ORG: nonEmptyString(sentry?.config.org),
        SENTRY_PROJECT: nonEmptyString(sentry?.config.project),
        SENTRY_BASE_URL: nonEmptyString(sentry?.config.baseUrl),
      }),
    },
    { name: 'database', env: env({ DATABASE_READONLY_URL: pgInt?.secrets.connectionString }) },
    { name: 'deployment', env: env({ DEPLOYMENTS_URL: nonEmptyString(deploy?.config.url) }) },
  ];
}

export function integrationIdsByServer(integrations: ResolvedIntegration[]): Record<string, string | undefined> {
  const idOf = (provider: ResolvedIntegration['provider']) => integrations.find((integration) => integration.provider === provider)?.id;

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
  const recoveryIntegration = integrations.find((integration) => integration.provider === 'LAB_RECOVERY');
  const serverEnv: Record<string, string> = { RECOVERY_EXECUTION_ENABLED: 'true' };

  if (nonEmptyString(recoveryIntegration?.config.url)) serverEnv.LAB_RECOVERY_URL = recoveryIntegration!.config.url as string;
  if (recoveryIntegration?.secrets.adminToken) serverEnv.LAB_ADMIN_TOKEN = recoveryIntegration.secrets.adminToken;

  return { name: 'recovery', env: serverEnv };
}

export async function loadIntegrations(prisma: PrismaClient, organizationId: string, encryptionKey: string): Promise<ResolvedIntegration[]> {
  const rows = await prisma.integration.findMany({ where: { organizationId } });

  return rows.map((row) => ({
    id: row.id,
    provider: row.provider,
    config: (row.config ?? {}) as Record<string, unknown>,
    secrets: decryptJson(row.secretsEncrypted, encryptionKey),
  }));
}
