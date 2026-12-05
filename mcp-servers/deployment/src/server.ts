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

/** Adaptador do histórico de deployments (laboratório; extensível para Argo/Spinnaker etc.). */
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

const fromLab = (r: LabRow): Deployment => ({
  version: r.version,
  commit: r.commit_sha,
  author: r.author,
  description: r.description,
  changedFiles: r.changed_files,
  deployedAt: new Date(r.deployed_at).toISOString(),
  status: r.status,
  active: r.active,
  kind: r.kind,
});

export class LabDeploymentProvider implements DeploymentProvider {
  readonly name = 'lab-deployments';
  constructor(readonly baseUrl: string) {}
  async history(limit: number) {
    const res = await httpJson<{ active: string; items: LabRow[] }>(`${this.baseUrl}/lab/deployments?limit=${limit}`);
    return { active: res.active, items: res.items.map(fromLab) };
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
      const p = get();
      const h = await p.history(limit);
      const now = Date.now();
      return {
        provider: p.name,
        resource: 'deployments',
        sourceReference: `${p.baseUrl}/lab/deployments`,
        data: { activeVersion: h.active, items: h.items.map((d) => ({ ...d, minutesAgo: Math.round((now - new Date(d.deployedAt).getTime()) / 60_000) })) },
      };
    },
  });

  defineTool(server, 'deployment', 'lab-deployments', {
    name: 'get_deployment_details',
    title: 'Detalhes de um deployment',
    description: 'Detalhes de uma versão implantada: commit, autor, descrição e arquivos alterados.',
    input: { version },
    handler: async ({ version: v }) => {
      const p = get();
      return { provider: p.name, resource: `deployment:${v}`, sourceReference: `${p.baseUrl}/lab/deployments/${v}`, data: await p.details(v) };
    },
  });

  defineTool(server, 'deployment', 'lab-deployments', {
    name: 'compare_deployments',
    title: 'Comparar deployments',
    description: 'Compara duas versões: intervalo de tempo entre elas, deployments intermediários e conjunto de arquivos alterados.',
    input: { fromVersion: version, toVersion: version },
    handler: async ({ fromVersion, toVersion }) => {
      const p = get();
      const h = await p.history(50);
      const from = h.items.find((d) => d.version === fromVersion);
      const to = h.items.find((d) => d.version === toVersion);
      if (!from || !to) throw new Error('Versão não encontrada no histórico');
      const [a, b] = from.deployedAt <= to.deployedAt ? [from, to] : [to, from];
      const between = h.items.filter((d) => d.deployedAt > a.deployedAt && d.deployedAt <= b.deployedAt);
      return {
        provider: p.name,
        resource: `compare:${fromVersion}..${toVersion}`,
        sourceReference: `${p.baseUrl}/lab/deployments`,
        data: {
          from: a,
          to: b,
          hoursBetween: Math.round(((new Date(b.deployedAt).getTime() - new Date(a.deployedAt).getTime()) / 3_600_000) * 10) / 10,
          deploymentsInBetween: between.map((d) => d.version),
          changedFiles: [...new Set(between.flatMap((d) => d.changedFiles))],
        },
      };
    },
  });

  return server;
}
