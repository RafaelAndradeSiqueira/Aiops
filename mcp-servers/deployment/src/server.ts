import { defineTool, httpJson, McpServer, NotConfiguredError, z } from '@aiops/mcp-common';

export interface Deployment {
  version: string;
  commit: string;
  author: string;
  description: string;
  changedFiles: string[];
  deployedAt: string;
  status: string;
  active: boolean;
  kind: string;
}

export interface DeploymentProvider {
  readonly name: string;
  readonly baseUrl: string;
  history(limit: number): Promise<{ active: string; items: Deployment[] }>;
  details(version: string): Promise<Deployment>;
}

interface LabRow {
  version: string;
  commit_sha: string;
  author: string;
  description: string;
  changed_files: string[];
  deployed_at: string;
  status: string;
  active: boolean;
  kind: string;
}

const fromLab = (row: LabRow): Deployment => ({
  version: row.version,
  commit: row.commit_sha,
  author: row.author,
  description: row.description,
  changedFiles: row.changed_files,
  deployedAt: new Date(row.deployed_at).toISOString(),
  status: row.status,
  active: row.active,
  kind: row.kind,
});

export class LabDeploymentProvider implements DeploymentProvider {
  readonly name = 'lab-deployments';
  constructor(readonly baseUrl: string) {}
  async history(limit: number) {
    const response = await httpJson<{ active: string; items: LabRow[] }>(`${this.baseUrl}/lab/deployments?limit=${limit}`);

    return { active: response.active, items: response.items.map(fromLab) };
  }

  async details(version: string) {
    return fromLab(await httpJson<LabRow>(`${this.baseUrl}/lab/deployments/${encodeURIComponent(version)}`));
  }
}

export function createDeploymentServer(env: NodeJS.ProcessEnv = process.env, provider?: DeploymentProvider): McpServer {
  const server = new McpServer({ name: 'aiops-deployment', version: '0.1.0' });

  const get = (): DeploymentProvider => {
    if (provider) return provider;
    if (!env.DEPLOYMENTS_URL) throw new NotConfiguredError('Integração de deployments não configurada (DEPLOYMENTS_URL ausente)');

    return new LabDeploymentProvider(env.DEPLOYMENTS_URL.replace(/\/$/, ''));
  };

  const version = z.string().regex(/^v\d+\.\d+\.\d+$/, 'formato vX.Y.Z');

  defineTool(server, 'deployment', 'lab-deployments', {
    name: 'get_deployment_history',
    title: 'Histórico de deployments',
    description: 'Lista os deployments mais recentes do serviço (versão, commit, autor, horário, arquivos alterados) e a versão ativa.',
    input: { limit: z.number().int().min(1).max(50).default(10) },
    handler: async ({ limit }) => {
      const registry = get();
      const history = await registry.history(limit);
      const now = Date.now();

      return {
        provider: registry.name,
        resource: 'deployments',
        sourceReference: `${registry.baseUrl}/lab/deployments`,
        data: {
          activeVersion: history.active,
          items: history.items.map((deployment) => ({ ...deployment, minutesAgo: Math.round((now - new Date(deployment.deployedAt).getTime()) / 60_000) })),
        },
      };
    },
  });

  defineTool(server, 'deployment', 'lab-deployments', {
    name: 'get_deployment_details',
    title: 'Detalhes de um deployment',
    description: 'Detalhes de uma versão implantada: commit, autor, descrição e arquivos alterados.',
    input: { version },
    handler: async ({ version: requestedVersion }) => {
      const registry = get();

      return {
        provider: registry.name,
        resource: `deployment:${requestedVersion}`,
        sourceReference: `${registry.baseUrl}/lab/deployments/${requestedVersion}`,
        data: await registry.details(requestedVersion),
      };
    },
  });

  defineTool(server, 'deployment', 'lab-deployments', {
    name: 'compare_deployments',
    title: 'Comparar deployments',
    description: 'Compara duas versões: intervalo de tempo entre elas, deployments intermediários e conjunto de arquivos alterados.',
    input: { fromVersion: version, toVersion: version },
    handler: async ({ fromVersion, toVersion }) => {
      const registry = get();
      const history = await registry.history(50);
      const from = history.items.find((deployment) => deployment.version === fromVersion);
      const to = history.items.find((deployment) => deployment.version === toVersion);

      if (!from || !to) throw new Error('Versão não encontrada no histórico');
      const [older, newer] = from.deployedAt <= to.deployedAt ? [from, to] : [to, from];
      const between = history.items.filter((deployment) => deployment.deployedAt > older.deployedAt && deployment.deployedAt <= newer.deployedAt);

      return {
        provider: registry.name,
        resource: `compare:${fromVersion}..${toVersion}`,
        sourceReference: `${registry.baseUrl}/lab/deployments`,
        data: {
          from: older,
          to: newer,
          hoursBetween: Math.round(((new Date(newer.deployedAt).getTime() - new Date(older.deployedAt).getTime()) / 3_600_000) * 10) / 10,
          deploymentsInBetween: between.map((deployment) => deployment.version),
          changedFiles: [...new Set(between.flatMap((deployment) => deployment.changedFiles))],
        },
      };
    },
  });

  return server;
}
