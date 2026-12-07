import { defineTool, httpJson, McpServer, NotConfiguredError, z } from '@aiops/mcp-common';

export function createGithubServer(env: NodeJS.ProcessEnv = process.env, fetchJson: typeof httpJson = httpJson): McpServer {
  const server = new McpServer({ name: 'aiops-github', version: '0.1.0' });
  const api = (env.GITHUB_API_URL ?? 'https://api.github.com').replace(/\/$/, '');
  const repoArg = z
    .string()
    .regex(/^[\w.-]+\/[\w.-]+$/)
    .optional();

  const githubConfig = (repo?: string) => {
    if (!env.GITHUB_TOKEN) throw new NotConfiguredError('Integração GitHub não configurada (GITHUB_TOKEN ausente)');
    const targetRepo = repo ?? env.GITHUB_REPO;

    if (!targetRepo) throw new NotConfiguredError('Repositório não configurado (GITHUB_REPO ausente)');
    const allowed = env.GITHUB_ALLOWED_REPOS?.split(',').map((s) => s.trim());

    if (allowed && !allowed.includes(targetRepo)) throw new Error(`Repositório ${targetRepo} fora do escopo desta organização`);

    return {
      repo: targetRepo,
      headers: { authorization: `Bearer ${env.GITHUB_TOKEN}`, 'x-github-api-version': '2022-11-28', 'user-agent': 'aiops-commander' },
    };
  };

  defineTool(server, 'github', 'github', {
    name: 'get_recent_commits',
    title: 'Commits recentes',
    description: 'Lista commits recentes do branch padrão (sha, autor, mensagem, data).',
    input: { repo: repoArg, sinceHours: z.number().int().min(1).max(720).default(72), limit: z.number().int().min(1).max(50).default(20) },
    handler: async ({ repo, sinceHours, limit }) => {
      const github = githubConfig(repo);
      const since = new Date(Date.now() - sinceHours * 3_600_000).toISOString();
      const rows = await fetchJson<Array<{ sha: string; html_url: string; commit: { message: string; author: { name: string; date: string } } }>>(
        `${api}/repos/${github.repo}/commits?since=${since}&per_page=${limit}`,
        { headers: github.headers },
      );

      return {
        provider: 'github',
        resource: `commits:${github.repo}`,
        sourceReference: `https://github.com/${github.repo}/commits`,
        data: rows.map((r) => ({
          sha: r.sha.slice(0, 12),
          author: r.commit.author.name,
          date: r.commit.author.date,
          message: r.commit.message.split('\n')[0]?.slice(0, 200),
          url: r.html_url,
        })),
      };
    },
  });

  defineTool(server, 'github', 'github', {
    name: 'get_commit_changes',
    title: 'Alterações de um commit',
    description: 'Arquivos alterados em um commit com contagem de linhas e trecho do patch.',
    input: { repo: repoArg, sha: z.string().regex(/^[0-9a-f]{7,40}$/i) },
    handler: async ({ repo, sha }) => {
      const github = githubConfig(repo);
      const r = await fetchJson<{
        sha: string;
        html_url: string;
        commit: { message: string };
        stats: unknown;
        files: Array<{ filename: string; status: string; additions: number; deletions: number; patch?: string }>;
      }>(`${api}/repos/${github.repo}/commits/${sha}`, { headers: github.headers });

      return {
        provider: 'github',
        resource: `commit:${sha}`,
        sourceReference: r.html_url,
        data: {
          sha: r.sha,
          message: r.commit.message.slice(0, 500),
          stats: r.stats,
          files: r.files.slice(0, 30).map((f) => ({ ...f, patch: f.patch?.slice(0, 800) })),
        },
      };
    },
  });

  defineTool(server, 'github', 'github', {
    name: 'get_pull_request',
    title: 'Pull request',
    description: 'Título, autor, estado, merge e arquivos de um pull request.',
    input: { repo: repoArg, number: z.number().int().min(1) },
    handler: async ({ repo, number }) => {
      const github = githubConfig(repo);
      const pr = await fetchJson<{ title: string; html_url: string; state: string; merged_at: string | null; user: { login: string }; body: string | null }>(
        `${api}/repos/${github.repo}/pulls/${number}`,
        { headers: github.headers },
      );
      const files = await fetchJson<Array<{ filename: string; additions: number; deletions: number }>>(
        `${api}/repos/${github.repo}/pulls/${number}/files?per_page=50`,
        { headers: github.headers },
      );

      return {
        provider: 'github',
        resource: `pr:${number}`,
        sourceReference: pr.html_url,
        data: { title: pr.title, state: pr.state, mergedAt: pr.merged_at, author: pr.user.login, body: pr.body?.slice(0, 1500) ?? null, files },
      };
    },
  });

  defineTool(server, 'github', 'github', {
    name: 'get_recent_deployments',
    title: 'Deployments no GitHub',
    description: 'Deployments registrados no GitHub (Deployments API) com ambiente, ref e status.',
    input: { repo: repoArg, environment: z.string().max(50).optional(), limit: z.number().int().min(1).max(30).default(10) },
    handler: async ({ repo, environment, limit }) => {
      const github = githubConfig(repo);
      const q = new URLSearchParams({ per_page: String(limit) });

      if (environment) q.set('environment', environment);
      const rows = await fetchJson<Array<{ id: number; sha: string; ref: string; environment: string; created_at: string; creator: { login: string } | null }>>(
        `${api}/repos/${github.repo}/deployments?${q}`,
        { headers: github.headers },
      );

      return {
        provider: 'github',
        resource: `deployments:${github.repo}`,
        sourceReference: `https://github.com/${github.repo}/deployments`,
        data: rows.map((d) => ({
          id: d.id,
          sha: d.sha.slice(0, 12),
          ref: d.ref,
          environment: d.environment,
          createdAt: d.created_at,
          creator: d.creator?.login ?? null,
        })),
      };
    },
  });

  return server;
}
